// Package modelpack reads what a ModelPack artifact says about its model
// straight from the OCI registry, without pulling the weights: the
// manifest's layer sizes, the ModelPack model config, the Hugging Face
// config.json and the chat template. Those are a few kilobytes even for a
// model of tens of gigabytes, so the model dialog can size a model before
// anyone deploys it.
//
// Registry facts the client relies on:
//   - A reference without a registry host means Docker Hub, which is served
//     at registry-1.docker.io and keeps single-name repositories under
//     library/. localhost and 127.0.0.1 are spoken to over plain HTTP, every
//     other host over HTTPS.
//   - Pulls are anonymous. A registry that wants a token answers 401 with
//     WWW-Authenticate: Bearer realm=...,service=...,scope=...; the token
//     comes from GET realm?service=&scope= as "token" or "access_token".
//     Private models answer 401 again or 403, reported as such.
//   - A ModelPack manifest has config media type
//     application/vnd.cncf.model.config.v1+json. Weight layers are
//     application/vnd.cncf.model.weight.v1.* and configuration files
//     application/vnd.cncf.model.weight.config.v1.*; each layer names its
//     file in the org.cncf.model.filepath annotation, relative to the
//     artifact root.
//   - Blob downloads may redirect to object storage. net/http drops the
//     Authorization header when a redirect leaves the registry host, which
//     is what those signed URLs require.
//
// Check reads the manifest only and is what model creation and reference
// edits run. Failures carry one of the Err* sentinels and a details.reason
// (invalid_reference, not_found, private, not_modelpack, unreachable) so the
// caller can tell a reference that is wrong from a registry that cannot be
// asked: the former blocks saving, the latter must not.
//
// The KV cache estimate counts only layers that keep a KV cache: hybrid
// models such as Qwen3.5 list linear attention layers in layer_types (or
// set full_attention_interval), and counting those as well would overstate
// the cache fourfold. Multi-latent attention (kv_lora_rank) stores one
// compressed latent per layer instead of keys and values. Full attention
// layers may have wider heads than the rest (global_head_dim in Gemma 4),
// and a looped model (loop_config) keeps one cache per pass of a repeated
// layer. The estimate assumes a 16-bit cache, vLLM's default for 16-bit and
// FP8 checkpoints.
package modelpack
