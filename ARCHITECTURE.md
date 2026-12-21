# Architecture and Recovery Guide

## Purpose and scope

This guide describes the current system for a new engineer: what runs, where data goes, which failures are expected, and how to recover them. It is a source-supported overview, not a production deployment or performance certification.

Detailed endpoint examples, authentication and authorization, rate limits, PII policy, secrets policy, and retention policy are intentionally left for separate documentation.

## System overview

The platform detects and investigates anomalous logs. It combines statistical detection, semantic clustering, and LLM-assisted reasoning, but an anomaly score alone is not an incident.

The current pipeline has two tracks:

1. **Fast track:** every successfully parsed log is redacted and saved to PostgreSQL immediately, making it available without waiting for embeddings or LLM work.
2. **Priority track:** logs whose levels match `EMBEDDING_LOG_LEVELS` enter an in-memory queue for batched embeddings, vector storage, anomaly detection, and optional LLM validation.

Alert delivery is outside this repository. The backend produces anomaly and severity information that an alerting layer can consume; it does not provide a paging integration.

## Architecture and data flow

```text
Log sources
    |
    v
Fluent Bit
    |
    v
Kafka topic: logs-raw
    |
    v
FastAPI ingestion service
    |
    +--> Metadata extraction --> Presidio PII redaction
    |                                  |
    |                                  v
    |                         PostgreSQL fast save
    |                                  |
    |                                  +--> Kafka topic: logs-processed
    |                                  |
    |                                  +--> Dashboard/API reads
    |
    +--> Priority queue for configured log levels
               |
               v
       Batched OpenAI embeddings
               |
               +--> Qdrant vector + payload storage
               |
               v
       Tier 1 statistical detection
       (IsolationForest; Z-score/IQR available)
               |
               +--> HDBSCAN clustering and outlier context
               |
               +--> Optional Tier 2 LLM confirmation
               |
               v
       Reasoning agent: explanation, severity, remediation
               |
               v
       API/dashboard or an external alerting layer
```

### Request and investigation paths

The FastAPI application exposes log search, clustering, anomaly detection, standardized inference, and agent endpoints. The agent can analyze supplied log text or a stored log ID, with cluster context where available. The streaming analysis endpoint emits incremental server-sent events.

The dashboard calls these APIs. Its Compose definition is optional, as are the Grafana, Prometheus, Tempo, Kafbat, Langfuse, and Ollama definitions in the current Quick Start configuration. Do not infer that those optional processes are running merely because their integrations exist in code.

## Technology choices and rationale

| Component | Current role | Reason for the boundary |
|---|---|---|
| Fluent Bit | Collects and forwards logs | Keeps source-specific collection outside the analysis service. |
| Kafka | Raw and processed log topics | Decouples producers from processing and provides broker-managed buffering. |
| FastAPI | Ingestion, investigation, and inference APIs | Keeps HTTP access and application lifespan management in one Python service. |
| PostgreSQL | Structured logs and anomaly results | Provides the immediate, queryable record for the fast track. |
| Qdrant | Embeddings and semantic payloads | Separates vector similarity from relational queries. |
| OpenAI | Embeddings and LLM reasoning | Supplies semantic representations and structured analysis behind service boundaries. |
| IsolationForest, Z-score, IQR | Statistical anomaly scoring | Provides detection without requiring every decision to incur LLM latency or cost. |
| HDBSCAN | Semantic clusters and outliers | Groups related patterns without a predefined cluster count. |
| LangChain and reasoning services | Agent tools and analysis | Keeps root-cause and remediation workflows separate from ingestion. |
| Presidio | PII detection and redaction | Redacts the processed message before the normal storage and analysis path. |
| Next.js | Dashboard | Separates investigation UI from backend processing. |
| OpenTelemetry, Prometheus, Grafana, Tempo | Traces and metrics | Provides observability integrations; several services are optional in Compose. |
| Langfuse | LLM observations | Adds model-specific tracing when configured. |
| Doppler | Configuration secrets | Injects credentials at runtime rather than storing them in source. |

## Failure modes and mitigations

