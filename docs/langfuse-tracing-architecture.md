# Langfuse tracing architecture

The application uses two separate OpenTelemetry providers:

- The **global provider** exports FastAPI, database and infrastructure traces to Tempo. Noisy health, metrics and write-noise spans are filtered first.
- An **isolated Langfuse provider** is created only when `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` are configured. It never becomes the process-global provider.

The isolated provider filters HTTP, database, messaging and logging instrumentation scopes. OpenAI and LangChain scopes remain enabled for LLM observations.

## Integration points

- Embedding and reasoning services select Langfuse's OpenAI-compatible client only after Langfuse setup succeeds. Disabled or failed setup retains the plain OpenAI client and does not activate the SDK's process-wide patch. The package is already a locked application dependency; no additional dependency is required.
- The LangChain agent creates one surrounding agent observation. Its OpenAI model calls use the same OpenAI integration, without a second callback-generated model trace.
- Langfuse setup is idempotent and FastAPI startup retains the setup hook. Initialization failure leaves the service available without LLM tracing.

This separation keeps HTTP and system traces out of Langfuse while preserving complete system telemetry in Tempo and LLM-specific observations in Langfuse.

## Verification

`backend/tests/unit/test_langfuse_tracing.py` verifies exact blocked scope names, disabled credentials, setup-gated OpenAI wrapper loading, provider isolation, unchanged global system tracing, and single-agent/model observation behavior. Run only the affected files locally; the complete suite runs in GitHub Actions.
