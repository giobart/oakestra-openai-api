package deploy

import (
	"slices"
	"sync"
	"testing"
	"time"
)

func TestParseMaxModelLen(t *testing.T) {
	tests := []struct {
		name, body string
		want       int
	}{
		{"vllm", `{"object":"list","data":[{"id":"qwen","max_model_len":32768}]}`, 32768},
		{"missing", `{"object":"list","data":[{"id":"qwen"}]}`, 0},
		{"null", `{"data":[{"id":"qwen","max_model_len":null}]}`, 0},
		{"not a number", `{"data":[{"id":"qwen","max_model_len":"big"}]}`, 0},
		{"negative", `{"data":[{"id":"qwen","max_model_len":-1}]}`, 0},
		{"only entry under another name", `{"data":[{"id":"/model","max_model_len":4096}]}`, 4096},
		{"picks the served name", `{"data":[{"id":"lora","max_model_len":1024},{"id":"qwen","max_model_len":8192}]}`, 8192},
		{"several, none named", `{"data":[{"id":"a","max_model_len":1024},{"id":"b","max_model_len":8192}]}`, 0},
		{"llama.cpp training context", `{"data":[{"id":"qwen","meta":{"n_ctx_train":131072}}]}`, 0},
		{"empty list", `{"data":[]}`, 0},
		{"garbage", `<html>ok</html>`, unknownLen},
		{"truncated", `{"data":[{"id":"qwen","max_model_len":81`, unknownLen},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := parseMaxModelLen([]byte(tt.body), "qwen"); got != tt.want {
				t.Errorf("parseMaxModelLen = %d, want %d", got, tt.want)
			}
		})
	}
}

func TestFeatures(t *testing.T) {
	tests := []struct {
		name string
		mod  Model
		want []string
	}{
		{"plain", Model{}, []string{}},
		{"recommended parsers", Model{EngineArgs: []string{"--reasoning-parser=qwen3", "--enable-auto-tool-choice", "--tool-call-parser=hermes"}},
			[]string{FeatureReasoning, FeatureTools}},
		{"separate value", Model{EngineArgs: []string{"--reasoning-parser", "deepseek_r1"}}, []string{FeatureReasoning}},
		{"in a command template", Model{Command: []string{"vllm", "serve", "{model_path}", "--enable-auto-tool-choice"}},
			[]string{FeatureTools}},
		{"tool parser alone", Model{EngineArgs: []string{"--tool-call-parser=hermes"}}, []string{}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := Features(tt.mod); !slices.Equal(got, tt.want) || got == nil {
				t.Errorf("Features = %#v, want %#v", got, tt.want)
			}
		})
	}
}

// The context length comes from the probe, is written only when it
// changes, reaches the endpoints and is forgotten on Retry.
func TestMaxModelLenFromProbe(t *testing.T) {
	h := newHarness(t, nil)
	var (
		mu    sync.Mutex
		calls [][]Endpoint
	)
	h.m.OnChange(func(eps []Endpoint) {
		mu.Lock()
		defer mu.Unlock()
		calls = append(calls, eps)
	})
	last := func() ([]Endpoint, int) {
		mu.Lock()
		defer mu.Unlock()
		if len(calls) == 0 {
			return nil, 0
		}
		return calls[len(calls)-1], len(calls)
	}

	mod, err := h.m.CreateModel(t.Context(), ModelInput{Name: "qwen", Reference: "registry.example/qwen:1",
		MemoryMB: 1024, EngineArgs: []string{"--enable-auto-tool-choice", "--tool-call-parser=hermes"}})
	if err != nil {
		t.Fatal(err)
	}
	d := h.deploy(mod, "c1", "n1")
	h.tick()
	h.tick()
	h.wantState(d.ID, StateStarting)
	en := h.engines.at("127.0.0.1:18000")
	setModels := func(body string) { en.models.Store(&body) }
	setModels(`{"data":[{"id":"qwen","max_model_len":8192}]}`)
	h.tick()
	if r := h.wantState(d.ID, StateReady); r.MaxModelLen != 8192 {
		t.Fatalf("max_model_len = %d after ready, want 8192", r.MaxModelLen)
	}
	eps, n := last()
	if len(eps) != 1 || eps[0].MaxModelLen != 8192 || eps[0].ModelCreatedAt != mod.CreatedAt ||
		!slices.Equal(eps[0].Features, []string{FeatureTools}) {
		t.Fatalf("endpoints = %+v", eps)
	}

	before := h.row(d.ID).UpdatedAt
	h.advance(time.Second)
	h.tick()
	if got := h.row(d.ID).UpdatedAt; got != before {
		t.Errorf("unchanged probe wrote the row (updated_at %d -> %d)", before, got)
	}
	if _, m := last(); m != n {
		t.Errorf("unchanged probe republished (%d -> %d calls)", n, m)
	}

	setModels(`{"data":[{"id":"qwen","max_model_len":4096}]}`)
	h.tick()
	if eps, m := last(); m != n+1 || eps[0].MaxModelLen != 4096 {
		t.Errorf("after change: %d calls, endpoints %+v", m, eps)
	}

	// An unreadable answer is still healthy and keeps the last value, so a
	// cut-off read cannot widen the advertised window.
	setModels(`not json`)
	h.tick()
	if r := h.wantState(d.ID, StateReady); r.MaxModelLen != 4096 || r.Error != "" {
		t.Errorf("garbage /v1/models: max_model_len %d, error %q", r.MaxModelLen, r.Error)
	}

	// A well-formed answer without the field reports none.
	setModels(`{"data":[{"id":"qwen"}]}`)
	h.tick()
	if r := h.wantState(d.ID, StateReady); r.MaxModelLen != 0 || r.Error != "" {
		t.Errorf("no max_model_len: max_model_len %d, error %q", r.MaxModelLen, r.Error)
	}

	setModels(`{"data":[{"id":"qwen","max_model_len":8192}]}`)
	h.tick()
	if _, err := h.db.ExecContext(t.Context(), `UPDATE deployments SET state = ? WHERE id = ?`, StateFailed, d.ID); err != nil {
		t.Fatal(err)
	}
	got, err := h.m.RetryDeployment(t.Context(), d.ID)
	if err != nil || got.MaxModelLen != 0 {
		t.Errorf("Retry = %+v, %v; want max_model_len reset", got, err)
	}
}
