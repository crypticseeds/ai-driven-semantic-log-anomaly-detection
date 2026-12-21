"""OpenTelemetry instrumentation with isolated system and LLM tracing."""

import logging

from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.grpc.trace_exporter import OTLPSpanExporter
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
from opentelemetry.instrumentation.sqlalchemy import SQLAlchemyInstrumentor
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import ReadableSpan, TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

from app.config import get_settings

logger = logging.getLogger(__name__)
settings = get_settings()

# Langfuse's isolated provider filters these non-LLM instrumentation scopes.
# OpenAI and LangChain are deliberately absent so their LLM spans remain.
BLOCKED_INSTRUMENTATION_SCOPES = [
    "opentelemetry.instrumentation.asyncio",
    "opentelemetry.instrumentation.fastapi",
    "opentelemetry.instrumentation.grpc",
    "opentelemetry.instrumentation.httpx",
    "opentelemetry.instrumentation.kafka",
    "opentelemetry.instrumentation.kafka-python",
    "opentelemetry.instrumentation.logging",
    "opentelemetry.instrumentation.requests",
    "opentelemetry.instrumentation.sqlalchemy",
    "opentelemetry.instrumentation.urllib",
    "opentelemetry.instrumentation.urllib3",
]

langfuse_client = None


class FilteringBatchSpanProcessor(BatchSpanProcessor):
    """BatchSpanProcessor that filters out noisy infrastructure spans."""

    def on_end(self, span: ReadableSpan) -> None:
        """Process only spans that survive the infrastructure filter."""
        if self._should_drop(span):
            return
        super().on_end(span)

    def _should_drop(self, span: ReadableSpan) -> bool:
        """Check whether a span should be dropped."""
        name = span.name
        if name in ["connect", "GET /metrics", "GET /", "GET /docs"]:
            return True
        return any(
            name.startswith(prefix) for prefix in ["SELECT", "INSERT", "OPTIONS ", "GET /health"]
        )


def _service_resource() -> Resource:
    return Resource.create(
        {
            "service.name": settings.otel_service_name,
            "service.version": settings.app_version,
        }
    )


def setup_opentelemetry():
    """Set up global system tracing for FastAPI/SQLAlchemy via Tempo."""
    global_provider = TracerProvider(resource=_service_resource())
    tempo_exporter = OTLPSpanExporter(endpoint=settings.otel_exporter_otlp_endpoint)
    global_provider.add_span_processor(FilteringBatchSpanProcessor(tempo_exporter))
    trace.set_tracer_provider(global_provider)
    return global_provider


def setup_langfuse():
    """Initialize Langfuse with an isolated, filtered, non-global provider."""
    global langfuse_client
    if langfuse_client is not None:
        return langfuse_client
    if not settings.langfuse_secret_key or not settings.langfuse_public_key:
        logger.info("Langfuse credentials not configured; LLM tracing is disabled")
        return None

    try:
        from langfuse import Langfuse

        isolated_provider = TracerProvider(resource=_service_resource())
        langfuse_client = Langfuse(
            public_key=settings.langfuse_public_key,
            secret_key=settings.langfuse_secret_key,
            host=settings.langfuse_host,
            tracer_provider=isolated_provider,
            blocked_instrumentation_scopes=BLOCKED_INSTRUMENTATION_SCOPES,
        )
        logger.info("Langfuse initialized with isolated LLM-only tracing")
    except Exception as exc:
        langfuse_client = None
        logger.warning(
            f"Failed to initialize Langfuse: {exc}. Continuing without Langfuse support."
        )
    return langfuse_client


def get_langfuse_client():
    """Return the configured Langfuse singleton, if tracing is enabled."""
    return langfuse_client


def get_openai_class():
    """Load Langfuse's process-wide OpenAI patch only after setup succeeds."""
    from openai import OpenAI

    if setup_langfuse() is None:
        return OpenAI
    try:
        from langfuse.openai import OpenAI as LangfuseOpenAI
    except ImportError:
        return OpenAI
    return LangfuseOpenAI


def instrument_fastapi(app):
    """Instrument FastAPI application."""
    FastAPIInstrumentor.instrument_app(app, excluded_urls="health,metrics")


def instrument_sqlalchemy(engine):
    """Instrument SQLAlchemy engine."""
    SQLAlchemyInstrumentor().instrument(engine=engine)
