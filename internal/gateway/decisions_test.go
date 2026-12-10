package gateway

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

const systemoneBody = `{"model":"judge","state":{"ticket":"refund please"},"instructions":"triage",` +
	`"questions":{` +
	`"team":{"type":"choice","instructions":"which team?","criteria":{"billing":"payments and refunds","tech":null}},` +
	`"urgent":{"type":"noul","instructions":"urgent?","criteria":{"true":"money is moving"}},` +
	`"tone":{"type":"score","instructions":"tone?","criteria":["calm","annoyed","furious"]}}}`

func decisionEndpoint(id, model string, e *engine, caps ...string) Endpoint {
	ep := endpointFor(id, model, e)
	ep.Capabilities = caps
	return ep
}

func decisionEngine(t *testing.T) *engine {
	return newEngine(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"object":"structured_decision","answers":[],"usage":{"input_tokens":12,"output_tokens":2}}`))
	})
}

func TestDecisionRoutesForwardAndCountUsage(t *testing.T) {
	a := decisionEngine(t)
	log := &usageLog{}
	g := newGateway(t, Options{Usage: log})
	g.SetEndpoints([]Endpoint{decisionEndpoint("d1", "judge", a, CapabilityDecisions)})

	for _, path := range []string{"/v1/systemone", "/v1/decisions"} {
		rec := do(t, g, "POST", path, systemoneBody)
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), "structured_decision") {
			t.Fatalf("%s: %d %s", path, rec.Code, rec.Body)
		}
		if _, _, uri := a.last(); uri != path {
			t.Fatalf("forwarded to %s, want %s", uri, path)
		}
	}
	all := log.all()
	if len(all) != 2 || all[0].Endpoint != APISystemOne || all[1].Endpoint != APIDecisions {
		t.Fatalf("usage = %+v", all)
	}
	if u := all[0]; u.PromptTokens != 12 || u.CompletionTokens != 2 {
		t.Fatalf("tokens = %d/%d", u.PromptTokens, u.CompletionTokens)
	}
}

func TestCapabilityRouting(t *testing.T) {
	chat, judge := newEngine(t, nil), decisionEngine(t)
	log := &usageLog{}
	g := newGateway(t, Options{Usage: log})
	g.SetEndpoints([]Endpoint{
		endpointFor("d1", "llama", chat), // no capabilities: chat only
		decisionEndpoint("d2", "judge", judge, CapabilityDecisions),
	})

	// auto picks a model that serves the route, in both directions.
	for range 3 {
		if rec := do(t, g, "POST", "/v1/systemone", strings.Replace(systemoneBody, `"judge"`, `"auto"`, 1)); rec.Code != 200 {
			t.Fatalf("auto systemone: %d %s", rec.Code, rec.Body)
		}
		if rec := do(t, g, "POST", "/v1/chat/completions", `{"model":"auto","messages":[]}`); rec.Code != 200 {
			t.Fatalf("auto chat: %d %s", rec.Code, rec.Body)
		}
	}
	if chat.hits.Load() != 3 || judge.hits.Load() != 3 {
		t.Fatalf("hits chat=%d judge=%d", chat.hits.Load(), judge.hits.Load())
	}

	rec := do(t, g, "POST", "/v1/systemone", strings.Replace(systemoneBody, `"judge"`, `"llama"`, 1))
	e := errBody(t, rec)
	msg, _ := e["message"].(string)
	if rec.Code != http.StatusBadRequest || e["type"] != "invalid_request_error" || e["code"] != "model_not_supported" ||
		e["param"] != "model" || !strings.Contains(msg, "/v1/systemone") {
		t.Fatalf("chat model on systemone: %d %s", rec.Code, rec.Body)
	}
	rec = do(t, g, "POST", "/v1/embeddings", `{"model":"judge","input":"x"}`)
	if e := errBody(t, rec); rec.Code != http.StatusBadRequest || e["code"] != "model_not_supported" {
		t.Fatalf("decision model on embeddings: %d %s", rec.Code, rec.Body)
	}
	if chat.hits.Load() != 3 || judge.hits.Load() != 3 {
		t.Fatal("an unsupported request reached an engine")
	}
	// A known model on the wrong route is the caller's mistake, recorded
	// like any request that named a known model, but it spends no tokens.
	var rejected []Usage
	for _, u := range log.all() {
		if u.Status == http.StatusBadRequest {
			rejected = append(rejected, u)
		}
	}
	if len(rejected) != 2 || rejected[0].Endpoint != APISystemOne || rejected[0].Model != "llama" ||
		rejected[0].PromptTokens != 0 || rejected[1].Endpoint != APIEmbeddings {
		t.Fatalf("rejected usage = %+v", rejected)
	}

	g.SetEndpoints([]Endpoint{endpointFor("d1", "llama", chat)})
	rec = do(t, g, "POST", "/v1/decisions", `{"model":"auto","input":"x","questions":[]}`)
	if e := errBody(t, rec); rec.Code != http.StatusServiceUnavailable || e["code"] != "no_deployment_available" {
		t.Fatalf("auto without a decision model: %d %s", rec.Code, rec.Body)
	}
}

func TestModelsListCapabilities(t *testing.T) {
	a := newEngine(t, nil)
	g := newGateway(t, Options{})
	g.SetEndpoints([]Endpoint{
		endpointFor("d1", "llama", a),
		decisionEndpoint("d2", "judge", a, CapabilityDecisions, CapabilityChat),
		{DeploymentID: "d3", ModelName: "solo", Capabilities: []string{CapabilityDecisions}, BaseURL: a.URL},
	})
	var list struct{ Data []modelObject }
	if err := json.Unmarshal(do(t, g, "GET", "/v1/models", "").Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	got := map[string][]string{}
	for _, m := range list.Data {
		got[m.ID] = m.Capabilities
	}
	want := map[string][]string{
		"llama": {"chat"}, "judge": {"chat", "decisions"}, "solo": {"decisions"},
		// solo is not eligible for auto, but judge brings decisions.
		"auto": {"chat", "decisions"},
	}
	for id, caps := range want {
		if !slices.Equal(got[id], caps) {
			t.Errorf("%s capabilities = %q, want %q", id, got[id], caps)
		}
	}

	var one modelObject
	rec := do(t, g, "GET", "/v1/models/solo", "")
	if err := json.Unmarshal(rec.Body.Bytes(), &one); err != nil || !slices.Equal(one.Capabilities, []string{"decisions"}) {
		t.Fatalf("single %d %s", rec.Code, rec.Body)
	}
}

func TestDecisionRequestSizing(t *testing.T) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal([]byte(systemoneBody), &fields); err != nil {
		t.Fatal(err)
	}
	r := buildRequest(APISystemOne, fields, nil)
	// Questions in id order; noul criteria keys are fixed and left out.
	want := "{\"ticket\":\"refund please\"}\ntriage\n" +
		"team\nwhich team?\nbilling\npayments and refunds\ntech\n" +
		"tone\ntone?\ncalm\nannoyed\nfurious\n" +
		"urgent\nurgent?\nmoney is moving"
	if r.API != APISystemOne || r.Prompt != want || r.ApproxTokens != (len(want)+3)/4 {
		t.Fatalf("systemone request %q, %d tokens", r.Prompt, r.ApproxTokens)
	}

	// An array of questions is invalid for the engine but still sized.
	arr := buildRequest(APISystemOne, map[string]json.RawMessage{
		"state":     json.RawMessage(`"s"`),
		"questions": json.RawMessage(`[{"type":"score","instructions":"how?","criteria":["low","high"]},7,"x"]`),
	}, nil)
	if arr.Prompt != "s\n0\nhow?\nlow\nhigh\n1\n2" {
		t.Fatalf("array questions %q", arr.Prompt)
	}
	if bad := buildRequest(APISystemOne, map[string]json.RawMessage{"questions": json.RawMessage(`"nope"`)}, nil); bad.Prompt != "" {
		t.Fatalf("string questions %q", bad.Prompt)
	}

	d := buildRequest(APIDecisions, map[string]json.RawMessage{
		"input":     json.RawMessage(`"the door is open"`),
		"questions": json.RawMessage(`[{"type":"predicate","name":"open","instructions":"is it open?"},{"type":"score"}]`),
	}, nil)
	if d.Prompt != "the door is open\nis it open?" {
		t.Fatalf("decisions request %q", d.Prompt)
	}
}

func TestServePlaygroundSystemOne(t *testing.T) {
	a := decisionEngine(t)
	log := &usageLog{}
	g := newGateway(t, Options{Usage: log})
	g.SetEndpoints([]Endpoint{decisionEndpoint("d1", "judge", a, CapabilityDecisions)})

	r := httptest.NewRequest(http.MethodPost, "/admin/v1/playground/systemone", strings.NewReader(systemoneBody))
	r = r.WithContext(WithUser(r.Context(), "alice", false))
	rec := httptest.NewRecorder()
	g.ServePlayground(APISystemOne)(rec, r)
	if rec.Code != 200 {
		t.Fatalf("status %d: %s", rec.Code, rec.Body)
	}
	if _, _, uri := a.last(); uri != "/v1/systemone" {
		t.Fatalf("uri = %s", uri)
	}
	if u := log.only(t); u.Source != SourcePlayground || u.Username != "alice" || u.Endpoint != APISystemOne || u.PromptTokens != 12 {
		t.Fatalf("usage = %+v", u)
	}

	defer func() {
		if recover() == nil {
			t.Fatal("unknown api did not panic")
		}
	}()
	g.ServePlayground("nope")
}

func TestEmbeddingsCapabilityRouting(t *testing.T) {
	chat, embed, legacy := newEngine(t, nil), newEngine(t, nil), newEngine(t, nil)
	g := newGateway(t, Options{})
	g.SetEndpoints([]Endpoint{
		decisionEndpoint("d1", "llama", chat, CapabilityChat),
		decisionEndpoint("d2", "bge", embed, CapabilityEmbeddings),
		decisionEndpoint("d3", "old", legacy, CapabilityChat),
	})

	for range 4 {
		if rec := do(t, g, "POST", "/v1/embeddings", `{"model":"auto","input":"x"}`); rec.Code != 200 {
			t.Fatalf("auto embeddings: %d %s", rec.Code, rec.Body)
		}
	}
	if embed.hits.Load() != 4 || chat.hits.Load() != 0 || legacy.hits.Load() != 0 {
		t.Fatalf("auto embeddings hits embed=%d chat=%d legacy=%d", embed.hits.Load(), chat.hits.Load(), legacy.hits.Load())
	}
	for _, path := range []string{"/v1/chat/completions", "/v1/completions"} {
		for range 6 {
			if rec := do(t, g, "POST", path, `{"model":"auto","messages":[],"prompt":"x"}`); rec.Code != 200 {
				t.Fatalf("auto %s: %d %s", path, rec.Code, rec.Body)
			}
		}
	}
	if embed.hits.Load() != 4 {
		t.Fatal("auto chat reached an embeddings-only model")
	}

	rec := do(t, g, "POST", "/v1/chat/completions", `{"model":"bge","messages":[]}`)
	if e := errBody(t, rec); rec.Code != http.StatusBadRequest || e["code"] != "model_not_supported" {
		t.Fatalf("embeddings model on chat: %d %s", rec.Code, rec.Body)
	}
	// A model stored before the capability existed keeps working by name.
	before := legacy.hits.Load()
	if rec := do(t, g, "POST", "/v1/embeddings", `{"model":"old","input":"x"}`); rec.Code != 200 {
		t.Fatalf("explicit chat model on embeddings: %d %s", rec.Code, rec.Body)
	}
	if legacy.hits.Load() != before+1 {
		t.Fatalf("legacy hits = %d, want %d", legacy.hits.Load(), before+1)
	}

	var list struct{ Data []modelObject }
	if err := json.Unmarshal(do(t, g, "GET", "/v1/models", "").Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	got := map[string][]string{}
	for _, m := range list.Data {
		got[m.ID] = m.Capabilities
	}
	for id, caps := range map[string][]string{
		"bge": {"embeddings"}, "llama": {"chat"}, "auto": {"chat", "embeddings"},
	} {
		if !slices.Equal(got[id], caps) {
			t.Errorf("%s capabilities = %q, want %q", id, got[id], caps)
		}
	}

	g.SetEndpoints([]Endpoint{decisionEndpoint("d1", "llama", chat, CapabilityChat)})
	rec = do(t, g, "POST", "/v1/embeddings", `{"model":"auto","input":"x"}`)
	if e := errBody(t, rec); rec.Code != http.StatusServiceUnavailable || e["code"] != "no_deployment_available" {
		t.Fatalf("auto embeddings without an embeddings model: %d %s", rec.Code, rec.Body)
	}
}
