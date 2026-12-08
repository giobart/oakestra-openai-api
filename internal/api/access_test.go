package api

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/auth"
	"github.com/robertjndw/oakestra-openai-api/internal/gateway"
)

// accessEnv serves the API to an admin (root) and two dashboard users.
func accessEnv(t *testing.T) *env {
	t.Helper()
	e := newEnv(t, &auth.User{Name: "root", Roles: []string{auth.AdminRole}})
	e.addUser(auth.User{Name: "alice", Roles: []string{"Application_Provider"}})
	e.addUser(auth.User{Name: "bob", Roles: []string{}})
	return e
}

func (e *env) record(rows ...gateway.Usage) {
	e.t.Helper()
	ctx, cancel := context.WithCancel(e.t.Context())
	done := make(chan struct{})
	go func() {
		e.usage.Run(ctx)
		close(done)
	}()
	for _, u := range rows {
		e.usage.RecordUsage(u)
	}
	cancel()
	<-done
}

func TestMeReportsAccessAndQuota(t *testing.T) {
	e := accessEnv(t)
	me := e.as("alice").want(e.do(http.MethodGet, "/me", ""), http.StatusOK)
	q := obj(me["quota"])
	if me["can_use"] != false || q["tokens"] != nil || q["window"] != "30d" || q["used"] != float64(0) {
		t.Fatalf("me = %v", me)
	}
	if me := e.as("root").want(e.do(http.MethodGet, "/me", ""), http.StatusOK); me["can_use"] != true || me["admin"] != true {
		t.Fatalf("admin me = %v", me)
	}

	// Recorded first: sums are cached for a few seconds per user and window.
	e.record(gateway.Usage{Time: time.Now(), Source: gateway.SourcePlayground, Username: "alice", Model: "m",
		Status: 200, PromptTokens: 30, CompletionTokens: 12})
	e.as("root").want(e.do(http.MethodPut, "/access",
		`{"policy":"granted","default_quota":{"tokens":100,"window":"7d"}}`), http.StatusOK)
	e.want(e.do(http.MethodPut, "/access/users/alice", `{"granted":true,"quota_override":false,"token_quota":null}`), http.StatusOK)

	me = e.as("alice").want(e.do(http.MethodGet, "/me", ""), http.StatusOK)
	q = obj(me["quota"])
	if me["can_use"] != true || q["tokens"] != float64(100) || q["window"] != "7d" || q["used"] != float64(42) {
		t.Fatalf("granted me = %v", me)
	}
	if me := e.as("bob").want(e.do(http.MethodGet, "/me", ""), http.StatusOK); me["can_use"] != false {
		t.Fatalf("bob me = %v", me)
	}
	// Admins are unlimited unless overridden.
	if me := e.as("root").want(e.do(http.MethodGet, "/me", ""), http.StatusOK); obj(me["quota"])["tokens"] != nil {
		t.Fatalf("admin quota = %v", me)
	}
}

func TestAccessGatesKeysAndPlayground(t *testing.T) {
	e := accessEnv(t)
	chat := `{"model":"m","messages":[]}`
	for _, user := range []string{"alice", "bob"} {
		e.as(user)
		if body := e.want(e.do(http.MethodPost, "/keys", `{"name":"k"}`), http.StatusForbidden); errCode(body) != "forbidden" {
			t.Fatalf("%s POST /keys = %v", user, body)
		}
		e.want(e.do(http.MethodPost, "/playground/chat/completions", chat), http.StatusForbidden)
	}

	e.as("root").want(e.do(http.MethodPut, "/access", `{"policy":"granted"}`), http.StatusOK)
	e.want(e.do(http.MethodPut, "/access/users/alice", `{"granted":true,"quota_override":false,"token_quota":null}`), http.StatusOK)
	e.as("alice").want(e.do(http.MethodPost, "/keys", `{"name":"k"}`), http.StatusCreated)
	e.want(e.do(http.MethodPost, "/playground/chat/completions", chat), http.StatusOK)
	e.as("bob").want(e.do(http.MethodPost, "/keys", `{"name":"k"}`), http.StatusForbidden)

	e.as("root").want(e.do(http.MethodPut, "/access", `{"policy":"everyone"}`), http.StatusOK)
	e.as("bob").want(e.do(http.MethodPost, "/keys", `{"name":"k"}`), http.StatusCreated)
}

