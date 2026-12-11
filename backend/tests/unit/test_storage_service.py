"""Unit tests for the PostgreSQL-only storage fast path."""

from datetime import datetime
from unittest.mock import MagicMock, patch
from uuid import uuid4

from sqlalchemy.orm import Session

from app.models.log import ProcessedLogEntry
from app.services.storage_service import StorageService


def _processed_log() -> ProcessedLogEntry:
    """Build a processed log entry without requiring infrastructure."""
    return ProcessedLogEntry(
        timestamp=datetime(2024, 1, 15, 10, 30, 45),
        level="INFO",
        service="test-service",
        message="Test log message",
        raw_log='{"message": "Test log message"}',
        metadata={"request_id": "test-123"},
        pii_redacted=False,
    )


class TestStorageService:
    """Unit tests for storage service fast-path behavior."""

    @patch("app.services.storage_service.embedding_service")
    @patch("app.services.storage_service.LogEntry")
    def test_save_log_entry_fast_path_without_embeddings(
        self, mock_log_entry_model, mock_embedding_service
    ):
        """Test that the fast path persists and returns an ID without embeddings."""
        log_id = uuid4()
        log_entry = MagicMock()
        log_entry.id = log_id
        mock_log_entry_model.return_value = log_entry
        mock_db = MagicMock(spec=Session)

        processed_log = _processed_log()
        result = StorageService().save_log_entry(processed_log, mock_db)

        assert result == log_id
        mock_log_entry_model.assert_called_once_with(
            timestamp=processed_log.timestamp,
            level=processed_log.level,
            service=processed_log.service,
            message=processed_log.message,
            raw_log=processed_log.raw_log,
            log_metadata=processed_log.metadata,
            pii_redacted=processed_log.pii_redacted,
        )
        mock_db.add.assert_called_once_with(log_entry)
        mock_db.commit.assert_called_once_with()
        mock_db.refresh.assert_called_once_with(log_entry)
        mock_db.rollback.assert_not_called()
        mock_db.close.assert_not_called()
        mock_embedding_service.generate_embedding.assert_not_called()
        mock_embedding_service.generate_embeddings_batch.assert_not_called()

    @patch("app.services.storage_service.LogEntry")
    def test_save_log_entry_fast_path_rolls_back_on_failure(self, mock_log_entry_model):
        """Test that a database failure rolls back and returns None."""
        log_entry = MagicMock()
        mock_log_entry_model.return_value = log_entry
        mock_db = MagicMock(spec=Session)
        mock_db.commit.side_effect = RuntimeError("commit failed")

        result = StorageService().save_log_entry(_processed_log(), mock_db)

        assert result is None
        mock_db.add.assert_called_once_with(log_entry)
        mock_db.rollback.assert_called_once_with()
        mock_db.refresh.assert_not_called()
        mock_db.close.assert_not_called()
