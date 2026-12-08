// Package deploy owns models and deployments: the models and deployments
// tables, the node listing used for manual placement, and the loop that
// walks each deployment through Oakestra until its engine answers.
//
// It is deliberately not a reconciler. Every deployment row carries its
// own state, and each tick of the loop runs one idempotent step per row:
//
//	pending     ensure the application, adopt or create the service, deploy
//	scheduling  wait for Oakestra to report the instance RUNNING
//	starting    wait for the engine to answer /health and /v1/models
//	ready       probe; three failures in a row make it unhealthy
//	unhealthy   probe; the first success makes it ready again
//	failed      untouched until Retry or Delete
//	deleting    delete the service, then the row
//
// A failed deployment is never retried on its own and nothing is placed
// automatically. A transient Oakestra error leaves the row in its state with
// the error text recorded; the next tick tries again.
//
// The SLA depends on the node in one place: a GPU model served by vLLM on a
// unified-memory node (GPUs but no VRAM reported, e.g. a GB10) gets a
// --gpu-memory-utilization matching its memory_mb, unless the user set one
// (CapUnifiedMemory). Otherwise vLLM's default share (0.92, or 1.0 with the
// extensible KV cache of vLLM 0.34) would claim nearly all of the node's RAM. Creating a service therefore waits for a node listing
// of its cluster.
//
// Every vLLM argv without a --max-model-len also gets --max-model-len=auto
// (FitContextLength), on any node: vLLM's default is the model's full
// context, and a KV cache for that may not fit next to the weights.
//
// A model has capabilities: "chat" (the default) and "decisions" (vLLM's
// /v1/systemone and /v1/decisions). They travel with each Endpoint so the
// gateway routes by them. A vLLM argv of a model with "decisions" and no
// --logprobs-mode gets --logprobs-mode=raw_logprobs (EnableDecisions),
// because vLLM answers the decision endpoints with 501 without it. That makes
// capabilities part of the engine, so they are locked while deployed.
//
// Recommend sizes a new model from what its ModelPack artifact says
// (memory, GPUs, vLLM parsers); the API serves it to the model dialog and
// nothing stores it.
//
// Only ready rows are routable. Manager.OnChange tells the gateway about the
// routable set; deploy never imports the gateway.
package deploy
