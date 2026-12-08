package modelpack

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/robertjndw/oakestra-openai-api/internal/httpx"
)

func TestParseReference(t *testing.T) {
	tests := []struct {
		in   string
		want Reference
	}{
		{"ghcr.io/org/models/qwen:v1", Reference{"ghcr.io", "org/models/qwen", "v1"}},
		{"ghcr.io/org/qwen", Reference{"ghcr.io", "org/qwen", "latest"}},
		{"localhost:5000/qwen:v1", Reference{"localhost:5000", "qwen", "v1"}},
		{"registry:5000/team/qwen", Reference{"registry:5000", "team/qwen", "latest"}},
		{"ghcr.io/org/qwen@sha256:abc", Reference{"ghcr.io", "org/qwen", "sha256:abc"}},
		{"org/qwen:v1", Reference{"registry-1.docker.io", "org/qwen", "v1"}},
		{"qwen", Reference{"registry-1.docker.io", "library/qwen", "latest"}},
		{"docker.io/qwen:v2", Reference{"registry-1.docker.io", "library/qwen", "v2"}},
	}
	for _, tt := range tests {
		got, err := ParseReference(tt.in)
		if err != nil || got != tt.want {
			t.Errorf("ParseReference(%q) = %+v, %v; want %+v", tt.in, got, err, tt.want)
		}
	}
	for _, bad := range []string{"", "https://ghcr.io/org/qwen:v1", "ghcr.io/org qwen", "ghcr.io/org/qwen:"} {
		if _, err := ParseReference(bad); err == nil {
			t.Errorf("ParseReference(%q) accepted", bad)
		}
	}
}

func TestParseChallenge(t *testing.T) {
	got := parseChallenge(`realm="https://ghcr.io/token",service="ghcr.io",scope="repository:org/a:pull,push"`)
	want := map[string]string{"realm": "https://ghcr.io/token", "service": "ghcr.io", "scope": "repository:org/a:pull,push"}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %q, want %q", k, got[k], v)
		}
	}
}

func TestKVBytesPerToken(t *testing.T) {
	tests := []struct {
		name string
		cfg  hfConfig
		want int64
	}{
		// Qwen3-4B: 36 layers, 8 KV heads of 128.
		{"grouped query attention", hfConfig{NumHiddenLayers: 36, NumAttentionHeads: 32, NumKeyValueHeads: 8, HeadDim: 128}, 36 * 2 * 8 * 128 * 2},
		{"head dim from hidden size", hfConfig{NumHiddenLayers: 2, NumAttentionHeads: 4, HiddenSize: 512}, 2 * 2 * 4 * 128 * 2},
		// Qwen3.5-27B: vLLM reported 16.32 GiB for 262144 tokens, 66847 per token.
		{"hybrid with layer types", hfConfig{NumHiddenLayers: 4, NumKeyValueHeads: 4, HeadDim: 256,
			LayerTypes: []string{"linear_attention", "linear_attention", "linear_attention", "full_attention"}}, 1 * 2 * 4 * 256 * 2},
		{"hybrid with interval", hfConfig{NumHiddenLayers: 64, NumKeyValueHeads: 4, HeadDim: 256, FullAttentionInterval: 4}, 16 * 2 * 4 * 256 * 2},
		{"multi-latent attention", hfConfig{NumHiddenLayers: 61, NumAttentionHeads: 128, KVLoraRank: 512, QKRopeHeadDim: 64}, 61 * 576 * 2},
		// Gemma 4 E4B: 512 wide heads on the full attention layers.
		{"wider global heads", hfConfig{NumHiddenLayers: 3, NumKeyValueHeads: 2, HeadDim: 256, GlobalHeadDim: 512,
			LayerTypes: []string{"sliding_attention", "sliding_attention", "full_attention"}}, (2*2*256 + 1*2*512) * 2 * 2},
		// Inkling 2 Mini: layers 6 to 17 of 24 run three times, 48 caches.
		{"looped layers", hfConfig{NumHiddenLayers: 24, NumKeyValueHeads: 8, HeadDim: 128,
			LoopConfig: &loopConfig{CoreStart: 6, CoreEnd: 18, NumPasses: 3}}, 48 * 2 * 8 * 128 * 2},
		{"unknown shape", hfConfig{NumHiddenLayers: 10}, 0},
	}
	for _, tt := range tests {
		if got := tt.cfg.kvBytesPerToken(); got != tt.want {
			t.Errorf("%s: %d, want %d", tt.name, got, tt.want)
		}
	}
}

