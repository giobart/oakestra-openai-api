package gateway

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/store"
)

type usageLog struct {
	mu   sync.Mutex
	rows []Usage
}

func (l *usageLog) RecordUsage(u Usage) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.rows = append(l.rows, u)
}

func (l *usageLog) all() []Usage {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]Usage(nil), l.rows...)
}

func (l *usageLog) only(t *testing.T) Usage {
	t.Helper()
	rows := l.all()
	if len(rows) != 1 {
		t.Fatalf("recorded %d rows, want 1: %+v", len(rows), rows)
	}
	return rows[0]
}

func sseEngine(t *testing.T) *engine {
	return newEngine(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}],\"usage\":null}\n\n")
		_, _ = fmt.Fprint(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":3,\"total_tokens\":10}}\n\n")
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	})
}

func TestUsageRecordsPlainResponse(t *testing.T) {
	e := newEngine(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"hi"}}],"usage":{"prompt_tokens":12,"completion_tokens":5,"total_tokens":17}}`))
	})
	log := &usageLog{}
	g := newGateway(t, Options{Usage: log})
	g.SetEndpoints([]Endpoint{endpointFor("d1", "llama", e)})

	if rec := do(t, g, "POST", "/v1/chat/completions", chatBody); rec.Code != 200 {
		t.Fatalf("status %d", rec.Code)
	}
	u := log.only(t)
	if u.Source != SourceAPIKey || u.APIKeyID != "key_"+clientKey || u.Endpoint != "chat.completions" ||
		u.Model != "llama" || u.ServedModel != "llama" || u.DeploymentID != "d1" || u.Node != "node-d1" ||
		u.Cluster != "c1" || u.Status != 200 || u.PromptTokens != 12 || u.CompletionTokens != 5 {
		t.Fatalf("usage = %+v", u)
	}
	if u.TTFT <= 0 || u.Duration < u.TTFT {
		t.Fatalf("ttft %v, duration %v", u.TTFT, u.Duration)
	}
}

func TestUsageInjectedIntoStreamIsHidden(t *testing.T) {
	e := sseEngine(t)
	log := &usageLog{}
	g := newGateway(t, Options{Usage: log})
	g.SetEndpoints([]Endpoint{endpointFor("d1", "llama", e)})

	rec := do(t, g, "POST", "/v1/chat/completions",
		`{"model":"llama","stream":true,"stream_options":{"other":1},"messages":[]}`)
	if rec.Code != 200 {
		t.Fatalf("status %d", rec.Code)
	}
	body, _, _ := e.last()
	so, _ := body["stream_options"].(map[string]any)
	if so["include_usage"] != true || so["other"] != float64(1) {
		t.Fatalf("engine got stream_options %v", body["stream_options"])
	}
	if strings.Contains(rec.Body.String(), "prompt_tokens") || !strings.Contains(rec.Body.String(), `"hi"`) ||
		!strings.Contains(rec.Body.String(), "[DONE]") {
		t.Fatalf("client body:\n%s", rec.Body)
	}
	if u := log.only(t); u.PromptTokens != 7 || u.CompletionTokens != 3 {
		t.Fatalf("usage = %+v", u)
	}
}

func TestUsageChunkKeptWhenClientAsked(t *testing.T) {
	e := sseEngine(t)
	log := &usageLog{}
	g := newGateway(t, Options{Usage: log})
	g.SetEndpoints([]Endpoint{endpointFor("d1", "llama", e)})

	rec := do(t, g, "POST", "/v1/chat/completions",
		`{"model":"llama","stream":true,"stream_options":{"include_usage":true},"messages":[]}`)
	if !strings.Contains(rec.Body.String(), `"prompt_tokens":7`) {
		t.Fatalf("client lost the usage it asked for:\n%s", rec.Body)
	}
	if u := log.only(t); u.PromptTokens != 7 {
		t.Fatalf("usage = %+v", u)
	}
}

func TestUsageNotInjectedForEmbeddings(t *testing.T) {
	e := newEngine(t, nil)
	g := newGateway(t, Options{Usage: &usageLog{}})
	g.SetEndpoints([]Endpoint{endpointFor("d1", "embed", e)})
	do(t, g, "POST", "/v1/embeddings", `{"model":"embed","stream":true,"input":"x"}`)
	if body, _, _ := e.last(); body["stream_options"] != nil {
		t.Fatalf("stream_options added to embeddings: %v", body)
	}
}

func TestUsageRecordsFailuresButNotUnknownModels(t *testing.T) {
	log := &usageLog{}
	g := newGateway(t, Options{Usage: log, KnownModel: func(n string) bool { return n == "known" }})

	do(t, g, "POST", "/v1/chat/completions", `{"model":"typo","messages":[]}`)
	do(t, g, "POST", "/v1/chat/completions", `{"messages":[]}`)
	if rows := log.all(); len(rows) != 0 {
		t.Fatalf("recorded %+v", rows)
	}
	do(t, g, "POST", "/v1/chat/completions", `{"model":"known","messages":[]}`)
	if u := log.only(t); u.Status != http.StatusServiceUnavailable || u.ServedModel != "" || u.Model != "known" {
		t.Fatalf("usage = %+v", u)
	}
}

func TestUsageFromPlayground(t *testing.T) {
	log := &usageLog{}
	g := newGateway(t, Options{Usage: log})
	g.SetEndpoints([]Endpoint{endpointFor("d1", "llama", newEngine(t, nil))})
	r := httptest.NewRequest(http.MethodPost, "/admin/v1/playground/chat/completions", strings.NewReader(chatBody))
	g.ServePlayground(APIChat)(httptest.NewRecorder(), r)
	if u := log.only(t); u.Source != SourcePlayground || u.APIKeyID != "" || u.Status != 200 {
		t.Fatalf("usage = %+v", u)
	}
}

func TestExtractUsage(t *testing.T) {
	for _, tc := range []struct {
		doc          string
		prompt, comp int64
		ok           bool
	}{
		{`{"usage":{"prompt_tokens":3,"completion_tokens":4}}`, 3, 4, true},
		{`{"data":[{"usage":"x"}],"usage":{"total_tokens":9}}`, 9, 0, true},
		{`{"usage":null}`, 0, 0, false},
		{`no json`, 0, 0, false},
		// The tail of a large body: only the end is valid JSON.
		{`.2,0.3]}],"usage":{"prompt_tokens":5,"total_tokens":5}}`, 5, 0, true},
		// vLLM's decision endpoints.
		{`{"answers":[],"usage":{"input_tokens":7,"output_tokens":2}}`, 7, 2, true},
		{`{"usage":{"input_tokens":7}}`, 7, 0, true},
		{`{"usage":{"prompt_tokens":3,"input_tokens":7,"output_tokens":2}}`, 3, 2, true},
	} {
		u, ok := extractUsage([]byte(tc.doc))
		if ok != tc.ok || u.Prompt != tc.prompt || u.Completion != tc.comp {
			t.Errorf("extractUsage(%s) = %+v, %v", tc.doc, u, ok)
		}
	}
}

func newUsageStore(t *testing.T) *UsageStore {
	t.Helper()
	db, err := store.Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return NewUsageStore(db, nil)
}

// writeUsage runs the writer until the records are flushed.
func writeUsage(t *testing.T, s *UsageStore, rows ...Usage) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		s.Run(ctx)
		close(done)
	}()
	for _, u := range rows {
		s.RecordUsage(u)
	}
	cancel()
	<-done
}

func TestAggregate(t *testing.T) {
	s := newUsageStore(t)
	from := time.Now().UTC().Truncate(time.Hour).Add(-2 * time.Hour)
	at := func(h int, m time.Duration) time.Time { return from.Add(time.Duration(h)*time.Hour + m) }
	writeUsage(t, s,
		Usage{Time: at(0, 1), Source: SourceAPIKey, APIKeyID: "k1", Endpoint: APIChat, Model: "auto", ServedModel: "llama",
			Cluster: "c1", Node: "n1", Status: 200, PromptTokens: 10, CompletionTokens: 5, TTFT: 100 * time.Millisecond,
			Duration: 500 * time.Millisecond},
		Usage{Time: at(1, 1), Source: SourceAPIKey, APIKeyID: "k2", Endpoint: APISystemOne, Model: "qwen", ServedModel: "qwen",
			Cluster: "c1", Node: "n2", Status: 200, PromptTokens: 1, CompletionTokens: 1, TTFT: 300 * time.Millisecond,
			Duration: 1500 * time.Millisecond},
		// Failed, so its tokens and time stay out of OutputTPS.
		Usage{Time: at(1, 2), Source: SourcePlayground, Endpoint: APIDecisions, Model: "qwen", Status: 503, CompletionTokens: 4,
			Duration: 10 * time.Second},
		// Outside the window on both ends.
		Usage{Time: from.Add(-time.Minute), Source: SourceAPIKey, Model: "x", Status: 200, PromptTokens: 99},
		Usage{Time: at(3, 0), Source: SourceAPIKey, Model: "x", Status: 200, PromptTokens: 99},
	)

	q := UsageQuery{From: from, To: from.Add(3 * time.Hour), Bucket: time.Hour, GroupBy: GroupModel}
	rep, err := s.Aggregate(t.Context(), q)
	if err != nil {
		t.Fatal(err)
	}
	if len(rep.Buckets) != 3 || !rep.Buckets[1].Equal(from.Add(time.Hour)) {
		t.Fatalf("buckets %v", rep.Buckets)
	}
	if rep.Total.Requests != 3 || rep.Total.PromptTokens != 11 || rep.Total.Errors != 1 || rep.Total.AvgTTFTMs != 200 {
		t.Fatalf("total %+v", rep.Total)
	}
	// 6 tokens over 2 s; the 503 is not counted.
	if rep.Total.OutputTPS != 3 {
		t.Fatalf("total output tps %v, want 3", rep.Total.OutputTPS)
	}
	// Largest first; an unanswered request groups under the model it asked for.
	if len(rep.Groups) != 2 || rep.Groups[0].Key != "llama" || rep.Groups[1].Key != "qwen" || rep.Groups[1].Requests != 2 {
		t.Fatalf("groups %+v", rep.Groups)
	}
	if rep.Groups[0].OutputTPS != 10 || rep.Groups[1].OutputTPS != float64(1)/1.5 {
		t.Fatalf("output tps llama %v, qwen %v", rep.Groups[0].OutputTPS, rep.Groups[1].OutputTPS)
	}
	if got := rep.Series[0].Tokens; got[0] != 15 || got[1] != 0 {
		t.Fatalf("llama tokens %v", got)
	}
	if got := rep.Series[1].Requests; got[1] != 2 {
		t.Fatalf("qwen requests %v", got)
	}

	q.GroupBy = GroupNode
	rep, _ = s.Aggregate(t.Context(), q)
	keys := map[string]bool{}
	for _, g := range rep.Groups {
		keys[g.Key] = true
	}
	if !keys["c1/n1"] || !keys["c1/n2"] || !keys[""] {
		t.Fatalf("node groups %+v", rep.Groups)
	}

	q.GroupBy = GroupType
	rep, _ = s.Aggregate(t.Context(), q)
	byType := map[string]int64{}
	for _, g := range rep.Groups {
		byType[g.Key] = g.Requests
	}
	if len(byType) != 2 || byType[CapabilityChat] != 1 || byType[CapabilityDecisions] != 2 {
		t.Fatalf("type groups %+v", rep.Groups)
	}

	q.GroupBy, q.APIKeyID = GroupSource, "k2"
	rep, _ = s.Aggregate(t.Context(), q)
	if rep.Total.Requests != 1 || len(rep.Groups) != 1 || rep.Groups[0].Key != SourceAPIKey {
		t.Fatalf("filtered %+v", rep)
	}

	if _, err := s.Aggregate(t.Context(), UsageQuery{From: from, To: from.Add(time.Hour), Bucket: time.Hour,
		GroupBy: "1; DROP TABLE usage"}); err == nil {
		t.Fatal("unknown group_by accepted")
	}
}

func TestAggregateFoldsOther(t *testing.T) {
	s := newUsageStore(t)
	from := time.Now().UTC().Truncate(time.Hour)
	var rows []Usage
	for i := range usageTopGroups + 2 {
		rows = append(rows, Usage{Time: from, Source: SourceAPIKey, Model: fmt.Sprintf("m%02d", i),
			Status: 200, PromptTokens: int64(100 - i)})
	}
	writeUsage(t, s, rows...)
	rep, err := s.Aggregate(t.Context(), UsageQuery{From: from, To: from.Add(time.Hour), Bucket: time.Hour, GroupBy: GroupModel})
	if err != nil {
		t.Fatal(err)
	}
	last := rep.Groups[len(rep.Groups)-1]
	if len(rep.Groups) != usageTopGroups+1 || !last.Other || last.Requests != 2 || !rep.Series[len(rep.Series)-1].Other {
		t.Fatalf("groups %+v", rep.Groups)
	}
}

func TestUsagePrune(t *testing.T) {
	s := newUsageStore(t)
	writeUsage(t, s,
		Usage{Time: time.Now().Add(-UsageRetention - time.Hour), Source: SourceAPIKey, Model: "old", Status: 200},
		Usage{Time: time.Now(), Source: SourceAPIKey, Model: "new", Status: 200},
	)
	s.prune(t.Context())
	var n int
	if err := s.db.QueryRowContext(t.Context(), `SELECT COUNT(*) FROM usage`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("rows %d, %v", n, err)
	}
}
