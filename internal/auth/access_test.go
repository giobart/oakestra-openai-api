package auth

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/httpx"
	"github.com/robertjndw/oakestra-openai-api/internal/store"
)

func statusOf(err error) int { return httpx.AsError(err).Status }

func TestAccessPolicies(t *testing.T) {
	ctx := t.Context()
	k, _, _ := newKeys(t)
	a := k.access
	alice, bob, root := User{Name: "alice"}, User{Name: "bob"}, User{Name: "root", Admin: true}

	can := func(u User) bool {
		t.Helper()
		ok, err := a.CanUse(ctx, u)
		if err != nil {
			t.Fatal(err)
		}
		return ok
	}
	if p, q, err := a.Settings(ctx); err != nil || p != PolicyAdmins || q.Tokens != nil || q.Window != "30d" {
		t.Fatalf("defaults = %q %+v, %v", p, q, err)
	}
	if can(alice) || !can(root) {
		t.Fatal("admins policy")
	}
	if _, err := a.PutGrant(ctx, "alice", GrantInput{Granted: true}); err != nil {
		t.Fatal(err)
	}
	if can(alice) {
		t.Fatal("a grant must not matter under the admins policy")
	}
	if err := a.SetSettings(ctx, PolicyGranted, QuotaDefault{Window: "7d"}); err != nil {
		t.Fatal(err)
	}
	if !can(alice) || can(bob) || !can(root) {
		t.Fatal("granted policy")
	}
	if err := a.SetSettings(ctx, PolicyEveryone, QuotaDefault{Window: "7d"}); err != nil {
		t.Fatal(err)
	}
	if !can(alice) || !can(bob) {
		t.Fatal("everyone policy")
	}
}

func TestAccessValidation(t *testing.T) {
	ctx := t.Context()
	k, _, _ := newKeys(t)
	a := k.access
	for _, err := range []error{
		a.SetSettings(ctx, "nobody", QuotaDefault{Window: "30d"}),
		a.SetSettings(ctx, PolicyGranted, QuotaDefault{Window: "2d"}),
		a.SetSettings(ctx, PolicyGranted, QuotaDefault{Tokens: new(int64(-1)), Window: "1d"}),
	} {
		if statusOf(err) != http.StatusUnprocessableEntity {
			t.Errorf("settings: %v", err)
		}
	}
	for name, in := range map[string]GrantInput{
		"":                       {},
		strings.Repeat("x", 129): {},
		"neg":                    {QuotaOverride: true, TokenQuota: new(int64(-5))},
	} {
		if _, err := a.PutGrant(ctx, name, in); statusOf(err) != http.StatusUnprocessableEntity {
			t.Errorf("grant %q: %v", name, err)
		}
	}
	if _, err := a.PutGrant(ctx, strings.Repeat("x", 128), GrantInput{}); err != nil {
		t.Fatal(err)
	}
	if err := a.DeleteGrant(ctx, "ghost"); statusOf(err) != http.StatusNotFound {
		t.Fatalf("delete unknown: %v", err)
	}
}

func TestGrantUpsert(t *testing.T) {
	ctx := t.Context()
	k, _, clk := newKeys(t)
	a := k.access
	first, err := a.PutGrant(ctx, "alice", GrantInput{Granted: true})
	if err != nil {
		t.Fatal(err)
	}
	clk.t = clk.t.Add(time.Second)
	second, err := a.PutGrant(ctx, "alice", GrantInput{QuotaOverride: true, TokenQuota: new(int64(50))})
	if err != nil {
		t.Fatal(err)
	}
	if second.Granted || !second.QuotaOverride || *second.TokenQuota != 50 ||
		second.CreatedAt != first.CreatedAt || second.UpdatedAt <= first.UpdatedAt {
		t.Fatalf("upsert = %+v (first %+v)", second, first)
	}
	gs, err := a.Grants(ctx)
	if err != nil || len(gs) != 1 {
		t.Fatalf("grants = %+v, %v", gs, err)
	}
	b, _ := json.Marshal(gs[0])
	if !strings.Contains(string(b), `"token_quota":50`) || !strings.Contains(string(b), `"username":"alice"`) {
		t.Fatalf("json = %s", b)
	}
	if err := a.DeleteGrant(ctx, "alice"); err != nil {
		t.Fatal(err)
	}
}