// fakeRegistry serves one ModelPack artifact behind an anonymous token
// challenge, the way ghcr.io does.
type fakeRegistry struct {
	*httptest.Server
	blobs    map[string][]byte
	manifest []byte
	tokens   int
}

func digest(b []byte) string {
	sum := sha256.Sum256(b)
	return "sha256:" + hex.EncodeToString(sum[:])
}

func newFakeRegistry(t *testing.T, configMediaType string) *fakeRegistry {
	t.Helper()
	r := &fakeRegistry{blobs: map[string][]byte{}}
	add := func(mediaType, path string, content []byte, size int64) map[string]any {
		d := digest(content)
		r.blobs[d] = content
		if size == 0 {
			size = int64(len(content))
		}
		return map[string]any{"mediaType": mediaType, "digest": d, "size": size,
			"annotations": map[string]string{filepathAnnotation: path}}
	}
	modelCfg, _ := json.Marshal(map[string]any{
		"descriptor": map[string]any{"name": "qwen-test", "family": "qwen3"},
		"config":     map[string]any{"paramSize": "27b", "precision": "fp8"},
	})
	hf, _ := json.Marshal(map[string]any{
		"model_type": "qwen3_5",
		"text_config": map[string]any{
			"max_position_embeddings": 262144, "num_hidden_layers": 64, "num_attention_heads": 24,
			"num_key_value_heads": 4, "head_dim": 256, "full_attention_interval": 4,
		},
	})
	// A second config.json deeper in the artifact must not win.
	nested, _ := json.Marshal(map[string]any{"model_type": "draft", "num_hidden_layers": 1})
	layers := []map[string]any{
		add(weightConfigPrefix+"v1.raw", "draft/config.json", nested, 0),
		add(weightConfigPrefix+"v1.raw", "config.json", hf, 0),
		add(weightConfigPrefix+"v1.raw", "chat_template.jinja",
			[]byte("{% if enable_thinking %}<think>{% endif %}<tool_call><function={{ name }}>"), 0),
		add("application/vnd.cncf.model.weight.v1.raw", "model-1.safetensors", []byte("w1"), 20<<30),
		add("application/vnd.cncf.model.weight.v1.raw", "model-2.safetensors", []byte("w2"), 10<<30),
		add("application/vnd.cncf.model.doc.v1.raw", "README.md", []byte("readme"), 0),
	}
	cfgDigest := digest(modelCfg)
	r.blobs[cfgDigest] = modelCfg
	r.manifest, _ = json.Marshal(map[string]any{
		"schemaVersion": 2,
		"config":        map[string]any{"mediaType": configMediaType, "digest": cfgDigest, "size": len(modelCfg)},
		"layers":        layers,
	})

	r.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path == "/token" {
			if req.URL.Query().Get("scope") != "repository:org/qwen:pull" {
				http.Error(w, "bad scope", http.StatusBadRequest)
				return
			}
			r.tokens++
			_, _ = w.Write([]byte(`{"token":"tok"}`))
			return
		}
		if req.Header.Get("Authorization") != "Bearer tok" {
			w.Header().Set("WWW-Authenticate",
				`Bearer realm="`+r.URL+`/token",service="fake",scope="repository:org/qwen:pull"`)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch {
		case req.URL.Path == "/v2/org/qwen/manifests/v1":
			_, _ = w.Write(r.manifest)
		case strings.HasPrefix(req.URL.Path, "/v2/org/qwen/blobs/"):
			b, ok := r.blobs[strings.TrimPrefix(req.URL.Path, "/v2/org/qwen/blobs/")]
			if !ok {
				http.NotFound(w, req)
				return
			}
			_, _ = w.Write(b)
		default:
			http.NotFound(w, req)
		}
	}))
	t.Cleanup(r.Close)
	return r
}

func (r *fakeRegistry) ref(name string) string {
	return strings.TrimPrefix(r.URL, "http://") + "/org/" + name
}

