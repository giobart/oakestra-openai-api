# Models

How a model is defined on the Models page, how the addon turns that definition into an engine
command, and how the model dialog sizes a model.

## Models page

"Add model" first shows the catalog: the chat and decision models of
[oakestra-modelpack-models](https://github.com/robertjndw/oakestra-modelpack-models) (set by
`OOA_CATALOG_REPO`), each with its use cases, download size, the memory and GPU a node needs, its
context length and license. A decision model is added with Serves set to Decisions. The list is read from GitHub and the model registry and cached for an
hour; a model whose build has not been published yet is left out. "Add" opens the dialog filled in
for that model, and "Add your own" opens it empty.

| Field | Meaning |
|---|---|
| Name | The value clients pass as `model`. Unique; `auto` is reserved. Also the name the engine serves. |
| ModelPack reference | OCI reference of the model, passed to the CSI driver. Saving checks the registry: a reference that does not exist or is not a ModelPack model is refused. A private repository or an unreachable registry only logs a warning, since the node may hold credentials the addon lacks. |
| Engine image | Container image of the engine. Empty means `OOA_DEFAULT_ENGINE_IMAGE` (vLLM). A short Docker Hub name such as `vllm/vllm-openai` is sent to Oakestra as `docker.io/vllm/vllm-openai`, because the node engine's containerd does not add the registry itself. |
| Extra engine arguments | One per line, appended to the engine command. |
| Command override | Optional argv, one element per line, for engines other than vLLM. |
| Memory, GPUs | Resources requested in the SLA. Memory is entered in GB or MB. A new model asks for 1 GPU, which the default vLLM image needs. |
| Serves | What the model answers: Chat (chat, completions), Embeddings (`/v1/embeddings`) and/or Decisions (`/v1/systemone`, `/v1/decisions`). Defaults to Chat. Locked while the model has deployments. |
| Eligible for auto | Whether `auto` may route to this model. |

The dialog reads the model's size, context length and chat template from its registry and suggests
memory, GPUs and engine arguments; [Sizing from the artifact](#sizing-from-the-artifact) explains how.

While a model has deployments only "eligible for auto" and labels can be edited. A model can be
deleted once its deployments are removed.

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
  overhead (6 GiB plus a tenth of the weights), in whole GB. A 27B FP8 model gets 40 GB, a 4B BF16
  one 19 GB. More memory gives a longer context (see [Context length](#context-length)).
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

vLLM claims `--gpu-memory-utilization` of the device memory it sees (0.92 by default, or all of it
with the extensible KV cache that vLLM 0.34 turns on for CUDA). On a node whose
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

## Decision models

vLLM can answer fixed questions about a piece of text with a probability for each answer instead
of free-form text. vLLM calls these [Structured Decisions
Models](https://docs.vllm.ai/en/latest/models/structured_decisions_models/). Questions are choice,
yes/no (`noul` on `/v1/systemone`, `predicate` on `/v1/decisions`) or score; the engine returns the
answer, the probability of every label and a confidence, all read from the model's logprobs. The
gateway proxies two routes:

| Route | Needs vLLM | Body |
|---|---|---|
| `POST /v1/systemone` | 0.32 or newer | a `state` (any JSON) plus `questions`, an object keyed by question id |
| `POST /v1/decisions` | 0.33 or newer | an `input` string plus `questions`, an array of named questions |

Both are plain JSON without streaming. The default engine image is vLLM 0.34, which serves both.
Only generative models (Qwen3, Gemma 4 and the like) answer `/v1/decisions`. Dedicated decision
checkpoints such as Decision 3.0 or Clef only answer `/v1/systemone`; vLLM returns 501 for them on
`/v1/decisions`.

**Capabilities.** A model's "Serves" field (`capabilities` in the admin API) lists `chat`,
`embeddings` and/or `decisions`. The default is chat only, and it is locked while the model has
deployments. Plain generation models such as Qwen3 or Gemma 4 can serve chat and decisions.
Dedicated decision checkpoints such as Clef-Flash or Decision 3.0 serve decisions only, so untick
Chat for them. Embedding models need Embeddings, which cannot be combined with Decisions. Naming a
model on a route it does not serve answers 400 `model_not_supported`; `auto` only routes to models
that serve the route, and `/v1/models` shows each model's `capabilities`. A chat model is still
accepted on `/v1/embeddings` when named explicitly, so models saved before Embeddings existed keep
working, but `auto` never sends embeddings to it.

**What `/v1/models` reports.** Besides `capabilities`, each model carries `features`: `tools` when
its engine runs with `--enable-auto-tool-choice` (vLLM rejects `tools` otherwise) and `reasoning`
when it runs with `--reasoning-parser`. `max_model_len` is the context length the engines report
in their own `/v1/models`, the smallest across the model's ready deployments, since vLLM settles
it at startup and it can differ per node. Engines that do not report one, such as llama.cpp, leave
the field out. `auto` reports the smallest window among the chat models it may pick and no
features. `created` is when the model was created.

**Engine flags.** vLLM answers the decision routes with 501 unless it runs with a logprobs mode.
For a model that serves decisions, the addon appends `--logprobs-mode=raw_logprobs` when the engine
runs `vllm serve` (the default command or an override that starts with it) and neither the command
nor the extra arguments set `--logprobs-mode`. With any other command, pass the flag yourself.
Do not add `--enable-prefix-caching`: vLLM already turns it on for generative models, and Decision
3.0 is served as a pooling model that does not support it, so forcing it on can give wrong answers.

Decision 3.0 and Clef build a fixed prompt and answer 400 to a top-level `instructions` field.
Put the context in `state` or in each question's `instructions` instead.

Usage and quotas count the response's `input_tokens` and `output_tokens` as prompt and completion
tokens.

```sh
curl http://localhost:8095/v1/systemone \
  -H "Authorization: Bearer sk-ooa-..." \
  -H "Content-Type: application/json" \
  -d '{
    "model": "judge",
    "state": {"ticket": "I was charged twice for my March invoice, please refund one."},
    "instructions": "You triage support tickets.",
    "questions": {
      "team": {"type": "choice", "instructions": "Which team handles this?",
               "criteria": {"billing": "payments and refunds", "technical": null, "sales": null}},
      "locked": {"type": "noul", "instructions": "Is the customer blocked right now?",
                 "criteria": {"true": "the account is locked or money is moving"}},
      "tone": {"type": "score", "instructions": "How upset is the customer?",
               "criteria": ["calm", "annoyed", "furious"]}
    }
  }'
```

Each question has exactly `type`, `instructions` and `criteria`; any other field is a 400. For
`choice`, `criteria` maps each option name to a description or null. For `noul` (a yes/no
question) it is null or an object with optional `true` and `false` descriptions. For `score` it is
the ordered list of level names, at least two.

`answers` is an object keyed by the same ids. A `choice` answer names the picked option in
`choice`; a `noul` answer gives the probability of yes as a number in `noul`; a `score` answer gives
the expected 0-indexed level as a number in `score`, with a `legend` from index to level name. Each
answer also has `probabilities` and `confidence`, and the response has `usage` and `diagnostics`.
The addon passes the body through unchanged; see the vLLM documentation for the details. To try it
out, use the Decision mode on the Playground page.