| Failure mode | Effect | Current mitigation or constraint |
|---|---|---|
| Unsupervised false positives | Unusual but harmless logs become candidates | Severity weighting and Tier 2 confirmation provide review signals. They do not eliminate false positives. |
| Semantic drift | Clusters and thresholds become less representative as services change | Review clusters and detection baselines as log behavior evolves; do not treat a trained baseline as permanent. |
| Kafka consumer lag | Bursts delay processing and detection | Kafka buffers accepted messages, but lag still delays the pipeline. Monitor consumer health and lag before increasing traffic. |
| PostgreSQL failure | The fast save fails and the log is not available through normal reads | `save_log_entry_fast` rolls back and returns failure. Restore PostgreSQL before relying on persisted results. |
| Qdrant or embedding failure | Priority analysis is incomplete even though a prior fast save may exist | Batch results count errors; missing embeddings are skipped rather than treated as successful analysis. |
| LLM latency or cost | Tier 2 validation and reasoning are slower or unavailable | Priority gating, batching, caching, configured budgets, and clustering LLM limits reduce use. They do not guarantee a latency target. |
| LLM validation failure | Confirmation or explanation is unavailable | Validation errors are caught; existing Tier 1 results remain the fallback. |
| Process restart | The in-memory priority queue is lost | PostgreSQL retains committed fast saves, but queued priority work is not durable. Recovery may require replay or requeueing. |
| Optional observability unavailable | Traces, dashboards, or LLM observations are absent | Keep application diagnosis separate from optional telemetry and verify which Compose services are enabled. |

## Graceful degradation

The system prioritizes the durable fast path over complete semantic analysis. A log can exist in PostgreSQL while embedding, vector storage, clustering, or LLM work is unavailable. That is partial degradation, not proof that the full pipeline succeeded.

The important operational distinction is:

- **Available:** the log was committed to PostgreSQL and can be read.
- **Analyzed:** the required priority stages completed and produced anomaly or reasoning results.
- **Alertable:** an external layer has consumed the result according to its own alert policy.

## Recovery procedures

### Kafka connection or consumer failure

1. Check broker health, advertised listeners, topic availability, and consumer health.
2. Restore the broker and network path. The Kafka service has bounded initialization, production, and reconnection retries.
3. If retries have exhausted or the backend is no longer consuming, restart the backend after Kafka is healthy.
4. Verify new logs arrive and check lag before treating the backlog as recovered.

### PostgreSQL failure

1. Restore database connectivity and health.
2. Check backend logs for failed fast saves and rolled-back transactions.
3. Replay or requeue affected source logs through a controlled operator process. A failed fast save is not a durable application-side record.

### Embedding, Qdrant, or LLM failure

1. Confirm that the fast saves committed and identify priority logs whose analysis failed.
2. Restore the failed dependency and its credentials or budget configuration.
3. Requeue the affected priority work through a controlled recovery process. Do not assume that a committed log automatically regains its missing embedding or analysis.
4. Run clustering or investigation only after vector storage and model calls are healthy. No automatic backfill guarantee is documented here.

### Suspected semantic drift or excess false positives

1. Compare current clusters and anomaly examples with the affected service's recent log formats.
2. Review thresholds, cluster context, and LLM confirmation results with an operator.
3. Reassess the detection baseline before widening alerting. Keep known false positives out of automatic paging until reviewed.

### Backend restart

The application lifespan stops ingestion and cancels its ingestion task during shutdown. On startup it creates database tables, ensures the Qdrant collection, and starts consumption. After any restart, verify actual ingestion and priority processing rather than relying only on the health endpoint.

## Source map

Use these files to verify behavior before changing this guide:

- `backend/app/main.py`: application startup, routers, instrumentation, and shutdown.
- `backend/app/services/ingestion_service.py`: parsing, redaction, fast save, and priority queue.
- `backend/app/services/kafka_service.py`: topics, health, retries, and reconnection.
- `backend/app/services/storage_service.py`: PostgreSQL fast path and priority batch processing.
- `backend/app/services/anomaly_detection_service.py`: statistical scoring.
- `backend/app/services/clustering_service.py`: HDBSCAN, outlier context, and LLM confirmation.
- `backend/app/services/llm_reasoning_service.py`: reasoning and streaming model calls.
- `backend/app/api/v1/`: log, inference, and agent HTTP boundaries.
- `infra/docker-compose.yml`: active and optional local services.
- `dashboard/nextjs-app/`: dashboard consumers.
