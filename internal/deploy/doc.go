// Package deploy owns models and deployments: the models, deployments and
// node_drains tables, the node listing used for manual placement, and the
// loop that walks each deployment through Oakestra until its engine answers.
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
// Each row also carries a phase for the UI (Phase), which the lifecycle
// never reads. Every state but scheduling has one fixed phase: pending is
// creating, starting is loading, deleting is stopping, and ready,
// unhealthy and failed have none. Scheduling takes its phase from the
// status Oakestra reports for the instance on each tick: placing while a
// cluster and node are chosen (REQUESTED, CLUSTER_SCHEDULED or no instance
// yet), sending once it is handed to the node (NODE_SCHEDULED), and
// downloading while the node pulls the image, the CSI driver fetches the
// model and the container is created (INSTANTIATION, CREATING, CREATED).
// phase_since only moves when the phase changes.
//
// Removing a deployment does not stop a download already under way: the
// node engine cannot cancel a CSI mount in progress, so the node keeps
// fetching the weights until the mount ends. DeleteDeployment therefore
// records a drain (Drain, table node_drains) for the node and the model
// reference when the phase was sending or downloading, lasting
// OOA_SCHEDULE_TIMEOUT. While it lasts CreateDeployment refuses that
// reference on that node with a 409, so two copies do not download at
// once. Drains are keyed by reference, so deleting and re-creating the
// model does not lift one; the node list carries the current drains, and
// the loop deletes the ended ones.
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
// A model has capabilities: "chat" (the default; chat and text completions),
// "embeddings" (/v1/embeddings) and "decisions" (vLLM's /v1/systemone and
// /v1/decisions). Decisions cannot be combined with embeddings, since
// decisions need generation. No migration sorts existing models into
// embeddings: the gateway lets an explicit chat model through to
// /v1/embeddings instead, and the user adds the capability later.
// Capabilities travel with each Endpoint so the gateway routes by them. A
// vLLM argv of a model with "decisions" and no --logprobs-mode gets
// --logprobs-mode=raw_logprobs (EnableDecisions), because vLLM answers the
// decision endpoints with 501 without it. That makes capabilities part of
// the engine, so they are locked while deployed.
//
// Endpoints also carry what the gateway reports in /v1/models. Features
// (Features: "tools" for --enable-auto-tool-choice, "reasoning" for
// --reasoning-parser) follow from the model's argv alone, and the engine
// fields are locked while deployed, so they are computed when a row is
// read. The context length is the engine's: vLLM settles
// --max-model-len=auto at startup, so it can differ per node. Each
// successful probe reads max_model_len from the engine's /v1/models (the
// entry with the served name, or the only one) and stores it in
// deployments.max_model_len when it changed. A valid answer without it
// stores 0; an unreadable one keeps the last value, so a cut-off read
// cannot widen the window the gateway reports. Neither fails the probe.
// llama.cpp reports only its training context, which is not read. Retry
// resets the column to 0 for the next engine.
//
// Recommend sizes a new model from what its ModelPack artifact says
// (memory, GPUs, vLLM parsers); the API serves it to the model dialog and
// nothing stores it.
//
// Only ready rows are routable. Manager.OnChange tells the gateway about the
// routable set; deploy never imports the gateway.
package deploy
