# Architecture Documentation

## 1. Problem Framing
We need an agent that can look at any backend API description, actually execute each endpoint once, and classify the outcome as “valid”, “invalid endpoint”, “insufficient scopes”, or “error”. The solution must be app-agnostic (no Gmail-specific hacks), minimize false negatives, and expose a clear reasoning path that scales to unseen apps.

## 2. Project Structure
All runtime code lives under `src/`, while the repository root keeps helper scripts plus generated artifacts (`debug.log`, `report.json`). The relevant layout is:

```
.
├─ bun.lock / package.json            # Bun workspace + dependencies
├─ src/
│  ├─ run.ts                          # Provided harness that loads endpoints and reports results
│  ├─ agent.ts                        # Orchestrator + endpoint workers (your implementation)
│  ├─ connect.ts                      # Helper script to link Gmail + Calendar accounts
│  ├─ constants.ts / types.ts         # Shared configuration + strong typing for endpoints
│  ├─ endpoints.json                  # Input dataset consumed by the runner
│  ├─ interfaces/                     # Context types shared across workers
│  │  ├─ endpointAgentContext.ts
│  │  ├─ pendingSignal.ts
│  │  └─ cacheBucket.ts
│  └─ lib/
│     ├─ routing.ts                   # Account/base-URL discovery and binding
│     ├─ resourceStore.ts             # Dependency-aware cache of IDs/bodies
│     ├─ requestBuilder.ts            # Query+body heuristics
│     ├─ http.ts                      # proxyExecute wrapper with retries/timeouts
│     ├─ classifier.ts                # Status translation + payload scrubbing
│     └─ logger.ts                    # Structured logs persisted to debug.log
├─ ARCHITECTURE.md / PREPARATION.md   # Documentation
├─ scaffold.sh / setup.sh / upload.sh # Local automation helpers
└─ report.json / debug.log            # Generated when the agent runs
```

Each folder mirrors a logical concern in the runtime: `lib/` hosts stateless utilities, `interfaces/` defines shared contracts so the worker orchestration stays type-safe, and `agent.ts` stitches everything together before emitting the structured `ValidationDigest` that `run.ts` persists.

## 3. System Overview
`bun src/run.ts` (unchanged from the harness) flattens `src/endpoints.json` and calls `runAgent()` in `src/agent.ts`. That orchestrator is responsible for discovery, dependency management, execution, classification, and aggregation. The code centers around five collaborating utilities:

1. **Routing layer (`lib/routing.ts`)** – Discovers which connected account + base URL to use for each endpoint prefix.
2. **Resource cache (`lib/resourceStore.ts`)** – Stores list/create responses so other endpoints can reuse grounded IDs.
3. **Request planner (`lib/requestBuilder.ts`)** – Builds query parameters and several plausible body variants per schema hints.
4. **Execution harness (`lib/http.ts`)** – Wraps Composio’s `proxyExecute` with retries, exponential backoff, and timeout safety.
5. **Classifier & logging (`lib/classifier.ts`, `lib/logger.ts`)** – Assigns the required `EndpointVerdict`, sanitizes data, and emits traceable logs.

```
                    ┌────────────────────┐
                    │ src/endpoints.json │
                    └──────────┬─────────┘
                               │ flatten
┌────────────────────┐         │
│ bun src/run.ts     │─────────┘
└──────────┬─────────┘
           │ runAgent()
           ▼
┌────────────────────────────────────────────────────────────┐
│ Orchestrator (src/agent.ts)                                │
│  • prime logs & caches                                     │
│  • discoverRouteTable                                      │
│  • spawn one worker per endpoint                           │
└──────────┬──────────────────────────┬───────────────────────┘
           │ shared context           │ shared context
           ▼                          ▼
┌──────────────────────┐        ┌──────────────────────┐
│ Endpoint Agent i     │  ...   │ Endpoint Agent n     │
│  • resolve IDs       │        │  • plan body attempts│
│  • execute & classify│        │  • log + report      │
└──────────┬───────────┘        └──────────┬───────────┘
           │ shared utilities             │
           ▼                              ▼
┌────────────────────────────────────────────────────────────┐
│ Shared utilities (src/lib/*)                               │
│  routing.resolveEndpoint  → choose account/base URL        │
│  resourceStore            → capture + withdraw identifiers │
│  requestBuilder           → synthesize params + bodies     │
│  http.dispatchWithRetries → proxyExecute + timeout/backoff │
│  classifier/logger        → verdict + scrubbed responses   │
└────────────────────────────────────────────────────────────┘
```

Once every worker finishes, the orchestrator normalizes scope metadata, tallies the status summary, and hands a `ValidationDigest` back to `run.ts`, which validates and writes `report.json`.

