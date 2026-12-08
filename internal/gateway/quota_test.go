package gateway

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// ownedAuth authenticates every key as belonging to alice.
type ownedAuth struct{ admin bool }

func (a ownedAuth) Authenticate(_ context.Context, s string) (Caller, bool) {
	return Caller{KeyID: "key_" + s, Username: "alice", Admin: a.admin}, s == clientKey
}

type fixedQuota struct {
	tokens  int64
	limited bool
	err     error
	// sawAdmin records the admin flag of the last lookup.
	sawAdmin atomic.Bool
}

func (q *fixedQuota) Quota(_ context.Context, _ string, admin bool) (Quota, bool, error) {
	q.sawAdmin.Store(admin)
	return Quota{Tokens: q.tokens, Window: 24 * time.Hour, WindowName: "1d"}, q.limited, q.err
}

type fixedUsed map[string]int64

func (u fixedUsed) UsedTokens(_ context.Context, user string, _ time.Duration) (int64, error) {
	return u[user], nil
}

func quotaGateway(t *testing.T, q *fixedQuota, used fixedUsed, log *usageLog) (*Gateway, *engine) {
	t.Helper()
	e := newEngine(t, nil)
	g := New(Options{Auth: ownedAuth{}, MaxAttempts: 1, Quota: q, Used: used, Usage: log})
	g.SetEndpoints([]Endpoint{endpointFor("d1", "llama", e)})
	return g, e
}

func TestQuotaExceededOnV1(t *testing.T) {
	log := &usageLog{}
	g, e := quotaGateway(t, &fixedQuota{tokens: 100, limited: true}, fixedUsed{"alice": 100}, log)
	rec := do(t, g, "POST", "/v1/chat/completions", chatBody)
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("status %d: %s", rec.Code, rec.Body)
	}
	body := errBody(t, rec)
	if body["type"] != "insufficient_quota" || body["code"] != "insufficient_quota" || body["param"] != nil {
		t.Fatalf("error = %v", body)
	}
	if msg, _ := body["message"].(string); !strings.Contains(msg, "token quota of 100 per 1d used up") {
		t.Fatalf("message = %q", msg)
	}
	if e.hits.Load() != 0 || len(log.all()) != 0 {
		t.Fatal("a rejected request reached the engine or was recorded")
	}
}

func TestQuotaLeftPassesAndRecordsUser(t *testing.T) {
	log := &usageLog{}
	g, e := quotaGateway(t, &fixedQuota{tokens: 100, limited: true}, fixedUsed{"alice": 99}, log)
	if rec := do(t, g, "POST", "/v1/chat/completions", chatBody); rec.Code != 200 {
		t.Fatalf("status %d: %s", rec.Code, rec.Body)
	}
	if e.hits.Load() != 1 {
		t.Fatal("engine not reached")
	}
	if u := log.only(t); u.Username != "alice" || u.APIKeyID != "key_"+clientKey {
		t.Fatalf("usage = %+v", u)
	}
}

func TestQuotaUnlimitedAndLookupFailure(t *testing.T) {
	for name, q := range map[string]*fixedQuota{
		"unlimited": {limited: false},
		// Quotas are accounting: a broken lookup must not take /v1 down.
		"error": {tokens: 1, limited: true, err: errors.New("db gone")},
	} {
		g, _ := quotaGateway(t, q, fixedUsed{"alice": 1 << 40}, &usageLog{})
		if rec := do(t, g, "POST", "/v1/chat/completions", chatBody); rec.Code != 200 {
			t.Errorf("%s: status %d", name, rec.Code)
		}
	}
}

