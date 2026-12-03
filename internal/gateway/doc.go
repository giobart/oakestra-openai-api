// Package gateway is the public OpenAI-compatible listener. It authenticates
// API keys, picks a ready engine for the requested model (or for "auto",
// through a scheduler.Strategy), and streams the engine's answer back
// unchanged. The request body is forwarded as sent unless it must change:
// "auto" is replaced by the chosen model, and streams get
// stream_options.include_usage so their tokens can be counted.
//
// ServeChat is the same chat route without the key check, for the admin
// playground; the caller names the dashboard user with WithUser.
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
// counts the engine reported. Tokens are read from the "usage" object on the way through; for
// streamed chat and text completions the gateway sets
// stream_options.include_usage itself and drops the extra usage-only chunk
// unless the client asked for it. UsageStore owns the usage table: it writes
// the records in batches off the request path, prunes them after
// UsageRetention, and buckets them for the Usage page (Aggregate).
package gateway
