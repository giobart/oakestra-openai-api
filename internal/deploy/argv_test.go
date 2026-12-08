package deploy

import (
	"slices"
	"testing"
)

func TestEngineArgv(t *testing.T) {
	tests := []struct {
		name  string
		model Model
		want  []string
	}{
		{
			name:  "default vllm",
			model: Model{Name: "qwen", ContainerPort: 8000, EngineArgs: []string{}},
			want:  []string{"vllm", "serve", "/model", "--served-model-name", "qwen", "--port", "8000", "--api-key", "KEY"},
		},
		{
			name:  "default vllm with engine args",
			model: Model{Name: "qwen", ContainerPort: 9000, EngineArgs: []string{"--max-model-len", "8192"}},
			want: []string{"vllm", "serve", "/model", "--served-model-name", "qwen", "--port", "9000", "--api-key", "KEY",
				"--max-model-len", "8192"},
		},
		{
			name: "template",
			model: Model{Name: "llama", ContainerPort: 8080, EngineArgs: []string{"--ctx-size", "4096"},
				Command: []string{"llama-server", "-m", "{model_path}/model.gguf", "--alias", "{name}", "--port", "{port}", "--api-key={api_key}"}},
			want: []string{"llama-server", "-m", "/model/model.gguf", "--alias", "llama", "--port", "8080", "--api-key=KEY",
				"--ctx-size", "4096"},
		},
		{
			name:  "template without placeholders",
			model: Model{Name: "x", ContainerPort: 1, Command: []string{"serve", "{unknown}"}},
			want:  []string{"serve", "{unknown}"},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cmd := slices.Clone(tt.model.Command)
			got := EngineArgv(tt.model, "/model", "KEY")
			if !slices.Equal(got, tt.want) {
				t.Errorf("EngineArgv = %q\nwant          %q", got, tt.want)
			}
			if !slices.Equal(tt.model.Command, cmd) {
				t.Errorf("EngineArgv modified the model's command: %q", tt.model.Command)
			}
		})
	}
}

func TestFitContextLength(t *testing.T) {
	vllm := []string{"vllm", "serve", "/model", "--port", "8000"}
	tests := []struct {
		name string
		argv []string
		want []string
	}{
		{"vllm serve gets auto", vllm, append(slices.Clone(vllm), "--max-model-len=auto")},
		{"template running vllm serve", []string{"/usr/local/bin/vllm", "serve", "/model/sub"},
			[]string{"/usr/local/bin/vllm", "serve", "/model/sub", "--max-model-len=auto"}},
		{"user set it with =", append(slices.Clone(vllm), "--max-model-len=32768"),
			append(slices.Clone(vllm), "--max-model-len=32768")},
		{"user set it as two args", append(slices.Clone(vllm), "--max-model-len", "32k"),
			append(slices.Clone(vllm), "--max-model-len", "32k")},
		{"other engine", []string{"llama-server", "-m", "/model/m.gguf"}, []string{"llama-server", "-m", "/model/m.gguf"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			in := slices.Clone(tt.argv)
			got := FitContextLength(tt.argv)
			if !slices.Equal(got, tt.want) {
				t.Errorf("FitContextLength = %q\nwant               %q", got, tt.want)
			}
			if !slices.Equal(tt.argv, in) {
				t.Errorf("FitContextLength modified its input: %q", tt.argv)
			}
		})
	}
}

func TestCapUnifiedMemory(t *testing.T) {
	unified := Node{VGPUs: 1, VRAMMB: 0, MemoryTotalMB: 128000}
	dedicated := Node{VGPUs: 1, VRAMMB: 81920, MemoryTotalMB: 128000}
	gpuModel := Model{MemoryMB: 16000, VGPUs: 1}
	vllm := []string{"vllm", "serve", "/model", "--port", "8000"}
	capped := func(share string) []string { return append(slices.Clone(vllm), "--gpu-memory-utilization="+share) }

	tests := []struct {
		name  string
		argv  []string
		model Model
		node  Node
		want  []string
	}{
		{"unified node gets memory_mb over total", vllm, gpuModel, unified, capped("0.13")},
		{"rounds up to whole percent", vllm, Model{MemoryMB: 12801, VGPUs: 1}, unified, capped("0.11")},
		{"leaves the OS a tenth", vllm, Model{MemoryMB: 500000, VGPUs: 1}, unified, capped("0.90")},
		{"never zero", vllm, Model{MemoryMB: 1, VGPUs: 1}, unified, capped("0.01")},
		{"template running vllm serve", []string{"/usr/local/bin/vllm", "serve", "/model/sub"}, gpuModel, unified,
			[]string{"/usr/local/bin/vllm", "serve", "/model/sub", "--gpu-memory-utilization=0.13"}},
		{"dedicated VRAM keeps vLLM's default", vllm, gpuModel, dedicated, vllm},
		{"CPU-only model", vllm, Model{MemoryMB: 16000}, unified, vllm},
		{"user set it with =", append(slices.Clone(vllm), "--gpu-memory-utilization=0.5"), gpuModel, unified,
			append(slices.Clone(vllm), "--gpu-memory-utilization=0.5")},
		{"user set it as two args", append(slices.Clone(vllm), "--gpu-memory-utilization", "0.5"), gpuModel, unified,
			append(slices.Clone(vllm), "--gpu-memory-utilization", "0.5")},
		{"other engine", []string{"llama-server", "-m", "/model/m.gguf"}, gpuModel, unified,
			[]string{"llama-server", "-m", "/model/m.gguf"}},
		{"unknown node", vllm, gpuModel, Node{}, vllm},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			in := slices.Clone(tt.argv)
			got := CapUnifiedMemory(tt.argv, tt.model, tt.node)
			if !slices.Equal(got, tt.want) {
				t.Errorf("CapUnifiedMemory = %q\nwant               %q", got, tt.want)
			}
			if !slices.Equal(tt.argv, in) {
				t.Errorf("CapUnifiedMemory modified its input: %q", tt.argv)
			}
		})
	}
}

func TestEnableDecisions(t *testing.T) {
	vllm := []string{"vllm", "serve", "/model", "--port", "8000"}
	decisions := Model{Capabilities: []string{"chat", "decisions"}}
	tests := []struct {
		name  string
		argv  []string
		model Model
		want  []string
	}{
		{"decisions get raw logprobs", vllm, decisions, append(slices.Clone(vllm), "--logprobs-mode=raw_logprobs")},
		{"chat only is untouched", vllm, Model{Capabilities: []string{"chat"}}, vllm},
		{"user set it with =", append(slices.Clone(vllm), "--logprobs-mode=processed_logprobs"), decisions,
			append(slices.Clone(vllm), "--logprobs-mode=processed_logprobs")},
		{"user set it as two args", append(slices.Clone(vllm), "--logprobs-mode", "raw_logprobs"), decisions,
			append(slices.Clone(vllm), "--logprobs-mode", "raw_logprobs")},
		{"other engine", []string{"llama-server", "-m", "/model/m.gguf"}, decisions,
			[]string{"llama-server", "-m", "/model/m.gguf"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			in := slices.Clone(tt.argv)
			got := EnableDecisions(tt.argv, tt.model)
			if !slices.Equal(got, tt.want) {
				t.Errorf("EnableDecisions = %q\nwant              %q", got, tt.want)
			}
			if !slices.Equal(tt.argv, in) {
				t.Errorf("EnableDecisions modified its input: %q", tt.argv)
			}
			if again := EnableDecisions(got, tt.model); !slices.Equal(again, got) {
				t.Errorf("applied twice = %q", again)
			}
		})
	}
}
