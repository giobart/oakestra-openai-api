package deploy

import (
	"math"
	"path"
	"slices"
	"strconv"
	"strings"
)

// EngineArgv returns the complete container argv for model m. The SLA cmd
// replaces the image's ENTRYPOINT and CMD together, so the executable must
// be part of it.
//
// Without a command template it is the vLLM server:
//
//	vllm serve <modelPath> --served-model-name <name> --port <port> --api-key <engineKey>
//
// The served name equals the public model name, so the gateway never has to
// rewrite "model" in responses. With a template, the placeholders
// {model_path}, {name}, {port} and {api_key} are substituted in every
// element. engine_args are appended verbatim in both cases.
func EngineArgv(m Model, modelPath, engineKey string) []string {
	port := strconv.Itoa(m.ContainerPort)
	var argv []string
	if len(m.Command) == 0 {
		argv = []string{"vllm", "serve", modelPath,
			"--served-model-name", m.Name,
			"--port", port,
			"--api-key", engineKey}
	} else {
		r := strings.NewReplacer("{model_path}", modelPath, "{name}", m.Name, "{port}", port, "{api_key}", engineKey)
		argv = make([]string, 0, len(m.Command)+len(m.EngineArgs))
		for _, a := range m.Command {
			argv = append(argv, r.Replace(a))
		}
	}
	return append(argv, m.EngineArgs...)
}

// gpuMemoryFlag is vLLM's cap on the share of device memory it claims for
// weights and KV cache. Its default assumes a GPU of its own: 0.92 in vLLM
// 0.31, and in 0.34 1.0 with the extensible KV cache (on by default on CUDA)
// or 0.92 without. An explicit value wins in both versions.
const gpuMemoryFlag = "--gpu-memory-utilization"

// CapUnifiedMemory appends --gpu-memory-utilization to a vLLM argv when the
// model runs on a GPU that shares memory with the host (a GB10 or another
// unified-memory system reports no VRAM). There the device memory vLLM sees
// is the node's RAM, so its default would claim nearly all of it:
// the OS can stall, a second engine cannot start, and Oakestra's accounting,
// which reserves only the model's memory_mb, no longer matches. The share is
// memory_mb over the node's total memory, rounded up to whole percent and
// kept within [0.01, 0.9], so even a model that asks for the whole node
// leaves the OS a tenth of its RAM.
//
// argv is returned unchanged when the model asks for no GPU, the node has
// dedicated VRAM, the command is not `vllm serve`, or the user already set
// the flag in the command or engine_args.
func CapUnifiedMemory(argv []string, m Model, n Node) []string {
	if m.VGPUs <= 0 || m.MemoryMB <= 0 || !n.UnifiedMemory() || n.MemoryTotalMB <= 0 ||
		!isVLLMServe(argv) || hasFlag(argv, gpuMemoryFlag) {
		return argv
	}
	share := math.Ceil(float64(m.MemoryMB)/float64(n.MemoryTotalMB)*100) / 100
	share = min(max(share, 0.01), 0.9)
	return append(slices.Clone(argv), gpuMemoryFlag+"="+strconv.FormatFloat(share, 'f', 2, 64))
}

// maxModelLenFlag is vLLM's context length. Its default is the model's full
// context, whose KV cache alone can exceed the memory the SLA reserves: a
// 27B model with 262144 tokens needs 16 GiB of KV cache for one request, and
// vLLM refuses to start after minutes of loading weights.
const maxModelLenFlag = "--max-model-len"

// FitContextLength appends --max-model-len=auto to a vLLM argv that sets no
// context length, so vLLM uses the model's full context when it fits in the
// memory left after the weights and the largest that fits otherwise. vLLM
// 0.31 and the default image (0.34) accept "auto"; an older engine image
// that rejects it needs the flag set explicitly, which also turns this off.
func FitContextLength(argv []string) []string {
	if !isVLLMServe(argv) || hasFlag(argv, maxModelLenFlag) {
		return argv
	}
	return append(slices.Clone(argv), maxModelLenFlag+"=auto")
}

// logprobsModeFlag picks what the logprobs vLLM returns are. The decision
// endpoints (/v1/systemone, /v1/decisions) read label probabilities from
// them and answer 501 unless the engine runs with raw_logprobs or
// processed_logprobs; vLLM has no other switch for them.
const logprobsModeFlag = "--logprobs-mode"

// EnableDecisions appends --logprobs-mode=raw_logprobs to a vLLM argv when
// the model serves decisions and the user set no logprobs mode, so a
// forgotten flag does not turn every decision request into a 501.
func EnableDecisions(argv []string, m Model) []string {
	if !m.Serves(CapabilityDecisions) || !isVLLMServe(argv) || hasFlag(argv, logprobsModeFlag) {
		return argv
	}
	return append(slices.Clone(argv), logprobsModeFlag+"=raw_logprobs")
}

// Features name what an engine accepts beyond its capabilities' routes.
const (
	// FeatureTools means the engine accepts "tools" in a chat request: vLLM
	// rejects them unless started with --enable-auto-tool-choice (and a
	// --tool-call-parser, which it requires alongside).
	FeatureTools = "tools"
	// FeatureReasoning means the engine separates the reasoning from the
	// answer (--reasoning-parser); without it the reasoning stays in the
	// content.
	FeatureReasoning = "reasoning"
)

// Features returns the sorted features the argv of m turns on. None of the
// flags the server adds (CapUnifiedMemory, FitContextLength,
// EnableDecisions) affect them, so the model alone decides, whatever node
// it runs on.
func Features(m Model) []string {
	argv := EngineArgv(m, "", "")
	out := []string{}
	if hasFlag(argv, "--reasoning-parser") {
		out = append(out, FeatureReasoning)
	}
	if hasFlag(argv, "--enable-auto-tool-choice") {
		out = append(out, FeatureTools)
	}
	return out
}

func isVLLMServe(argv []string) bool {
	return len(argv) >= 2 && path.Base(argv[0]) == "vllm" && argv[1] == "serve"
}

// hasFlag matches both "--flag value" and "--flag=value".
func hasFlag(argv []string, flag string) bool {
	return slices.ContainsFunc(argv, func(a string) bool {
		return a == flag || strings.HasPrefix(a, flag+"=")
	})
}
