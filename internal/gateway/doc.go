// Package gateway is the public OpenAI-compatible listener. It authenticates
// API keys, picks a ready engine for the requested model (or for "auto",
// through a scheduler.Strategy), rewrites the model name, and streams the
// engine's answer back unchanged. ServeChat is the same chat route without
// the key check, for the admin playground.
//
// The gateway knows nothing about how deployments are created: whoever owns
// the lifecycle pushes the routable set with SetEndpoints whenever it
// changes.
//
// Every request that names a known model, and every playground chat, ends in
// one Usage record: who asked (API key or playground), which engine answered,
// the status, the time to the first byte and the token counts the engine
// reported. Tokens are read from the "usage" object on the way through; for
// streamed chat and text completions the gateway sets
// stream_options.include_usage itself and drops the extra usage-only chunk
// unless the client asked for it. UsageStore owns the usage table: it writes
// the records in batches off the request path, prunes them after
// UsageRetention, and buckets them for the Usage page (Aggregate).
package gateway
