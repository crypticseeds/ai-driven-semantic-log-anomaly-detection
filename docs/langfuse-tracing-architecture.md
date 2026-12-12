# Langfuse tracing architecture

The application uses two separate OpenTelemetry providers:

- The **global provider** exports FastAPI, database and infrastructure traces to Tempo. Noisy health, metrics and write-noise spans are filtered first.
- An **isolated Langfuse provider** is created only when `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` are configured. It never becomes the process-global provider.

The isolated provider filters HTTP, database, messaging and logging instrumentation scopes. OpenAI and LangChain scopes remain enabled for LLM observations.

## Integration points

- Embedding and reasoning services use Langfuse's OpenAI-compatible client. The package is already a locked application dependency; no additional dependency is required.
- The LangChain agent adds `CallbackHandler` to invocation configuration only after Langfuse has been configured. Calls made without Langfuse need no callback and retain their existing behavior.
- FastAPI startup initializes system tracing before Langfuse. Initialization failure leaves the service available without LLM tracing.

This separation keeps HTTP and system traces out of Langfuse while preserving complete system telemetry in Tempo and LLM-specific observations in Langfuse.

## Verification

`backend/tests/unit/test_langfuse_tracing.py` verifies blocked scopes, disabled credentials, provider isolation, unchanged global system tracing, and conditional LangChain callback behavior. Run only the affected files locally; the complete suite runs in GitHub Actions.
