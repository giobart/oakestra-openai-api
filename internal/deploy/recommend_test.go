package deploy

import (
	"slices"
	"testing"

	"github.com/robertjndw/oakestra-openai-api/internal/modelpack"
)

func TestRecommend(t *testing.T) {
	tests := []struct {
		name    string
		info    modelpack.Info
		wantGB  int
		wantCtx int
	}{
		// Weights 28.75 GiB + KV 2 GiB + overhead 6 + 2.9 GiB.
		{"27B FP8 hybrid", modelpack.Info{WeightsBytes: 30866866928, MaxContext: 262144, KVBytesPerToken: 65536}, 40, 32768},
		// Weights 7.5 GiB + KV 4.5 GiB + overhead 6.75 GiB.
		{"4B BF16", modelpack.Info{WeightsBytes: 8044982000, MaxContext: 262144, KVBytesPerToken: 147456}, 19, 32768},
		{"short context model", modelpack.Info{WeightsBytes: 1 << 30, MaxContext: 4096, KVBytesPerToken: 1 << 20}, 12, 4096},
		{"no config.json", modelpack.Info{WeightsBytes: 10 << 30}, 17, 32768},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := Recommend(tt.info)
			if got.MemoryMB != tt.wantGB*1024 || got.VGPUs != 1 || got.ContextLength != tt.wantCtx {
				t.Errorf("Recommend = %d MB, %d GPUs, context %d; want %d GB, 1 GPU, context %d",
					got.MemoryMB, got.VGPUs, got.ContextLength, tt.wantGB, tt.wantCtx)
			}
		})
	}
}

func TestParserArgs(t *testing.T) {
	tests := []struct {
		name string
		info modelpack.Info
		want []string
	}{
		{"qwen3.5 thinking with XML tools", modelpack.Info{ModelType: "qwen3_5", Reasoning: true, ToolCalls: "xml"},
			[]string{"--reasoning-parser=qwen3", "--enable-auto-tool-choice", "--tool-call-parser=qwen3_coder"}},
		{"qwen3 instruct with JSON tools", modelpack.Info{ModelType: "qwen3", ToolCalls: "json"},
			[]string{"--enable-auto-tool-choice", "--tool-call-parser=hermes"}},
		{"deepseek reasoning", modelpack.Info{ModelType: "deepseek_v3", Reasoning: true},
			[]string{"--reasoning-parser=deepseek_r1"}},
		// No known parser: the playground splits <think> itself.
		{"unknown family", modelpack.Info{ModelType: "mystery", Reasoning: true, ToolCalls: "xml"}, []string{}},
	}
	for _, tt := range tests {
		if got := parserArgs(tt.info); !slices.Equal(got, tt.want) {
			t.Errorf("%s: %q, want %q", tt.name, got, tt.want)
		}
	}
}