func TestKeysAreScopedToTheirOwner(t *testing.T) {
	e := accessEnv(t)
	e.as("root").want(e.do(http.MethodPut, "/access", `{"policy":"everyone"}`), http.StatusOK)
	rootKey := e.want(e.do(http.MethodPost, "/keys", `{"name":"ops"}`), http.StatusCreated)
	aliceKey := e.as("alice").want(e.do(http.MethodPost, "/keys", `{"name":"laptop"}`), http.StatusCreated)
	bobKey := e.as("bob").want(e.do(http.MethodPost, "/keys", `{"name":"ci"}`), http.StatusCreated)
	if obj(aliceKey["key"])["owner"] != "alice" || obj(rootKey["key"])["owner"] != "root" {
		t.Fatalf("owners = %v / %v", aliceKey, rootKey)
	}
	aliceID, _ := obj(aliceKey["key"])["id"].(string)
	bobID, _ := obj(bobKey["key"])["id"].(string)

	keys := arr(e.as("alice").want(e.do(http.MethodGet, "/keys", ""), http.StatusOK)["keys"])
	if len(keys) != 1 || obj(keys[0])["id"] != aliceID {
		t.Fatalf("alice sees %v", keys)
	}
	e.want(e.do(http.MethodDelete, "/keys/"+bobID, ""), http.StatusNotFound)
	if keys := arr(e.as("root").want(e.do(http.MethodGet, "/keys", ""), http.StatusOK)["keys"]); len(keys) != 3 {
		t.Fatalf("admin sees %d keys", len(keys))
	}
	e.want(e.do(http.MethodDelete, "/keys/"+bobID, ""), http.StatusNoContent)
	e.as("alice").want(e.do(http.MethodDelete, "/keys/"+aliceID, ""), http.StatusNoContent)
}

func TestUsageScopedForNonAdmins(t *testing.T) {
	e := accessEnv(t)
	now := time.Now()
	e.record(
		gateway.Usage{Time: now, Source: gateway.SourceAPIKey, APIKeyID: "k_a", Username: "alice", Model: "m",
			Status: 200, PromptTokens: 5},
		gateway.Usage{Time: now, Source: gateway.SourcePlayground, Username: "bob", Model: "m", Status: 200, PromptTokens: 7},
		gateway.Usage{Time: now, Source: gateway.SourceAPIKey, APIKeyID: "k_old", Model: "m", Status: 200, PromptTokens: 1},
	)

	rep := e.as("alice").want(e.do(http.MethodGet, "/usage?group_by=user", ""), http.StatusOK)
	groups := arr(rep["groups"])
	if obj(rep["total"])["requests"] != float64(1) || len(groups) != 1 || obj(groups[0])["key"] != "alice" {
		t.Fatalf("alice usage = %v", rep)
	}
	// Asking for somebody else's key still yields only her own rows.
	rep = e.want(e.do(http.MethodGet, "/usage?api_key_id=k_old", ""), http.StatusOK)
	if obj(rep["total"])["requests"] != float64(0) {
		t.Fatalf("alice saw another key: %v", rep)
	}

	rep = e.as("root").want(e.do(http.MethodGet, "/usage?group_by=user", ""), http.StatusOK)
	labels := map[string]string{}
	for _, g := range arr(rep["groups"]) {
		k, _ := obj(g)["key"].(string)
		labels[k], _ = obj(g)["label"].(string)
	}
	if len(labels) != 3 || labels["alice"] != "alice" || labels["bob"] != "bob" || labels[""] != "(none)" {
		t.Fatalf("admin labels = %v", labels)
	}
}

