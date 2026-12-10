// Package gateway is the public OpenAI-compatible listener. It authenticates
// API keys, picks a ready engine for the requested model (or for "auto",
// through a scheduler.Strategy), and streams the engine's answer back
// unchanged. The request body is forwarded as sent unless it must change:
// "auto" is replaced by the chosen model, and streams get
// stream_options.include_usage so their tokens can be counted.
//
// The routes are the OpenAI ones (/v1/chat/completions, /v1/completions,
// /v1/embeddings) and vLLM's decision endpoints (/v1/systemone,
// /v1/decisions), which go through the same plain relay. Each route needs a
// capability: "chat" for chat and text completions, "embeddings" for
// /v1/embeddings, "decisions" for the others. An endpoint without
// capabilities counts as chat only. "auto" picks only among endpoints with
// the route's capability (503 no_deployment_available when there is none),
// and an explicit model without it gets 400 model_not_supported before any
// engine is tried. Models saved before "embeddings" existed served
// embeddings under "chat", so an explicit model with "chat" still reaches
// /v1/embeddings and the engine decides; "auto" never does that.
// /v1/models lists each
// model's capabilities, and "auto" with the union of what it can route.
//
// /v1/models also reports each model's context length and features,
// aggregated over its ready endpoints since a request may reach any of them:
// max_model_len is the smallest positive Endpoint.MaxModelLen (omitted when
// none reports one), and features ("tools", "reasoning") are those every
// endpoint has. "auto" reports the smallest window among the auto
// endpoints that serve chat and no features. created is the model's
// creation time, and the gateway's start for "auto". Nothing in the answer
// tells endpoints apart.
//
// ServePlayground returns one of these routes without the key check, for the
// admin playground; the caller names the dashboard user with WithUser.
//
// Every request belongs to a user: the key's owner (from the Authenticator)
// or the playground user. Before proxying, the gateway compares the tokens
// that user spent in the quota window (UsedTokens, cached for a few seconds)
// with the limit from its QuotaSource and answers 429 insufficient_quota once
// it is used up. The check is soft: a request that crosses the limit still
// finishes. Keys without an owner are never limited. The gateway knows
// nothing about grants or policies; whoever wires it supplies both.
//
// The gateway knows nothing about how deployments are created: whoever owns
// the lifecycle pushes the routable set with SetEndpoints whenever it
// changes.
//
// Every request that names a known model, and every playground chat, ends in
// one Usage record: who asked (API key or playground, and the user), which
// engine answered, the status, the time to the first byte and the token
// counts the engine reported. Tokens are read from the "usage" object on the
// way through, as prompt_tokens and completion_tokens or, from the decision
// endpoints, input_tokens and output_tokens; for
// streamed chat and text completions the gateway sets
// stream_options.include_usage itself and drops the extra usage-only chunk
// unless the client asked for it. UsageStore owns the usage table: it writes
// the records in batches off the request path, prunes them after
// UsageRetention, and buckets them for the Usage page (Aggregate).
package gateway
