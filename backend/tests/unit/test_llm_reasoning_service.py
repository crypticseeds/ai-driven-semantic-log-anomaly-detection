"""Unit tests for LLM reasoning service."""

import json
import os
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from app.config import get_settings
from app.services.llm_reasoning_service import LLMReasoningService


class ControlledCompletionStream:
    """Controllable stand-in for OpenAI's streaming response iterator."""

    def __init__(self, contents):
        self._chunks = iter(
            SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content=content))])
            for content in contents
        )
        self.read_count = 0
        self.closed = False

    def __iter__(self):
        return self

    def __next__(self):
        self.read_count += 1
        return next(self._chunks)

    def close(self):
        self.closed = True


def completion(content):
    """Build a chat completion response whose single choice carries ``content``."""
    return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=content))])


def batch_response(results):
    """Serialize a batched outlier validation payload."""
    return completion(json.dumps({"results": results}))


class TestDetectAnomaliesBatch:
    """Unit tests for structured batched outlier validation."""

    LOGS = [
        {"message": "Database connection failed", "level": "ERROR", "service": "database"},
        {"message": "Cache miss ratio high", "level": "WARN", "service": "cache"},
        {"message": "Request completed", "level": "INFO", "service": "api"},
    ]

    @staticmethod
    def result(index, is_anomaly=True, confidence=0.9, reasoning=None):
        return {
            "index": index,
            "is_anomaly": is_anomaly,
            "confidence": confidence,
            "reasoning": reasoning or f"Reason for entry {index}",
        }

    @staticmethod
    @contextmanager
    def service_with_client(mock_openai_class, responses):
        """Yield a service whose client answers each call with the next item in ``contents``."""
        mock_client = MagicMock()
        mock_client.chat.completions.create.side_effect = list(responses)
        mock_openai_class.return_value = mock_client
        get_settings.cache_clear()
        with patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}):
            yield LLMReasoningService(), mock_client

    @patch("app.services.llm_reasoning_service.LangfuseOpenAI")
    def test_sends_one_structured_request_for_the_batch(self, mock_openai_class):
        """All entries go out in a single request with an explicit response schema."""
        with self.service_with_client(
            mock_openai_class,
            [
                batch_response(
                    [
                        self.result(0),
                        self.result(1, is_anomaly=False, confidence=0.2),
                        self.result(2),
                    ]
                )
            ],
        ) as (service, mock_client):
            results = service.detect_anomalies_batch(
                self.LOGS, context_logs=[{"level": "INFO", "message": "Normal"}]
            )

        assert mock_client.chat.completions.create.call_count == 1
        request = mock_client.chat.completions.create.call_args.kwargs
        assert request["response_format"] == {
            "type": "json_schema",
            "json_schema": {
                "name": "outlier_validation_batch",
                "strict": True,
                "schema": {
                    "type": "object",
                    "properties": {
                        "results": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "index": {"type": "integer"},
                                    "is_anomaly": {"type": "boolean"},
                                    "confidence": {"type": "number"},
                                    "reasoning": {"type": "string"},
                                },
                                "required": ["index", "is_anomaly", "confidence", "reasoning"],
                                "additionalProperties": False,
                            },
                        }
                    },
                    "required": ["results"],
                    "additionalProperties": False,
                },
            },
        }
        user_prompt = request["messages"][1]["content"]
        assert "0. [ERROR] database: Database connection failed" in user_prompt
        assert "1. [WARN] cache: Cache miss ratio high" in user_prompt
        assert "2. [INFO] api: Request completed" in user_prompt
        assert "Normal" in user_prompt
        assert results == [
            {"is_anomaly": True, "confidence": 0.9, "reasoning": "Reason for entry 0"},
            {"is_anomaly": False, "confidence": 0.2, "reasoning": "Reason for entry 1"},
            {"is_anomaly": True, "confidence": 0.9, "reasoning": "Reason for entry 2"},
        ]

    @patch("app.services.llm_reasoning_service.LangfuseOpenAI")
    def test_distributes_results_by_index_not_response_order(self, mock_openai_class):
        """Each result lands on the outlier whose index it echoes."""
        with self.service_with_client(
            mock_openai_class, [batch_response([self.result(2), self.result(0), self.result(1)])]
        ) as (service, mock_client):
            results = service.detect_anomalies_batch(self.LOGS)

        mock_client.chat.completions.create.assert_called_once()
        assert [result["reasoning"] for result in results] == [
            "Reason for entry 0",
            "Reason for entry 1",
            "Reason for entry 2",
        ]

    @patch("app.services.llm_reasoning_service.LangfuseOpenAI")
    def test_bounds_batch_size(self, mock_openai_class):
        """Entries beyond the batch size are sent in a follow-up request."""
        logs = [{"message": f"entry {i}", "level": "ERROR", "service": "api"} for i in range(7)]
        with self.service_with_client(
            mock_openai_class,
            [
                batch_response(
                    [self.result(i, reasoning=f"Reason for entry {i}") for i in range(5)]
                ),
                batch_response(
                    [self.result(i, reasoning=f"Reason for entry {i + 5}") for i in range(2)]
                ),
            ],
        ) as (service, mock_client):
            results = service.detect_anomalies_batch(logs, max_batch_size=5)

        requests = mock_client.chat.completions.create.call_args_list
        assert len(requests) == 2
        assert (
            sum(f"entry {i}\n" in requests[0].kwargs["messages"][1]["content"] for i in range(7))
            == 5
        )
        assert (
            sum(f"entry {i}\n" in requests[1].kwargs["messages"][1]["content"] for i in range(7))
            == 2
        )
        assert [result["reasoning"] for result in results] == [
            f"Reason for entry {i}" for i in range(7)
        ]

    @patch("app.services.llm_reasoning_service.LangfuseOpenAI")
    def test_partial_response_leaves_missing_entries_unmatched(self, mock_openai_class):
        """Only the entries absent from a partial response fall back to sequential validation."""
        with self.service_with_client(
            mock_openai_class, [batch_response([self.result(0), self.result(2)])]
        ) as (service, _):
            results = service.detect_anomalies_batch(self.LOGS)

        assert results[0]["reasoning"] == "Reason for entry 0"
        assert results[1] is None
        assert results[2]["reasoning"] == "Reason for entry 2"

    @patch("app.services.llm_reasoning_service.LangfuseOpenAI")
    def test_out_of_range_index_is_not_matched(self, mock_openai_class):
        """An entry echoed with an index outside the request cannot be matched safely."""
        with self.service_with_client(
            mock_openai_class, [batch_response([self.result(3), self.result(1)])]
        ) as (service, mock_client):
            results = service.detect_anomalies_batch(self.LOGS)

        mock_client.chat.completions.create.assert_called_once()
        assert results == [
            None,
            {"is_anomaly": True, "confidence": 0.9, "reasoning": "Reason for entry 1"},
            None,
        ]

    @patch("app.services.llm_reasoning_service.LangfuseOpenAI")
    @pytest.mark.parametrize(
        "content",
        [
            pytest.param("Invalid JSON response", id="not-json"),
            pytest.param(json.dumps({"results": "not a list"}), id="results-not-a-list"),
            pytest.param(
                json.dumps(
                    {
                        "results": [
                            {
                                "index": "0",
                                "is_anomaly": True,
                                "confidence": 0.9,
                                "reasoning": "ok",
                            },
                            {
                                "index": 0,
                                "is_anomaly": "true",
                                "confidence": 0.9,
                                "reasoning": "ok",
                            },
                            {
                                "index": 1,
                                "is_anomaly": True,
                                "confidence": "high",
                                "reasoning": "ok",
                            },
                            {"index": 2, "is_anomaly": True, "confidence": 0.9},
                        ]
                    }
                ),
                id="malformed-items",
            ),
        ],
    )
    def test_malformed_response_falls_back(self, mock_openai_class, content):
        """Malformed responses are never distributed; every entry is validated sequentially."""
        with self.service_with_client(mock_openai_class, [completion(content)]) as (
            service,
            mock_client,
        ):
            results = service.detect_anomalies_batch(self.LOGS)

        mock_client.chat.completions.create.assert_called_once()
        assert results == [None, None, None]

    def test_without_client(self):
        """Batched validation is skipped when no client is configured."""
        get_settings.cache_clear()
        with patch.dict(os.environ, {}, clear=True):
            service = LLMReasoningService()
            assert service.detect_anomalies_batch(self.LOGS) == [None, None, None]


