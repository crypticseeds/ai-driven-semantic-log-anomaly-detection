"""Unit tests for isolated Langfuse LLM tracing."""

from unittest.mock import MagicMock, patch

from langchain_core.messages import AIMessage

import app.observability.otel as otel
from app.services.agent_executor_service import AgentExecutorService


def test_blocked_scopes_exclude_http_and_database_but_allow_llm():
    assert "fastapi" in otel.BLOCKED_INSTRUMENTATION_SCOPES
    assert "sqlalchemy" in otel.BLOCKED_INSTRUMENTATION_SCOPES
    assert "httpx" in otel.BLOCKED_INSTRUMENTATION_SCOPES
    assert "openai" not in otel.BLOCKED_INSTRUMENTATION_SCOPES
    assert "langchain" not in otel.BLOCKED_INSTRUMENTATION_SCOPES


def test_langfuse_is_disabled_without_credentials():
    with (
        patch.object(otel, "langfuse_client", None),
        patch.object(otel.settings, "langfuse_secret_key", None),
        patch.object(otel, "TracerProvider") as provider,
    ):
        assert otel.setup_langfuse() is None
    provider.assert_not_called()


def test_langfuse_uses_filtered_provider_without_becoming_global():
    isolated = MagicMock()
    with (
        patch.object(otel, "langfuse_client", None),
        patch.object(otel.settings, "langfuse_secret_key", "secret"),
        patch.object(otel.settings, "langfuse_public_key", "public"),
        patch.object(otel.settings, "langfuse_host", "http://langfuse:3000"),
        patch.object(otel, "TracerProvider", return_value=isolated) as provider,
        patch("langfuse.Langfuse") as langfuse_class,
        patch.object(otel.trace, "set_tracer_provider") as set_global,
    ):
        client = otel.setup_langfuse()
        assert otel.get_langfuse_client() is client

    langfuse_class.assert_called_once_with(
        public_key="public",
        secret_key="secret",
        host="http://langfuse:3000",
        tracer_provider=isolated,
        blocked_instrumentation_scopes=otel.BLOCKED_INSTRUMENTATION_SCOPES,
    )
    provider.assert_called_once()
    set_global.assert_not_called()


def test_system_provider_remains_separate():
    global_provider = MagicMock()
    with (
        patch.object(otel, "TracerProvider", return_value=global_provider),
        patch.object(otel, "OTLPSpanExporter"),
        patch.object(otel, "FilteringBatchSpanProcessor"),
        patch.object(otel.trace, "set_tracer_provider") as set_global,
    ):
        assert otel.setup_opentelemetry() is global_provider
    set_global.assert_called_once_with(global_provider)


def test_agent_adds_langfuse_callback_when_configured():
    service = AgentExecutorService.__new__(AgentExecutorService)
    service.executor = MagicMock()
    service.executor.invoke.return_value = {"messages": [AIMessage(content="analysis")]}

    with (
        patch(
            "app.services.agent_executor_service.get_langfuse_client",
            return_value=MagicMock(),
        ),
        patch("langfuse.langchain.CallbackHandler") as callback_class,
    ):
        result = service.analyze_root_cause("What failed?")

    assert result["response"] == "analysis"
    invoke_kwargs = service.executor.invoke.call_args.kwargs
    assert invoke_kwargs["config"] == {"callbacks": [callback_class.return_value]}


def test_agent_callback_is_not_required_without_langfuse():
    service = AgentExecutorService.__new__(AgentExecutorService)
    service.executor = MagicMock()
    service.executor.invoke.return_value = {"messages": [AIMessage(content="analysis")]}
    with patch("app.services.agent_executor_service.get_langfuse_client", return_value=None):
        service.analyze_root_cause("What failed?")
    assert service.executor.invoke.call_args.kwargs["config"] == {}