func TestLimitResolution(t *testing.T) {
	ctx := t.Context()
	k, _, _ := newKeys(t)
	a := k.access
	limit := func(user string, admin bool) *int64 {
		t.Helper()
		l, err := a.Limit(ctx, user, admin)
		if err != nil {
			t.Fatal(err)
		}
		return l.Tokens
	}
	if limit("alice", false) != nil {
		t.Fatal("unset default must be unlimited")
	}
	if err := a.SetSettings(ctx, PolicyEveryone, QuotaDefault{Tokens: new(int64(1000)), Window: "1d"}); err != nil {
		t.Fatal(err)
	}
	if l, _ := a.Limit(ctx, "alice", false); *l.Tokens != 1000 || l.Window != "1d" || l.Duration.Hours() != 24 {
		t.Fatalf("default limit = %+v", l)
	}
	if limit("root", true) != nil {
		t.Fatal("admins are unlimited without an override")
	}
	if _, err := a.PutGrant(ctx, "root", GrantInput{QuotaOverride: true, TokenQuota: new(int64(5))}); err != nil {
		t.Fatal(err)
	}
	if got := limit("root", true); got == nil || *got != 5 {
		t.Fatal("an override applies to admins too")
	}
	if _, err := a.PutGrant(ctx, "alice", GrantInput{QuotaOverride: true}); err != nil {
		t.Fatal(err)
	}
	if limit("alice", false) != nil {
		t.Fatal("an override with a null quota is unlimited")
	}
	// A grant row without the override flag keeps the default.
	if _, err := a.PutGrant(ctx, "bob", GrantInput{Granted: true, TokenQuota: new(int64(1))}); err != nil {
		t.Fatal(err)
	}
	if got := limit("bob", false); got == nil || *got != 1000 {
		t.Fatalf("bob = %v", got)
	}
}

func TestKeyAccessFollowsOwner(t *testing.T) {
	ctx := t.Context()
	k, _, _ := newKeys(t)
	a := k.access
	_, legacy, _ := k.Create(ctx, "legacy", "", false)
	_, admins, _ := k.Create(ctx, "root's", "root", true)
	aliceKey, alice, _ := k.Create(ctx, "alice's", "alice", false)

	if o, good := k.Authenticate(ctx, alice); good {
		t.Fatalf("alice's key works under the admins policy: %+v", o)
	}
	for _, s := range []string{legacy, admins} {
		if !ok(k.Authenticate(ctx, s)) {
			t.Fatal("legacy and admin-owned keys work under any policy")
		}
	}

	if err := a.SetSettings(ctx, PolicyGranted, defaultQuota); err != nil {
		t.Fatal(err)
	}
	if _, err := a.PutGrant(ctx, "alice", GrantInput{Granted: true}); err != nil {
		t.Fatal(err)
	}
	o, good := k.Authenticate(ctx, alice)
	if !good || o.ID != aliceKey.ID || o.Owner != "alice" || o.OwnerAdmin {
		t.Fatalf("granted = %+v, %v", o, good)
	}
	// Withdrawing must win over the cached success at once.
	if _, err := a.PutGrant(ctx, "alice", GrantInput{}); err != nil {
		t.Fatal(err)
	}
	if ok(k.Authenticate(ctx, alice)) {
		t.Fatal("withdrawn access still authenticates (cache not dropped)")
	}
	if err := a.SetSettings(ctx, PolicyEveryone, defaultQuota); err != nil {
		t.Fatal(err)
	}
	if !ok(k.Authenticate(ctx, alice)) {
		t.Fatal("the everyone policy restores the key")
	}
	if err := a.SetSettings(ctx, PolicyAdmins, defaultQuota); err != nil {
		t.Fatal(err)
	}
	if ok(k.Authenticate(ctx, alice)) {
		t.Fatal("policy change did not drop the cache")
	}
}