class TestLLMReasoningService:
    """Unit tests for LLM reasoning service functionality."""

    def test_init_without_api_key(self):
        """Test initialization without OpenAI API key."""
        get_settings.cache_clear()
        with patch.dict(os.environ, {}, clear=True):
            service = LLMReasoningService()
            assert service.client is None
            assert service.model == "gpt-4o-mini"

    def test_init_with_api_key(self):
        """Test initialization with OpenAI API key."""
        get_settings.cache_clear()
        with (
            patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}),
            patch("app.services.llm_reasoning_service.LangfuseOpenAI") as mock_openai,
        ):
            service = LLMReasoningService()
            assert service.client is not None
            mock_openai.assert_called_once_with(api_key="test-key")

    @patch("app.services.llm_reasoning_service.LangfuseOpenAI")
    def test_analyze_anomaly_success(self, mock_openai_class):
        """Test successful anomaly analysis."""
        mock_client = MagicMock()
        mock_response = MagicMock()
        mock_choice = MagicMock()
        mock_message = MagicMock()
        mock_message.content = "This log is anomalous because..."
        mock_choice.message = mock_message
        mock_response.choices = [mock_choice]
        mock_client.chat.completions.create.return_value = mock_response
        mock_openai_class.return_value = mock_client

        get_settings.cache_clear()
        with patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}):
            service = LLMReasoningService()
            result = service.analyze_anomaly(
                log_message="Error: Database connection failed",
                log_level="ERROR",
                log_service="database",
            )

            assert result is not None
            assert "anomalous" in result.lower()
            mock_client.chat.completions.create.assert_called_once()

    def test_analyze_anomaly_without_client(self):
        """Test anomaly analysis without client."""
        get_settings.cache_clear()
        with patch.dict(os.environ, {}, clear=True):
            service = LLMReasoningService()
            result = service.analyze_anomaly("test message")
            assert result is None

    @patch("app.services.llm_reasoning_service.LangfuseOpenAI")
    def test_stream_analyze_anomaly_yields_tokens_before_upstream_finishes(self, mock_openai_class):
        """Stream deltas immediately instead of collecting a completed response."""
        mock_client = MagicMock()
        upstream = ControlledCompletionStream(["First", None, "", " second"])
        mock_client.chat.completions.create.return_value = upstream
        mock_openai_class.return_value = mock_client

        get_settings.cache_clear()
        with patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}):
            service = LLMReasoningService()
            tokens = service.stream_analyze_anomaly(
                log_message="Error: Database connection failed",
                log_level="ERROR",
                log_service="database",
            )

            assert next(tokens) == "First"
            assert upstream.read_count == 1
            assert next(tokens) == " second"
            assert upstream.read_count == 4
            assert list(tokens) == []
            assert upstream.closed is True

        request = mock_client.chat.completions.create.call_args.kwargs
        assert request["stream"] is True

    @patch("app.services.llm_reasoning_service.LangfuseOpenAI")
    def test_stream_analyze_anomaly_closes_upstream_on_early_close(self, mock_openai_class):
        """Closing a disconnected response also closes the OpenAI stream."""
        mock_client = MagicMock()
        upstream = ControlledCompletionStream(["First", " second"])
        mock_client.chat.completions.create.return_value = upstream
        mock_openai_class.return_value = mock_client

        get_settings.cache_clear()
        with patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}):
            service = LLMReasoningService()
            tokens = service.stream_analyze_anomaly("Error: Database connection failed")
            assert next(tokens) == "First"
            tokens.close()

        assert upstream.closed is True

    @patch("app.services.llm_reasoning_service.LangfuseOpenAI")
    def test_stream_analyze_anomaly_skips_chunks_without_choices(self, mock_openai_class):
        """Usage-only and other choice-less chunks are not emitted as tokens."""
        mock_client = MagicMock()
        upstream = ControlledCompletionStream(["ok"])
        upstream._chunks = iter(
            [
                SimpleNamespace(choices=[]),
                SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="ok"))]),
            ]
        )
        mock_client.chat.completions.create.return_value = upstream
        mock_openai_class.return_value = mock_client

        get_settings.cache_clear()
        with patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}):
            service = LLMReasoningService()
            tokens = service.stream_analyze_anomaly("Error: Database connection failed")
            assert list(tokens) == ["ok"]

        assert upstream.closed is True

    @patch("app.services.llm_reasoning_service.LangfuseOpenAI")
    def test_analyze_anomaly_with_context(self, mock_openai_class):
        """Test anomaly analysis with context logs."""
        mock_client = MagicMock()
        mock_response = MagicMock()
        mock_choice = MagicMock()
        mock_message = MagicMock()
        mock_message.content = "Analysis with context"
        mock_choice.message = mock_message
        mock_response.choices = [mock_choice]
        mock_client.chat.completions.create.return_value = mock_response
        mock_openai_class.return_value = mock_client

        get_settings.cache_clear()
        with patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}):
            service = LLMReasoningService()
            context_logs = [
                {"level": "INFO", "message": "Normal log 1"},
                {"level": "INFO", "message": "Normal log 2"},
            ]
            result = service.analyze_anomaly(
                log_message="Anomalous log",
                context_logs=context_logs,
            )

            assert result is not None
            # Verify context was included in the call
            call_args = mock_client.chat.completions.create.call_args
            assert call_args is not None

    @patch("app.services.llm_reasoning_service.LangfuseOpenAI")
    def test_analyze_anomalies_batch(self, mock_openai_class):
        """Test batch anomaly analysis."""
        mock_client = MagicMock()
        mock_response = MagicMock()
        mock_choice = MagicMock()
        mock_message = MagicMock()
        mock_message.content = "Batch analysis result"
        mock_choice.message = mock_message
        mock_response.choices = [mock_choice]
        mock_client.chat.completions.create.return_value = mock_response
        mock_openai_class.return_value = mock_client

        get_settings.cache_clear()
        with patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}):
            service = LLMReasoningService()
            anomalies = [
                {"log_id": "1", "log_message": "Anomaly 1", "log_level": "ERROR"},
                {"log_id": "2", "log_message": "Anomaly 2", "log_level": "WARN"},
            ]
            results = service.analyze_anomalies_batch(anomalies, max_analyses=2)

            assert len(results) == 2
            assert "1" in results
            assert "2" in results

    @patch("app.services.llm_reasoning_service.LangfuseOpenAI")
    def test_analyze_anomaly_with_root_cause(self, mock_openai_class):
        """Test root cause analysis with structured output."""
        mock_client = MagicMock()
        mock_response = MagicMock()
        mock_choice = MagicMock()
        mock_message = MagicMock()
        mock_message.content = json.dumps(
            {
                "explanation": "This log indicates a database connection issue",
                "root_causes": [
                    {
                        "hypothesis": "Connection pool exhaustion",
                        "confidence": 0.8,
                        "description": "All connections are in use",
                    }
                ],
                "remediation_steps": [
                    {
                        "step": "Check connection pool size",
                        "priority": "HIGH",
                        "description": "Increase pool size or check for connection leaks",
                    }
                ],
                "severity": "HIGH",
                "severity_reason": "Database connectivity issues can cause service outages",
            }
        )
        mock_choice.message = mock_message
        mock_response.choices = [mock_choice]
        mock_client.chat.completions.create.return_value = mock_response
        mock_openai_class.return_value = mock_client

        get_settings.cache_clear()
        with patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}):
            service = LLMReasoningService()
            cluster_info = {
                "cluster_id": 1,
                "cluster_size": 100,
                "sample_logs": [
                    {"level": "INFO", "message": "Normal log 1"},
                    {"level": "INFO", "message": "Normal log 2"},
                ],
            }
            result = service.analyze_anomaly_with_root_cause(
                log_message="Error: Database connection failed",
                log_level="ERROR",
                log_service="database",
                cluster_info=cluster_info,
            )

            assert result is not None
            assert "explanation" in result
            assert "root_causes" in result
            assert "remediation_steps" in result
            assert "severity" in result
            assert len(result["root_causes"]) > 0
            assert len(result["remediation_steps"]) > 0
            mock_client.chat.completions.create.assert_called_once()

    @patch("app.services.llm_reasoning_service.LangfuseOpenAI")
    def test_analyze_anomaly_with_root_cause_json_error_fallback(self, mock_openai_class):
        """Test root cause analysis falls back on JSON parse error."""
        mock_client = MagicMock()
        mock_response = MagicMock()
        mock_choice = MagicMock()
        mock_message = MagicMock()
        mock_message.content = "Invalid JSON response"
        mock_choice.message = mock_message
        mock_response.choices = [mock_choice]
        mock_client.chat.completions.create.return_value = mock_response
        mock_openai_class.return_value = mock_client

        get_settings.cache_clear()
        with patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}):
            service = LLMReasoningService()
            # Mock analyze_anomaly to return a fallback explanation
            with patch.object(service, "analyze_anomaly", return_value="Fallback explanation"):
                result = service.analyze_anomaly_with_root_cause(
                    log_message="Error: Database connection failed",
                )

                assert result is not None
                assert result["explanation"] == "Fallback explanation"
                assert result["severity"] == "MEDIUM"
