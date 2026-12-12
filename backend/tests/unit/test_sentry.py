"""Focused tests for privacy-preserving Sentry initialization."""

from types import SimpleNamespace
from unittest.mock import patch

import app.main as main


def test_sentry_disabled_without_dsn():
    settings = SimpleNamespace(sentry_dsn=None)
    with (
        patch.object(main, "settings", settings),
        patch.object(main.sentry_sdk, "init") as init,
    ):
        main.configure_sentry()
    init.assert_not_called()


def test_sentry_uses_privacy_sampling_and_release_settings():
    settings = SimpleNamespace(
        sentry_dsn="https://public@example.invalid/1",
        sentry_traces_sample_rate=0.05,
        sentry_profile_session_sample_rate=0.0,
        sentry_environment="test",
        otel_service_name="test-backend",
        app_version="1.2.3",
    )
    with (
        patch.object(main, "settings", settings),
        patch.object(main.sentry_sdk, "init") as init,
        patch.object(main.logging, "basicConfig") as logging_config,
    ):
        main.configure_sentry()

    init.assert_called_once_with(
        dsn="https://public@example.invalid/1",
        send_default_pii=False,
        enable_logs=True,
        traces_sample_rate=0.05,
        profile_session_sample_rate=0.0,
        profile_lifecycle="trace",
        environment="test",
        release="test-backend@1.2.3",
    )
    logging_config.assert_called_once_with(level=main.logging.INFO)


def test_public_sentry_debug_route_is_not_registered():
    assert all(getattr(route, "path", None) != "/sentry-debug" for route in main.app.routes)
