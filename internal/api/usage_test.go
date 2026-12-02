package api

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/gateway"
)

func TestUsage(t *testing.T) {
	e := newEnv(t, nil)
	created := e.want(e.do(http.MethodPost, "/keys", `{"name":"ci"}`), http.StatusCreated)
	keyID, _ := obj(created["key"])["id"].(string)
	// A revoked key keeps its name on the Usage page.
	e.want(e.do(http.MethodDelete, "/keys/"+keyID, ""), http.StatusNoContent)

	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		e.usage.Run(ctx)
		close(done)
	}()
	now := time.Now()
	e.usage.RecordUsage(gateway.Usage{Time: now, Source: gateway.SourceAPIKey, APIKeyID: keyID, Model: "llama",
		ServedModel: "llama", Status: 200, PromptTokens: 4, CompletionTokens: 2})
	e.usage.RecordUsage(gateway.Usage{Time: now, Source: gateway.SourcePlayground, Model: "llama",
		ServedModel: "llama", Status: 500})
	cancel()
	<-done

	rep := e.want(e.do(http.MethodGet, "/usage?range=7d&group_by=api_key", ""), http.StatusOK)
	if rep["range"] != "7d" || rep["group_by"] != "api_key" || rep["bucket_sec"] != float64(6*3600) {
		t.Fatalf("report = %v", rep)
	}
	if n := len(arr(rep["buckets"])); n != 28 {
		t.Fatalf("%d buckets", n)
	}
	total := obj(rep["total"])
	if total["requests"] != float64(2) || total["errors"] != float64(1) || total["prompt_tokens"] != float64(4) {
		t.Fatalf("total = %v", total)
	}
	labels := map[string]string{}
	for _, g := range arr(rep["groups"]) {
		k, _ := obj(g)["key"].(string)
		l, _ := obj(g)["label"].(string)
		labels[k] = l
	}
	if labels[keyID] != "ci" || labels[""] != "Playground" {
		t.Fatalf("labels = %v", labels)
	}
	series := arr(rep["series"])
	if len(series) != 2 || len(arr(obj(series[0])["tokens"])) != 28 || len(arr(obj(series[0])["requests"])) != 28 {
		t.Fatalf("series = %v", series)
	}

	rep = e.want(e.do(http.MethodGet, "/usage?api_key_id="+keyID, ""), http.StatusOK)
	if rep["range"] != "24h" || rep["group_by"] != "source" || obj(rep["total"])["requests"] != float64(1) {
		t.Fatalf("filtered = %v", rep)
	}

	e.want(e.do(http.MethodGet, "/usage?range=1y", ""), http.StatusBadRequest)
	e.want(e.do(http.MethodGet, "/usage?group_by=alias", ""), http.StatusBadRequest)
}