func TestKeysScopedByOwner(t *testing.T) {
	ctx := t.Context()
	k, _, _ := newKeys(t)
	a1, _, _ := k.Create(ctx, "a1", "alice", false)
	_, _, _ = k.Create(ctx, "a2", "alice", false)
	b1, _, _ := k.Create(ctx, "b1", "bob", false)
	_, _, _ = k.Create(ctx, "old", "", false)

	mine, err := k.ListOwned(ctx, "alice")
	if err != nil || len(mine) != 2 || mine[0].Owner != "alice" {
		t.Fatalf("alice's keys = %+v, %v", mine, err)
	}
	if all, _ := k.List(ctx); len(all) != 4 {
		t.Fatalf("all keys = %d", len(all))
	}
	if err := k.RevokeOwned(ctx, b1.ID, "alice"); statusOf(err) != http.StatusNotFound {
		t.Fatalf("revoking another user's key = %v", err)
	}
	if err := k.RevokeOwned(ctx, a1.ID, "alice"); err != nil {
		t.Fatal(err)
	}
	counts, err := k.OwnerCounts(ctx)
	if err != nil || len(counts) != 2 || counts["alice"] != 1 || counts["bob"] != 1 {
		t.Fatalf("counts = %v, %v", counts, err)
	}
}

// TestAccessSeesExternalChanges covers the snapshot TTL: a grant written
// behind the service's back shows up once the snapshot expires.
func TestAccessSeesExternalChanges(t *testing.T) {
	ctx := t.Context()
	k, db, clk := newKeys(t)
	a := k.access
	if err := store.PutSetting(ctx, db, store.SettingAccessPolicy, PolicyEveryone); err != nil {
		t.Fatal(err)
	}
	if ok, _ := a.CanUse(ctx, User{Name: "x"}); !ok {
		t.Fatal("first read must load the stored policy")
	}
	if err := store.PutSetting(ctx, db, store.SettingAccessPolicy, PolicyAdmins); err != nil {
		t.Fatal(err)
	}
	clk.t = clk.t.Add(cacheTTL + time.Second)
	if ok, _ := a.CanUse(ctx, User{Name: "x"}); ok {
		t.Fatal("expired snapshot not reloaded")
	}
}

func TestDirectory(t *testing.T) {
	var gotAuth, gotPath string
	status := http.StatusOK
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth, gotPath = r.Header.Get("Authorization"), r.URL.Path
		w.WriteHeader(status)
		_, _ = w.Write([]byte(`[
			{"_id":"1","name":"bob","email":"b@x","password":"hash","created_at":"x"},
			{"_id":"2","name":"Admin","roles":["Admin"],"extra":{"a":1}},
			{"_id":"3","name":""},
			{"_id":"4","name":"alice","roles":[{"name":"Application_Provider"}]}
		]`))
	}))
	defer srv.Close()
	in := NewIntrospector(srv.URL+"/api/", nil)

	users, err := in.Directory(t.Context(), "tok")
	if err != nil {
		t.Fatal(err)
	}
	if gotAuth != "Bearer tok" || gotPath != "/api/users/" {
		t.Fatalf("request auth=%q path=%q", gotAuth, gotPath)
	}
	b, _ := json.Marshal(users)
	want := `[{"name":"Admin","roles":["Admin"]},{"name":"alice","roles":["Application_Provider"]},{"name":"bob","roles":[]}]`
	if string(b) != want {
		t.Fatalf("users = %s", b)
	}

	status = http.StatusForbidden
	if _, err := in.Directory(t.Context(), "tok"); err == nil {
		t.Fatal("a 403 must be an error")
	}
}