func TestInspect(t *testing.T) {
	reg := newFakeRegistry(t, mediaTypeModelConfig)
	info, err := NewClient(nil).Inspect(t.Context(), reg.ref("qwen:v1"))
	if err != nil {
		t.Fatal(err)
	}
	want := Info{
		Repository: "qwen", Name: "qwen-test", Family: "qwen3", ParamSize: "27b", Precision: "fp8",
		ModelType: "qwen3_5", WeightsBytes: 30 << 30, MaxContext: 262144,
		KVBytesPerToken: 16 * 2 * 4 * 256 * 2, Reasoning: true, ToolCalls: "xml",
	}
	if info != want {
		t.Errorf("Inspect =\n%+v\nwant\n%+v", info, want)
	}
	if reg.tokens != 1 {
		t.Errorf("fetched %d tokens, want one reused for every request", reg.tokens)
	}
}

func TestInspectErrors(t *testing.T) {
	image := newFakeRegistry(t, "application/vnd.oci.image.config.v1+json")
	model := newFakeRegistry(t, mediaTypeModelConfig)
	tests := []struct {
		name, ref, message string
	}{
		{"container image", image.ref("qwen:v1"), "is not a ModelPack model"},
		{"missing tag", model.ref("qwen:v2"), "does not exist"},
		{"not a reference", "https://example.com/x", "is not an OCI reference"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := NewClient(nil).Inspect(t.Context(), tt.ref)
			var he *httpx.Error
			if !errors.As(err, &he) || he.Status != http.StatusUnprocessableEntity {
				t.Fatalf("err = %v, want a 422", err)
			}
			if !strings.Contains(he.Message, tt.message) {
				t.Errorf("message %q does not contain %q", he.Message, tt.message)
			}
		})
	}
}

func TestErrorReasons(t *testing.T) {
	image := newFakeRegistry(t, "application/vnd.oci.image.config.v1+json")
	model := newFakeRegistry(t, mediaTypeModelConfig)
	denied := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusForbidden)
	}))
	t.Cleanup(denied.Close)
	broken := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	gone := httptest.NewServer(http.NotFoundHandler())
	goneRef := strings.TrimPrefix(gone.URL, "http://") + "/org/qwen:v1"
	gone.Close()
	t.Cleanup(broken.Close)

	tests := []struct {
		name, ref, reason string
		sentinel          error
		status            int
	}{
		{"invalid", "https://example.com/x", ReasonInvalidReference, ErrInvalidReference, http.StatusUnprocessableEntity},
		{"not found", model.ref("qwen:v2"), ReasonNotFound, ErrNotFound, http.StatusUnprocessableEntity},
		{"private", strings.TrimPrefix(denied.URL, "http://") + "/org/qwen:v1", ReasonPrivate, ErrDenied, http.StatusUnprocessableEntity},
		{"not modelpack", image.ref("qwen:v1"), ReasonNotModelPack, ErrNotModelPack, http.StatusUnprocessableEntity},
		{"unexpected status", strings.TrimPrefix(broken.URL, "http://") + "/org/qwen:v1", ReasonUnreachable, ErrUnreachable, http.StatusServiceUnavailable},
		{"connection refused", goneRef, ReasonUnreachable, ErrUnreachable, http.StatusServiceUnavailable},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c := NewClient(nil)
			for name, call := range map[string]func() error{
				"Check":   func() error { return c.Check(t.Context(), tt.ref) },
				"Inspect": func() error { _, err := c.Inspect(t.Context(), tt.ref); return err },
			} {
				err := call()
				var he *httpx.Error
				if !errors.As(err, &he) || he.Status != tt.status {
					t.Fatalf("%s: err = %v, want status %d", name, err, tt.status)
				}
				if !errors.Is(err, tt.sentinel) {
					t.Errorf("%s: %v does not wrap %v", name, err, tt.sentinel)
				}
				d, _ := he.Details.(map[string]string)
				if d["reason"] != tt.reason {
					t.Errorf("%s: details = %v, want reason %q", name, he.Details, tt.reason)
				}
			}
		})
	}
}

func TestCheckSkipsBlobs(t *testing.T) {
	reg := newFakeRegistry(t, mediaTypeModelConfig)
	if err := NewClient(nil).Check(t.Context(), reg.ref("qwen:v1")); err != nil {
		t.Fatal(err)
	}
}