func TestAccessAdministration(t *testing.T) {
	e := accessEnv(t)
	e.as("root")
	got := e.want(e.do(http.MethodGet, "/access", ""), http.StatusOK)
	dq := obj(got["default_quota"])
	if got["policy"] != "admins" || dq["tokens"] != nil || dq["window"] != "30d" ||
		len(arr(got["policies"])) != 3 || len(arr(got["windows"])) != 3 || got["users"] == nil || len(arr(got["users"])) != 0 {
		t.Fatalf("defaults = %v", got)
	}

	for _, body := range []string{
		`{"policy":"nobody"}`,
		`{"policy":"granted","default_quota":{"tokens":null,"window":"1y"}}`,
		`{"policy":"granted","default_quota":{"tokens":-1,"window":"1d"}}`,
	} {
		e.want(e.do(http.MethodPut, "/access", body), http.StatusUnprocessableEntity)
	}
	got = e.want(e.do(http.MethodPut, "/access", `{"policy":"granted","default_quota":{"tokens":500,"window":"1d"}}`), http.StatusOK)
	if got["policy"] != "granted" || obj(got["default_quota"])["tokens"] != float64(500) {
		t.Fatalf("put = %v", got)
	}
	// Leaving default_quota out keeps it.
	got = e.want(e.do(http.MethodPut, "/access", `{"policy":"everyone"}`), http.StatusOK)
	if obj(got["default_quota"])["window"] != "1d" {
		t.Fatalf("quota lost: %v", got)
	}
	// Leaving policy out keeps it, so the UI can save the default limit alone.
	got = e.want(e.do(http.MethodPut, "/access", `{"default_quota":{"tokens":42,"window":"7d"}}`), http.StatusOK)
	if got["policy"] != "everyone" || obj(got["default_quota"])["tokens"] != float64(42) {
		t.Fatalf("policy lost: %v", got)
	}

	for path, body := range map[string]string{
		"/access/users/" + strings.Repeat("x", 129): `{"granted":true,"quota_override":false,"token_quota":null}`,
		"/access/users/carol":                       `{"granted":true,"quota_override":true,"token_quota":-3}`,
	} {
		e.want(e.do(http.MethodPut, path, body), http.StatusUnprocessableEntity)
	}
	user := e.want(e.do(http.MethodPut, "/access/users/carol", `{"granted":true,"quota_override":true,"token_quota":50}`), http.StatusOK)
	if user["username"] != "carol" || user["granted"] != true || user["quota_override"] != true ||
		user["token_quota"] != float64(50) || user["used_tokens"] != float64(0) || user["keys"] != float64(0) ||
		user["created_at"] == float64(0) {
		t.Fatalf("user = %v", user)
	}

	// bob owns a key but has no row: he is listed with an empty grant.
	e.as("bob").want(e.do(http.MethodPost, "/keys", `{"name":"k"}`), http.StatusCreated)
	e.record(gateway.Usage{Time: time.Now(), Source: gateway.SourcePlayground, Username: "carol", Model: "m",
		Status: 200, PromptTokens: 9})
	users := arr(e.as("root").want(e.do(http.MethodGet, "/access", ""), http.StatusOK)["users"])
	if len(users) != 2 {
		t.Fatalf("users = %v", users)
	}
	bob, carol := obj(users[0]), obj(users[1])
	if bob["username"] != "bob" || bob["granted"] != false || bob["quota_override"] != false || bob["token_quota"] != nil ||
		bob["keys"] != float64(1) || bob["created_at"] != float64(0) || bob["updated_at"] != float64(0) {
		t.Fatalf("bob = %v", bob)
	}
	if carol["username"] != "carol" || carol["used_tokens"] != float64(9) {
		t.Fatalf("carol = %v", carol)
	}

	e.want(e.do(http.MethodDelete, "/access/users/carol", ""), http.StatusNoContent)
	e.want(e.do(http.MethodDelete, "/access/users/carol", ""), http.StatusNotFound)
}

// keyAuth adapts auth.Keys to the gateway as cmd/ooa-server does.
type keyAuth struct{ keys *auth.Keys }

func (k keyAuth) Authenticate(ctx context.Context, secret string) (gateway.Caller, bool) {
	o, ok := k.keys.Authenticate(ctx, secret)
	return gateway.Caller{KeyID: o.ID, Username: o.Owner, Admin: o.OwnerAdmin}, ok
}

// TestV1FollowsAccessAndQuota runs /v1 wired like the server: a key stops
// working once its owner loses access, works again when access is restored,
// and gets 429 once the owner's quota is used up.
func TestV1FollowsAccessAndQuota(t *testing.T) {
	e := accessEnv(t)
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[]}`))
	}))
	t.Cleanup(engine.Close)
	gw := gateway.New(gateway.Options{Auth: keyAuth{e.opts.Keys}, Quota: quotaSource{e.opts.Access}, Used: e.usage})
	gw.SetEndpoints([]gateway.Endpoint{{DeploymentID: "d1", ModelName: "m", BaseURL: engine.URL}})
	v1 := func(secret string) int {
		r := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"m"}`))
		r.Header.Set("Authorization", "Bearer "+secret)
		rec := httptest.NewRecorder()
		gw.Handler().ServeHTTP(rec, r)
		return rec.Code
	}

	e.as("root").want(e.do(http.MethodPut, "/access", `{"policy":"granted"}`), http.StatusOK)
	e.want(e.do(http.MethodPut, "/access/users/alice", `{"granted":true,"quota_override":false,"token_quota":null}`), http.StatusOK)
	created := e.as("alice").want(e.do(http.MethodPost, "/keys", `{"name":"k"}`), http.StatusCreated)
	secret, _ := created["secret"].(string)
	if code := v1(secret); code != http.StatusOK {
		t.Fatalf("granted key = %d", code)
	}

	e.as("root").want(e.do(http.MethodDelete, "/access/users/alice", ""), http.StatusNoContent)
	if code := v1(secret); code != http.StatusUnauthorized {
		t.Fatalf("after withdrawal = %d", code)
	}
	// The key is not revoked: it is still listed, and works again once
	// access is back.
	if keys := arr(e.want(e.do(http.MethodGet, "/keys", ""), http.StatusOK)["keys"]); len(keys) != 1 {
		t.Fatalf("keys = %v", keys)
	}
	e.record(gateway.Usage{Time: time.Now(), Source: gateway.SourceAPIKey, Username: "alice", Model: "m",
		Status: 200, PromptTokens: 5})
	e.want(e.do(http.MethodPut, "/access/users/alice", `{"granted":true,"quota_override":true,"token_quota":5}`), http.StatusOK)
	if code := v1(secret); code != http.StatusTooManyRequests {
		t.Fatalf("over quota = %d", code)
	}
}

