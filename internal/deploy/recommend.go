package deploy

import (
	"math"
	"strings"

	"github.com/robertjndw/oakestra-openai-api/internal/modelpack"
)

// Recommendation is how the model dialog prefills a new model.
type Recommendation struct {
	// MemoryMB covers the weights, a KV cache of ContextLength tokens and
	// vLLM's own overhead, in whole GiB.
	MemoryMB int `json:"memory_mb"`
	// VGPUs is 1: the default engine is vLLM for GPUs, and more than one
	// GPU needs --tensor-parallel-size, which the user has to choose.
	VGPUs int `json:"vgpus"`
	// ContextLength is the context MemoryMB was sized for. The engine gets
	// --max-model-len=auto (FitContextLength), so more memory buys more.
	ContextLength int `json:"context_length"`
	// EngineArgs are the vLLM parsers the chat template calls for.
	EngineArgs []string `json:"engine_args"`
}

// recommendedContext is long enough for chat and agents with tools while
// keeping the KV cache small next to the weights; a model with a shorter
// context is sized for its own.
const recommendedContext = 32768

// Overhead beyond weights and KV cache: CUDA graphs, activations and the
// PyTorch allocator. Measured on a GB10 with vLLM 0.31: a 27B FP8 model
// (28.7 GiB of weights) left 15.4 GiB of KV cache out of a 49.9 GiB budget,
// so about 6 GiB went to overhead. The base alone covers that and the share
// of the weights on top is margin, because it is a single measurement and
// other workloads on a GPU that shares the host's memory can eat into the
// budget. Running short only costs context length, so the margin is small.
const (
	overheadBaseBytes   = 6 << 30
	overheadWeightShare = 0.10
)

// Recommend sizes a model from what its artifact says. Without a config.json
// the KV cache cannot be estimated and the overhead share stands in for it.
func Recommend(info modelpack.Info) Recommendation {
	ctx := recommendedContext
	if info.MaxContext > 0 && info.MaxContext < ctx {
		ctx = info.MaxContext
	}
	need := float64(info.WeightsBytes) + float64(info.KVBytesPerToken)*float64(ctx) +
		overheadBaseBytes + overheadWeightShare*float64(info.WeightsBytes)
	gib := int(math.Ceil(need / (1 << 30)))
	return Recommendation{
		MemoryMB:      gib * 1024,
		VGPUs:         1,
		ContextLength: ctx,
		EngineArgs:    parserArgs(info),
	}
}

// parserArgs picks vLLM's reasoning and tool call parsers. Each one names a
// format, not a model, but only formats whose parser is known are named: a
// wrong parser drops the reply or fails tool calls, which is worse than
// none (the playground still separates <think> blocks itself). The names
// are registered in vLLM 0.31 and 0.34.
func parserArgs(info modelpack.Info) []string {
	family := strings.ToLower(info.ModelType)
	qwen := strings.HasPrefix(family, "qwen")
	args := []string{}
	if info.Reasoning {
		switch {
		case qwen:
			args = append(args, "--reasoning-parser=qwen3")
		case strings.HasPrefix(family, "deepseek"):
			args = append(args, "--reasoning-parser=deepseek_r1")
		}
	}
	var tools string
	switch {
	case info.ToolCalls == "xml" && qwen:
		tools = "qwen3_coder"
	case info.ToolCalls == "json":
		// <tool_call>{"name":...,"arguments":...}</tool_call> is the Hermes
		// format, which Qwen, Hermes and others share.
		tools = "hermes"
	}
	if tools != "" {
		args = append(args, "--enable-auto-tool-choice", "--tool-call-parser="+tools)
	}
	return args
}
