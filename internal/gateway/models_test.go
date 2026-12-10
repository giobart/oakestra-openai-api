package gateway

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func listModels(t *testing.T, g *Gateway) (byID map[string]modelObject, body string) {
	t.Helper()
	rec := do(t, g, "GET", "/v1/models", "")
	var list struct {
		Data []modelObject
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil || rec.Code != 200 {
		t.Fatal(err, rec.Body)
	}
	out := map[string]modelObject{}
	for _, m := range list.Data {
		out[m.ID] = m
	}
	return out, rec.Body.String()
}

func TestModelsMetadata(t *testing.T) {
	a := newEngine(t, nil)
	g := newGateway(t, Options{})
	const createdMS = 1_700_000_000_123
	g.SetEndpoints([]Endpoint{
		// Two replicas that settled on different windows and do not share
		// every feature.
		{DeploymentID: "d1", ModelName: "qwen", Auto: true, BaseURL: a.URL, MaxModelLen: 32768,
			ModelCreatedAt: createdMS, Features: []string{"reasoning", "tools"}},
		{DeploymentID: "d2", ModelName: "qwen", Auto: true, BaseURL: a.URL, MaxModelLen: 8192,
			ModelCreatedAt: createdMS, Features: []string{"tools"}},
		// No window reported, as for llama.cpp.
		{DeploymentID: "d3", ModelName: "gguf", Auto: true, BaseURL: a.URL},
		{DeploymentID: "d4", ModelName: "judge", Auto: true, BaseURL: a.URL, MaxModelLen: 1024,
			Capabilities: []string{CapabilityDecisions}},
		{DeploymentID: "d5", ModelName: "manual", BaseURL: a.URL, MaxModelLen: 2048},
	})
	models, body := listModels(t, g)

	qwen := models["qwen"]
	if qwen.MaxModelLen != 8192 || qwen.Created != createdMS/1000 || !slices.Equal(qwen.Features, []string{"tools"}) {
		t.Errorf("qwen = %+v", qwen)
	}
	gguf := models["gguf"]
	if gguf.MaxModelLen != 0 || gguf.Features == nil || len(gguf.Features) != 0 || gguf.Created != g.started.Unix() {
		t.Errorf("gguf = %+v", gguf)
	}
	if strings.Count(body, `"max_model_len"`) != 4 {
		t.Errorf("max_model_len not omitted where unknown: %s", body)
	}
	if strings.Contains(body, `"features":null`) {
		t.Errorf("features must be a list: %s", body)
	}
	// "auto" picks among chat endpoints that are eligible: the decision
	// model and the manual one do not narrow its window.
	auto := models[AutoModel]
	if auto.MaxModelLen != 8192 || len(auto.Features) != 0 || auto.Created != g.started.Unix() {
		t.Errorf("auto = %+v", auto)
	}
	for _, leak := range []string{"d1", "d2", a.URL} {
		if strings.Contains(body, leak) {
			t.Errorf("/v1/models leaks %q: %s", leak, body)
		}
	}

	rec := do(t, g, "GET", "/v1/models/qwen", "")
	var one modelObject
	if err := json.Unmarshal(rec.Body.Bytes(), &one); err != nil || one.MaxModelLen != 8192 {
		t.Errorf("single model %s", rec.Body)
	}

	g.SetEndpoints([]Endpoint{{DeploymentID: "d3", ModelName: "gguf", Auto: true, BaseURL: a.URL}})
	if _, body := listModels(t, g); strings.Contains(body, "max_model_len") {
		t.Errorf("auto reports a window no endpoint has: %s", body)
	}
}