func TestDirectory(t *testing.T) {
	e := accessEnv(t)
	got := e.as("root").want(e.do(http.MethodGet, "/access/directory", ""), http.StatusOK)
	users := arr(got["users"])
	if got["available"] != true || len(users) != 3 || obj(users[0])["name"] != "alice" {
		t.Fatalf("directory = %v", got)
	}
	if _, leaked := obj(users[0])["password"]; leaked {
		t.Fatal("directory passes on user documents")
	}

	none := newEnv(t, nil)
	got = none.want(none.do(http.MethodGet, "/access/directory", ""), http.StatusOK)
	if got["available"] != false || users == nil || len(arr(got["users"])) != 0 {
		t.Fatalf("none mode = %v", got)
	}
}

// quotaSource adapts auth.Access to the gateway as cmd/ooa-server does.
type quotaSource struct{ access *auth.Access }

func (q quotaSource) Quota(ctx context.Context, username string, admin bool) (gateway.Quota, bool, error) {
	l, err := q.access.Limit(ctx, username, admin)
	if err != nil || l.Tokens == nil {
		return gateway.Quota{}, false, err
	}
	return gateway.Quota{Tokens: *l.Tokens, Window: l.Duration, WindowName: l.Window}, true, nil
}

func TestPlaygroundQuotaAndUser(t *testing.T) {
	e := accessEnv(t)
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}`))
	}))
	t.Cleanup(engine.Close)
	gw := gateway.New(gateway.Options{Quota: quotaSource{e.opts.Access}, Used: e.usage, Usage: e.usage})
	gw.SetEndpoints([]gateway.Endpoint{{DeploymentID: "d1", ModelName: "m", BaseURL: engine.URL}})
	e.rebuild(func(o *Options) { o.Playground = gw.ServePlayground })

	e.as("root").want(e.do(http.MethodPut, "/access", `{"policy":"everyone","default_quota":{"tokens":10,"window":"1d"}}`), http.StatusOK)
	e.record(gateway.Usage{Time: time.Now(), Source: gateway.SourceAPIKey, Username: "alice", Model: "m",
		Status: 200, PromptTokens: 10})

	chat := `{"model":"m","messages":[{"role":"user","content":"hi"}]}`
	rec := e.as("alice").do(http.MethodPost, "/playground/chat/completions", chat)
	if rec.Code != http.StatusTooManyRequests || !strings.Contains(rec.Body.String(), `"code":"insufficient_quota"`) ||
		!strings.Contains(rec.Body.String(), "token quota of 10 per 1d used up") {
		t.Fatalf("alice = %d %s", rec.Code, rec.Body)
	}

	// bob is under quota; his request is recorded under his name.
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		e.usage.Run(ctx)
		close(done)
	}()
	if rec := e.as("bob").do(http.MethodPost, "/playground/chat/completions", chat); rec.Code != http.StatusOK {
		t.Fatalf("bob = %d %s", rec.Code, rec.Body)
	}
	cancel()
	<-done
	var user, source string
	if err := e.db.QueryRowContext(t.Context(),
		`SELECT username, source FROM usage WHERE username <> 'alice'`).Scan(&user, &source); err != nil ||
		user != "bob" || source != gateway.SourcePlayground {
		t.Fatalf("recorded %q/%q, %v", user, source, err)
	}
}
