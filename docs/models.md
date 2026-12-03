# Models

How the addon turns a model definition into an engine command, and how the model dialog sizes a
model. The field list is in the [README](../README.md#models-page).

## Engine command

Without a command override the engine runs
`vllm serve /model --served-model-name <name> --port 8000 --api-key <engine key>` plus your extra
arguments. The container port defaults to 8000.

With an override, these placeholders are replaced in every element: `{model_path}` (the mount
path, `OOA_MODEL_MOUNT_PATH`), `{name}`, `{port}` and `{api_key}`. The override exists because the
SLA `cmd` replaces the image's entrypoint and command entirely, so an image alone is not enough for
an engine whose server is not started by default. Your command must serve the OpenAI API on
`{port}`, answer `/health` and `/v1/models`, and require `{api_key}` as bearer token.

Labels and the container port are not in the dialog; set them through the admin API with
`PATCH /admin/v1/models/{id}` (`labels`, `container_port`). A [custom scheduler
strategy](scheduler.md) reads the labels.

## Sizing from the artifact

Once a reference is entered, the dialog reads the model from its registry without pulling the
weights (`POST /admin/v1/models/inspect`, admins only): the weight size from the manifest, the
context length and attention layout from `config.json`, and from the chat template whether the
model thinks and how it calls tools. It shows those facts and recommends:

- Memory: the weights, a KV cache for 32k tokens (or the model's context, if shorter) and vLLM's
  overhead (4 GiB plus a tenth of the weights), in whole GB. A 27B FP8 model gets 38 GB, a 4B BF16
  one 17 GB. More memory gives a longer context (see [Context length](#context-length)).
- GPUs: 1. More GPUs also need `--tensor-parallel-size`.
- Engine arguments: vLLM's reasoning and tool call parsers for the template's format, when vLLM
  has a parser for it: `--reasoning-parser=qwen3` for Qwen models that think,
  `--reasoning-parser=deepseek_r1` for DeepSeek, and `--enable-auto-tool-choice` with
  `--tool-call-parser=hermes` (JSON tool calls) or `qwen3_coder` (Qwen's XML tool calls).

A new model gets these values in every field you have not edited, and its name from the
repository. When you edit a model, or have changed a field yourself, "Use recommended" applies
them. Below the resources the dialog lists the nodes that can run the model as entered: an active
node with the ModelPack CSI driver, enough GPUs, and memory for it (92% of the VRAM on a GPU with
its own, vLLM's default, and 90% of the RAM on a GPU that shares it). Only public models can be
read; for a private one the dialog says so and leaves the fields alone.

## GPUs that share memory with the host

vLLM claims `--gpu-memory-utilization` (default 0.92) of the device memory it sees. On a node whose
GPU reports no VRAM of its own, such as an NVIDIA GB10 (DGX Spark), that memory is the node's RAM,
so the default would take nearly all of it, starve the OS and leave no room for a second engine.

When a GPU model runs `vllm serve` on such a node and neither the command nor the extra arguments
set the flag, the addon appends `--gpu-memory-utilization=<memory / node total memory>`, rounded
up to whole percent and kept between 0.01 and 0.9. A 16 GB model on a 128 GB Spark gets 0.13. vLLM
then uses what the SLA reserves, so set Memory to what the model needs for weights plus KV cache.
Set the flag yourself to override it; nodes with dedicated VRAM keep vLLM's default.

## Context length

vLLM's default context length is the model's full context, often 128k or 256k tokens. Its KV cache
can need more memory than is left after the weights, and vLLM then exits after loading them. When
`vllm serve` runs and neither the command nor the extra arguments set `--max-model-len`, the addon
appends `--max-model-len=auto`: vLLM uses the full context if it fits and the largest length that
fits otherwise. More memory gives a longer context. Set `--max-model-len` yourself to pick a
length, or if your engine image is a vLLM that does not accept `auto` (the default image does).
