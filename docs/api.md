# Using the API

Base URL: `http://<host>:8095/v1` (or your `OOA_PUBLIC_URL`). Every `/v1` call needs
`Authorization: Bearer sk-ooa-...`.

| Route | Notes |
|---|---|
| `POST /v1/chat/completions` | streaming (SSE) supported |
| `POST /v1/completions` | streaming supported |
| `POST /v1/embeddings` | model must serve embeddings (an explicitly named chat model is still passed to the engine) |
| `POST /v1/systemone` | structured decisions, needs vLLM 0.32 or newer; plain JSON, no streaming; model must serve decisions |
| `POST /v1/decisions` | structured decisions on a plain input, needs vLLM 0.33 or newer; same rules |
| `GET /v1/models` | models with at least one ready deployment, plus `auto` when some eligible model is ready; each carries a `capabilities` list (`chat`, `embeddings`, `decisions`), a `features` list (`tools`, `reasoning`) and, when the engines report one, `max_model_len` |
| `GET /v1/models/{id}` | one of the above, else 404 `model_not_found` |
| `GET /healthz`, `GET /readyz` | no key needed |

`model` is a model name or `auto`. A name routes to that model's ready deployments, least busy
first. `auto` routes among the ready deployments of models with "eligible for auto" set, ranked by
the configured strategy; if the strategy fails or takes longer than 2 seconds the gateway falls back
to `least-inflight`. If connecting to an engine fails before any response, the next candidate is
tried, up to `OOA_MAX_ATTEMPTS`, and the failed engine goes to the back of the line for 15 seconds.

A model serves the API families listed in its capabilities. Naming a model on a route it does not
serve answers 400 `model_not_supported`, and `auto` only considers models that serve the route.
See [Decision models](models.md#decision-models).

Errors use the OpenAI shape `{"error":{"message","type","param","code"}}`:

| Status | `code` | Meaning |
|---|---|---|
| 401 | `invalid_api_key` | missing, wrong or revoked key, or its owner no longer has access |
| 429 | `insufficient_quota` | the key owner's token quota for the window is used up |
| 400 | `invalid_json` | body is not a JSON object |
| 400 | `missing_required_parameter` | no `model` |
| 413 | `request_too_large` | body over `OOA_MAX_BODY_BYTES` |
| 404 | `model_not_found` | no such model |
| 400 | `model_not_supported` | the model does not serve this route (for example a chat-only model on `/v1/systemone`) |
| 404 | `not_found` | unknown `/v1` route (the key is checked first, so without one it is 401) |
| 503 | `no_deployment_available` | the model exists (or you asked for `auto`) but nothing is ready |
| 502 | `upstream_unreachable` | every tried engine failed to connect |
| 500 | `internal_error` | unexpected gateway error |

## Usage records

The gateway records every request that named a known model and keeps it for 31 days. Token counts
come from the engine's `usage` object (decision requests report `input_tokens` and `output_tokens`,
counted as prompt and completion tokens); for streamed completions the gateway asks for it with
`stream_options.include_usage` and drops that extra chunk unless the client asked for it too.

Who may create keys, and token limits per user, are in [access.md](access.md).