func TestQuotaOnPlayground(t *testing.T) {
	log := &usageLog{}
	q := &fixedQuota{tokens: 10, limited: true}
	g, _ := quotaGateway(t, q, fixedUsed{"bob": 10}, log)

	serve := func(user string, admin bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/admin/v1/playground/chat/completions", strings.NewReader(chatBody))
		r = r.WithContext(WithUser(r.Context(), user, admin))
		rec := httptest.NewRecorder()
		g.ServePlayground(APIChat)(rec, r)
		return rec
	}
	if rec := serve("bob", false); rec.Code != http.StatusTooManyRequests || errBody(t, rec)["code"] != "insufficient_quota" {
		t.Fatalf("bob: %d %s", rec.Code, rec.Body)
	}
	if rec := serve("carol", true); rec.Code != 200 {
		t.Fatalf("carol: %d %s", rec.Code, rec.Body)
	}
	if !q.sawAdmin.Load() {
		t.Fatal("admin flag not passed to the quota source")
	}
	if u := log.only(t); u.Username != "carol" || u.Source != SourcePlayground || u.APIKeyID != "" {
		t.Fatalf("usage = %+v", u)
	}
}

func TestUsedTokensWindowAndCache(t *testing.T) {
	s := newUsageStore(t)
	now := time.Now()
	writeUsage(t, s,
		Usage{Time: now.Add(-time.Hour), Source: SourceAPIKey, Username: "alice", Model: "m", Status: 200,
			PromptTokens: 3, CompletionTokens: 4},
		Usage{Time: now.Add(-48 * time.Hour), Source: SourceAPIKey, Username: "alice", Model: "m", Status: 200,
			PromptTokens: 100},
		Usage{Time: now, Source: SourcePlayground, Username: "bob", Model: "m", Status: 200, PromptTokens: 1},
	)
	n, err := s.UsedTokens(t.Context(), "alice", 24*time.Hour)
	if err != nil || n != 7 {
		t.Fatalf("alice 1d = %d, %v", n, err)
	}
	if n, _ := s.UsedTokens(t.Context(), "alice", 72*time.Hour); n != 107 {
		t.Fatalf("alice 3d = %d", n)
	}
	by, err := s.UsedTokensByUser(t.Context(), 24*time.Hour)
	if err != nil || len(by) != 2 || by["alice"] != 7 || by["bob"] != 1 {
		t.Fatalf("by user = %v, %v", by, err)
	}

	writeUsage(t, s, Usage{Time: now, Source: SourceAPIKey, Username: "alice", Model: "m", Status: 200, PromptTokens: 50})
	if n, _ := s.UsedTokens(t.Context(), "alice", 24*time.Hour); n != 7 {
		t.Fatalf("cached sum = %d, want 7 until the cache expires", n)
	}
	s.now = func() time.Time { return now.Add(usedTTL + time.Second) }
	if n, _ := s.UsedTokens(t.Context(), "alice", 24*time.Hour); n != 57 {
		t.Fatalf("refreshed sum = %d", n)
	}
}

func TestAggregateByUser(t *testing.T) {
	s := newUsageStore(t)
	from := time.Now().UTC().Truncate(time.Hour)
	writeUsage(t, s,
		Usage{Time: from, Source: SourceAPIKey, Username: "alice", Model: "m", Status: 200, PromptTokens: 5},
		Usage{Time: from, Source: SourcePlayground, Username: "bob", Model: "m", Status: 200, PromptTokens: 1},
		Usage{Time: from, Source: SourceAPIKey, Model: "m", Status: 200, PromptTokens: 2},
	)
	q := UsageQuery{From: from, To: from.Add(time.Hour), Bucket: time.Hour, GroupBy: GroupUser}
	rep, err := s.Aggregate(t.Context(), q)
	if err != nil {
		t.Fatal(err)
	}
	if len(rep.Groups) != 3 || rep.Groups[0].Key != "alice" || rep.Groups[1].Key != "" || rep.Groups[2].Key != "bob" {
		t.Fatalf("groups %+v", rep.Groups)
	}
	empty := ""
	q.Username = &empty
	if rep, _ := s.Aggregate(t.Context(), q); rep.Total.Requests != 1 || rep.Total.PromptTokens != 2 {
		t.Fatalf("no-user filter %+v", rep.Total)
	}
	bob := "bob"
	q.Username = &bob
	if rep, _ := s.Aggregate(t.Context(), q); rep.Total.Requests != 1 || rep.Groups[0].Key != "bob" {
		t.Fatalf("bob filter %+v", rep)
	}
}