## 4. Routing Discovery
The connected account list can contain multiple toolkits (Gmail, Calendar, others). Endpoints are grouped by their first two path segments (e.g., `/gmail/v1`). For each group we:
- Pick every GET endpoint without path params as a “probe”.
- Execute the probe for each active account; success (2xx) means we’ve found the correct account+base URL.
- If the probe returns an HTML 404, we try common Google hostnames (`{service}.googleapis.com`, `www.googleapis.com`) and repeat.
- If the probe returns 401/403, we skip to the next account because that toolkit doesn’t match the path.
- As a fallback, we keep the first active account so endpoints still run even if discovery fails.

This produces a map: `prefix -> { accountId, baseUrl }`. Each worker uses this to route its requests without guessing.

## 5. Dependency Resolution
Endpoints with `{param}` in the path must fetch real IDs. Strategy:
1. **Signals** – Every list/create endpoint registers a deferred promise in a `signals` map. Dependents await the signal before trying to resolve IDs.
2. **ResourceStore** – Successful responses are normalized and cached per base path. Extraction prioritizes arrays that contain ID-like fields (`id`, `uid`, `uuid`, etc.).
3. **Provider execution** – If the cache is empty, the worker finds the best provider (GET list preferred, else any endpoint at the same base path) and executes it eagerly to populate the cache.
4. **Peer wait** – Some IDs only appear after a create/delete. If no ID is found after waiting for the provider signal, the worker sleeps briefly to give peer endpoints a chance to populate the cache and then retries.
5. **Fallback + guardrails** – When no ID can be resolved, the worker inserts a placeholder value but later downgrades “structured 404” responses from `invalid_endpoint` to `error` to avoid blaming a valid endpoint for our missing test data. If the provider call failed with 401/403, the dependent endpoint is labeled `insufficient_scopes` with a summary that explains the dependency failure.

## 6. Request Construction
- **Query params**: All required fields are populated with heuristic values; optional `maxResults` gets `5` to contain payload size.
- **Body variations**: For endpoints with bodies, we generate multiple versions:
  - Required fields with rich nested objects (timestamps, time zones, base64 emails).
  - Simplified versions where nested objects collapse to `{ value: "sample" }` to satisfy APIs that dislike complex structures.
  - Required + optional merge, as some APIs need optional metadata to succeed.
  - Empty object for endpoints that accept no body despite schema noise.
- Field heuristics read description keywords (RFC3339, “raw” for Gmail messages, “email address”, “URL”) to fill realistic sample data.

## 7. Execution & Classification
- All network calls go through `executeWithRetry`, which wraps `proxyExecute` with a 30s timeout, three attempts, and exponential backoff. HTML error pages are interpreted as routing/invalid-path hints.
- Responses are fed into `classify`, which marks 2xx as `valid`, HTML/405 as `invalid_endpoint`, 401/403 or permission keywords as `insufficient_scopes`, and everything else as `error`. Structured JSON 404s are treated as “resource missing” unless the endpoint had no path params.
- Response bodies are sanitized (emails/phones redacted, large blobs truncated) before landing in the report.
- Each worker writes structured logs to `debug.log` so we can trace dependency waits, retries, timeouts, and classifications.

## 8. Avoiding False Negatives
- **Routing discovery** prevents calling Gmail endpoints with a Calendar account (which would return HTML 404 even for valid paths).
- **Dependency orchestration** ensures we only call detail endpoints with real IDs or explicitly report scope-blocked dependencies.
- **Multiple body attempts** drastically reduce the odds of “valid endpoint misclassified as error” due to one bad payload.
- **Retry / timeout logic** distinguishes transient infrastructure problems from true API failures.
- **Structured-error guard** prevents placeholder 404s from being labeled `invalid_endpoint`.

## 9. Results & Validation
Running `bun src/run.ts` against the provided Gmail + Google Calendar suite produces:
- `valid: 13`
- `invalid_endpoint: 3` (the known fake endpoints in endpoints.json)
- `insufficient_scopes: 0`
- `error: 0`

`report.json` and `debug.log` capture both the sanitized responses and the reasoning trail for audit.

## 10. Future Enhancements
- **Graph reasoning**: Build an explicit dependency graph so multi-hop dependencies (e.g., ticket → comment → attachment) can be resolved recursively.
- **Adaptive peer waits**: Replace the static 1.5s wait with event-based notifications from the cache.
- **Schema-driven bodies**: If richer OpenAPI schemas are available, generate payloads via JSON Schema sampling rather than heuristics.
- **Automatic cleanup**: Send counter-operations (delete drafts/events) after validation to keep the connected account tidy.
- **Scope introspection**: Fetch available scopes per connected account to pre-classify endpoints that can never succeed with current credentials.
