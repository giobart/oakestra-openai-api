package api

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/auth"
	"github.com/robertjndw/oakestra-openai-api/internal/catalog"
	"github.com/robertjndw/oakestra-openai-api/internal/config"
	"github.com/robertjndw/oakestra-openai-api/internal/deploy"
	"github.com/robertjndw/oakestra-openai-api/internal/gateway"
	"github.com/robertjndw/oakestra-openai-api/internal/httpx"
	"github.com/robertjndw/oakestra-openai-api/internal/modelpack"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra/oakestratest"
	"github.com/robertjndw/oakestra-openai-api/internal/scheduler"
	"github.com/robertjndw/oakestra-openai-api/internal/store"
)

type recordingGateway struct {
	mu  sync.Mutex
	got []string
}

func (g *recordingGateway) SetStrategy(s scheduler.Strategy) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.got = append(g.got, s.Name())
}

func (g *recordingGateway) strategies() []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]string(nil), g.got...)
}

type env struct {
	t       *testing.T
	db      *store.DB
	gw      *recordingGateway
	usage   *gateway.UsageStore
	handler http.Handler
	token   string
	opts    Options
	users   map[string]auth.User
}

// testStrategy is registered once for the whole test binary, so settings
// tests have a second strategy to switch to.
const testStrategy = "api-test-first"

func init() {
	scheduler.Register(testStrategy, func(cfg json.RawMessage, _ scheduler.Deps) (scheduler.Strategy, error) {
		return firstStrategy{}, nil
	})
}

type firstStrategy struct{}

func (firstStrategy) Name() string { return testStrategy }
func (firstStrategy) Rank(_ context.Context, _ scheduler.Request, c []scheduler.Candidate) ([]scheduler.Candidate, error) {
	return c, nil
}

// newEnv serves the API in none mode (the dev admin) unless user is set,
// in which case a fake system manager vouches for user and its roles.
func newEnv(t *testing.T, user *auth.User) *env {
	t.Helper()
	cfg, err := config.LoadFrom(map[string]string{
		"OOA_OAKESTRA_USER": "svc", "OOA_OAKESTRA_PASSWORD": "pw", "OOA_ADMIN_AUTH": "none",
	})
	if err != nil {
		t.Fatal(err)
	}

	fake := oakestratest.New(oakestratest.Options{})
	fake.AddCluster("c1", "10.0.0.1")
	for _, spec := range []oakestratest.NodeSpec{
		{Name: "good"},
		{Name: "plain", CSIDrivers: []string{oakestra.HostpathCSIDriver}},
	} {
		if _, err := fake.AddNode("c1", spec); err != nil {
			t.Fatal(err)
		}
	}
	oakSrv := httptest.NewServer(fake)
	t.Cleanup(oakSrv.Close)
	oak, err := oakestra.New(oakestratest.ClientOptions(oakSrv.URL, "svc", "pw"))
	if err != nil {
		t.Fatal(err)
	}

	db, err := store.Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	m, err := deploy.New(deploy.Options{Config: cfg, DB: db, Oakestra: oak, Logger: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}

	e := &env{t: t, db: db, gw: &recordingGateway{}, usage: gateway.NewUsageStore(db, nil)}
	access := auth.NewAccess(db)
	opts := Options{
		DB: db, Deploy: m, Keys: auth.NewKeys(db, access), Access: access, Gateway: e.gw, Usage: e.usage,
		Scheduler: SchedulerSetting{Strategy: scheduler.LeastInflight, Config: json.RawMessage("null")},
		Playground: func(api string) http.HandlerFunc {
			return func(w http.ResponseWriter, r *http.Request) {
				httpx.WriteJSON(w, http.StatusOK, map[string]string{"answered_by": api})
			}
		},
		AuthMode:  config.AdminAuthNone,
		PublicURL: "http://gw.example", Version: "test",
		Logger: slog.New(slog.DiscardHandler),
	}
	if user != nil {
		e.users = map[string]auth.User{user.Name: *user}
		sm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/api/users/" {
				// Like the system manager: whole user documents, admins only.
				if e.token != jwt("root") {
					http.Error(w, `{"message":"forbidden"}`, http.StatusForbidden)
					return
				}
				var out []map[string]any
				for _, u := range e.users {
					out = append(out, map[string]any{"_id": "x", "name": u.Name, "roles": u.Roles, "password": "hash"})
				}
				_ = json.NewEncoder(w).Encode(out)
				return
			}
			u, ok := e.users[strings.TrimPrefix(r.URL.Path, "/api/user/")]
			if !ok || r.Header.Get("Authorization") != "Bearer "+jwt(u.Name) {
				http.NotFound(w, r)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"name": u.Name, "roles": u.Roles})
		}))
		t.Cleanup(sm.Close)
		opts.AuthMode = config.AdminAuthIntrospect
		opts.Introspector = auth.NewIntrospector(sm.URL+"/api", nil)
		e.token = jwt(user.Name)
	}
	e.opts = opts
	e.handler = New(opts).Handler()
	return e
}

// addUser lets the fake system manager vouch for one more user. Call it
// before the requests start; the map is not locked.
func (e *env) addUser(u auth.User) { e.users[u.Name] = u }

// as switches the caller to a user known to the fake system manager.
func (e *env) as(name string) *env {
	e.token = jwt(name)
	return e
}

// rebuild serves the API again with changed options.
func (e *env) rebuild(change func(*Options)) {
	change(&e.opts)
	e.handler = New(e.opts).Handler()
}

func jwt(sub string) string {
	enc := base64.RawURLEncoding.EncodeToString
	return enc([]byte(`{"alg":"none"}`)) + "." + enc([]byte(`{"sub":"`+sub+`"}`)) + ".sig"
}

func (e *env) do(method, path, body string) *httptest.ResponseRecorder {
	e.t.Helper()
	req := httptest.NewRequest(method, Prefix+path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if e.token != "" {
		req.Header.Set("Authorization", "Bearer "+e.token)
	}
	rec := httptest.NewRecorder()
	e.handler.ServeHTTP(rec, req)
	return rec
}

// want checks the status and decodes the body into a generic value.
func (e *env) want(rec *httptest.ResponseRecorder, status int) map[string]any {
	e.t.Helper()
	if rec.Code != status {
		e.t.Fatalf("status = %d, want %d; body %s", rec.Code, status, rec.Body.String())
	}
	out := map[string]any{}
	if rec.Body.Len() > 0 {
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			e.t.Fatalf("body %q: %v", rec.Body.String(), err)
		}
	}
	return out
}

func obj(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

func arr(v any) []any {
	a, _ := v.([]any)
	return a
}

func errCode(body map[string]any) string {
	e, _ := body["error"].(map[string]any)
	code, _ := e["code"].(string)
	return code
}

func TestEmptyListsAreArrays(t *testing.T) {
	e := newEnv(t, nil)
	for path, field := range map[string]string{"/models": "models", "/deployments": "deployments", "/keys": "keys"} {
		rec := e.do(http.MethodGet, path, "")
		if want := `{"` + field + `":[]}`; strings.TrimSpace(rec.Body.String()) != want {
			t.Errorf("GET %s = %s, want %s", path, rec.Body.String(), want)
		}
	}
}

func TestMeAndOverview(t *testing.T) {
	e := newEnv(t, nil)
	me := e.want(e.do(http.MethodGet, "/me", ""), http.StatusOK)
	if me["name"] != "dev" || me["admin"] != true {
		t.Fatalf("me = %v", me)
	}

	e.want(e.do(http.MethodPost, "/models", `{"name":"m1","reference":"r/m:1","memory_mb":1024}`), http.StatusCreated)
	e.want(e.do(http.MethodPost, "/keys", `{"name":"k"}`), http.StatusCreated)
	ov := e.want(e.do(http.MethodGet, "/overview", ""), http.StatusOK)
	oak, _ := ov["oakestra"].(map[string]any)
	deps, _ := ov["deployments"].(map[string]any)
	if ov["public_url"] != "http://gw.example" || ov["version"] != "test" || ov["models"] != 1.0 ||
		ov["keys"] != 1.0 || ov["scheduler"] != scheduler.LeastInflight || oak["reachable"] != true ||
		deps["total"] != 0.0 || deps["ready"] != 0.0 {
		t.Fatalf("overview = %v", ov)
	}
}

func TestModelsCRUD(t *testing.T) {
	e := newEnv(t, nil)
	m := e.want(e.do(http.MethodPost, "/models", `{"name":"m1","reference":"r/m:1","memory_mb":1024}`), http.StatusCreated)
	id, _ := m["id"].(string)
	if id == "" || m["auto"] != true || m["command"] != nil {
		t.Fatalf("created = %v", m)
	}
	if got := e.want(e.do(http.MethodGet, "/models/"+id, ""), http.StatusOK); got["name"] != "m1" {
		t.Fatalf("get = %v", got)
	}
	if got := e.want(e.do(http.MethodPatch, "/models/"+id, `{"auto":false}`), http.StatusOK); got["auto"] != false {
		t.Fatalf("patched = %v", got)
	}
	list := e.want(e.do(http.MethodGet, "/models", ""), http.StatusOK)
	if models, _ := list["models"].([]any); len(models) != 1 {
		t.Fatalf("list = %v", list)
	}
	if body := e.want(e.do(http.MethodPost, "/models", `{"name":"auto","reference":"r","memory_mb":1}`), http.StatusUnprocessableEntity); errCode(body) != "unprocessable" {
		t.Fatalf("auto name accepted: %v", body)
	}
	e.want(e.do(http.MethodDelete, "/models/"+id, ""), http.StatusNoContent)
	if body := e.want(e.do(http.MethodGet, "/models/"+id, ""), http.StatusNotFound); errCode(body) != "not_found" {
		t.Fatalf("after delete: %v", body)
	}
}

func TestModelCapabilitiesRoundTrip(t *testing.T) {
	e := newEnv(t, nil)
	m := e.want(e.do(http.MethodPost, "/models", `{"name":"m1","reference":"r/m:1","memory_mb":1024}`), http.StatusCreated)
	id, _ := m["id"].(string)
	if caps, _ := json.Marshal(m["capabilities"]); string(caps) != `["chat"]` {
		t.Fatalf("default capabilities = %s", caps)
	}
	got := e.want(e.do(http.MethodPatch, "/models/"+id, `{"capabilities":["decisions","chat"]}`), http.StatusOK)
	if caps, _ := json.Marshal(got["capabilities"]); string(caps) != `["chat","decisions"]` {
		t.Fatalf("patched capabilities = %s", caps)
	}
	got = e.want(e.do(http.MethodGet, "/models/"+id, ""), http.StatusOK)
	if caps, _ := json.Marshal(got["capabilities"]); string(caps) != `["chat","decisions"]` {
		t.Fatalf("stored capabilities = %s", caps)
	}
	m = e.want(e.do(http.MethodPost, "/models", `{"name":"m2","reference":"r/m:1","memory_mb":1024,"capabilities":["decisions"]}`), http.StatusCreated)
	if caps, _ := json.Marshal(m["capabilities"]); string(caps) != `["decisions"]` {
		t.Fatalf("created capabilities = %s", caps)
	}

	for _, body := range []string{
		`{"name":"m3","reference":"r","memory_mb":1,"capabilities":[]}`,
		`{"name":"m3","reference":"r","memory_mb":1,"capabilities":["vision"]}`,
	} {
		res := e.want(e.do(http.MethodPost, "/models", body), http.StatusUnprocessableEntity)
		errObj, _ := res["error"].(map[string]any)
		details, _ := errObj["details"].(map[string]any)
		if errCode(res) != "unprocessable" || details["capabilities"] == nil {
			t.Errorf("%s = %v", body, res)
		}
	}
}

func TestNodesAndDeployments(t *testing.T) {
	e := newEnv(t, nil)
	nodes := e.want(e.do(http.MethodGet, "/nodes", ""), http.StatusOK)
	if list, _ := nodes["nodes"].([]any); len(list) != 2 {
		t.Fatalf("nodes = %v", nodes)
	}
	if w, _ := nodes["warnings"].([]any); w == nil || len(w) != 0 {
		t.Fatalf("warnings = %v", nodes["warnings"])
	}
	if d, _ := nodes["drains"].([]any); d == nil || len(d) != 0 {
		t.Fatalf("drains = %v", nodes["drains"])
	}

	m := e.want(e.do(http.MethodPost, "/models", `{"name":"m1","reference":"r/m:1","memory_mb":1024}`), http.StatusCreated)
	model, _ := m["id"].(string)

	e.want(e.do(http.MethodPost, "/deployments", `{"model_id":"`+model+`","cluster":"c1","node":"plain"}`), http.StatusUnprocessableEntity)
	e.want(e.do(http.MethodPost, "/deployments", `{"model_id":"`+model+`"}`), http.StatusUnprocessableEntity)
	d := e.want(e.do(http.MethodPost, "/deployments", `{"model_id":"`+model+`","cluster":"c1","node":"good"}`), http.StatusCreated)
	id, _ := d["id"].(string)
	if d["state"] != "pending" || d["model_name"] != "m1" || d["phase"] != "creating" || d["phase_since"] == float64(0) {
		t.Fatalf("deployment = %v", d)
	}
	list := e.want(e.do(http.MethodGet, "/deployments", ""), http.StatusOK)
	if ds, _ := list["deployments"].([]any); len(ds) != 1 {
		t.Fatalf("list = %v", list)
	}

	// Only a failed deployment can be retried.
	if body := e.want(e.do(http.MethodPost, "/deployments/"+id+"/retry", ""), http.StatusConflict); errCode(body) != "invalid_state" {
		t.Fatalf("retry = %v", body)
	}
	e.want(e.do(http.MethodDelete, "/deployments/"+id, ""), http.StatusAccepted)
	got := e.want(e.do(http.MethodGet, "/deployments", ""), http.StatusOK)
	if ds, _ := got["deployments"].([]any); len(ds) != 1 || obj(ds[0])["state"] != "deleting" {
		t.Fatalf("after delete = %v", got)
	}
	e.want(e.do(http.MethodDelete, "/deployments/d_missing", ""), http.StatusNotFound)
}

func TestCreateDeploymentRefusedWhileNodeDrains(t *testing.T) {
	e := newEnv(t, nil)
	m := e.want(e.do(http.MethodPost, "/models", `{"name":"m1","reference":"r/m:1","memory_mb":1024}`), http.StatusCreated)
	model, _ := m["id"].(string)
	// What removing a downloading deployment leaves behind; the loop that
	// gets a deployment there does not run in these tests.
	until := time.Now().Add(time.Hour).UnixMilli()
	if _, err := e.db.ExecContext(t.Context(),
		`INSERT INTO node_drains (cluster_name, node_name, reference, model_name, deployment_id, until)
		 VALUES ('c1', 'good', 'r/m:1', 'm1', 'd_old', ?)`, until); err != nil {
		t.Fatal(err)
	}

	body := e.want(e.do(http.MethodPost, "/deployments", `{"model_id":"`+model+`","cluster":"c1","node":"good"}`), http.StatusConflict)
	msg, _ := obj(body["error"])["message"].(string)
	if errCode(body) != "conflict" || !strings.Contains(msg, "still downloading on node good") {
		t.Fatalf("create = %v", body)
	}
	nodes := e.want(e.do(http.MethodGet, "/nodes", ""), http.StatusOK)
	drains := arr(nodes["drains"])
	if len(drains) != 1 {
		t.Fatalf("drains = %v", nodes["drains"])
	}
	want := map[string]any{"cluster": "c1", "node": "good", "reference": "r/m:1", "model_name": "m1", "until": float64(until)}
	for k, v := range want {
		if obj(drains[0])[k] != v {
			t.Errorf("drain %s = %v, want %v", k, obj(drains[0])[k], v)
		}
	}

	// An operator who knows the node is done ends the drain, and the model
	// goes back on that node.
	e.want(e.do(http.MethodDelete, "/drains?cluster=c1&node=good", ""), http.StatusBadRequest)
	e.want(e.do(http.MethodDelete, "/drains?cluster=c1&node=good&reference=r%2Fother%3A1", ""), http.StatusNotFound)
	e.want(e.do(http.MethodDelete, "/drains?cluster=c1&node=good&reference=r%2Fm%3A1", ""), http.StatusNoContent)
	if nodes := e.want(e.do(http.MethodGet, "/nodes", ""), http.StatusOK); len(arr(nodes["drains"])) != 0 {
		t.Fatalf("drains after clearing = %v", nodes["drains"])
	}
	e.want(e.do(http.MethodPost, "/deployments", `{"model_id":"`+model+`","cluster":"c1","node":"good"}`), http.StatusCreated)
}

func TestKeys(t *testing.T) {
	e := newEnv(t, nil)
	created := e.want(e.do(http.MethodPost, "/keys", `{"name":"ci"}`), http.StatusCreated)
	secret, _ := created["secret"].(string)
	key, _ := created["key"].(map[string]any)
	id, _ := key["id"].(string)
	if !strings.HasPrefix(secret, auth.KeyPrefix) || id == "" {
		t.Fatalf("created = %v", created)
	}
	if list := e.want(e.do(http.MethodGet, "/keys", ""), http.StatusOK); len(arr(list["keys"])) != 1 {
		t.Fatalf("list = %v", list)
	}
	e.want(e.do(http.MethodDelete, "/keys/"+id, ""), http.StatusNoContent)
	if list := e.want(e.do(http.MethodGet, "/keys", ""), http.StatusOK); len(arr(list["keys"])) != 0 {
		t.Fatalf("revoked key still listed: %v", list)
	}
	e.want(e.do(http.MethodPost, "/keys", `{"name":""}`), http.StatusUnprocessableEntity)
}

func TestSettingsSwap(t *testing.T) {
	e := newEnv(t, nil)
	got := e.want(e.do(http.MethodGet, "/settings", ""), http.StatusOK)
	sched, _ := got["scheduler"].(map[string]any)
	if sched["strategy"] != scheduler.LeastInflight {
		t.Fatalf("settings = %v", got)
	}

	got = e.want(e.do(http.MethodPut, "/settings", `{"scheduler":{"strategy":"`+testStrategy+`","config":{"a":1}}}`), http.StatusOK)
	if s := obj(got["scheduler"]); s["strategy"] != testStrategy {
		t.Fatalf("put = %v", got)
	}
	if gw := e.gw.strategies(); len(gw) != 1 || gw[0] != testStrategy {
		t.Fatalf("gateway strategies = %v", gw)
	}
	saved, ok, err := store.GetSettingAs[SchedulerSetting](t.Context(), e.db, store.SettingScheduler)
	if err != nil || !ok || saved.Strategy != testStrategy || string(saved.Config) != `{"a":1}` {
		t.Fatalf("persisted = %+v %v %v", saved, ok, err)
	}

	body := e.want(e.do(http.MethodPut, "/settings", `{"scheduler":{"strategy":"nope","config":null}}`), http.StatusUnprocessableEntity)
	if errCode(body) != "unprocessable" {
		t.Fatalf("unknown strategy = %v", body)
	}
	if gw := e.gw.strategies(); len(gw) != 1 {
		t.Fatalf("a rejected strategy reached the gateway: %v", gw)
	}
	if s := obj(e.want(e.do(http.MethodGet, "/settings", ""), http.StatusOK)["scheduler"]); s["strategy"] != testStrategy {
		t.Fatalf("current strategy changed by a rejected PUT: %v", s)
	}
	if ov := e.want(e.do(http.MethodGet, "/overview", ""), http.StatusOK); ov["scheduler"] != testStrategy {
		t.Fatalf("overview scheduler = %v", ov["scheduler"])
	}
}

func TestLoadScheduler(t *testing.T) {
	db, err := store.Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	log := slog.New(slog.DiscardHandler)

	if s, set := LoadScheduler(t.Context(), db, "missing", scheduler.Deps{}, log); s.Name() != scheduler.LeastInflight || set.Strategy != scheduler.LeastInflight {
		t.Fatalf("bad fallback gave %s / %+v", s.Name(), set)
	}
	if s, _ := LoadScheduler(t.Context(), db, testStrategy, scheduler.Deps{}, log); s.Name() != testStrategy {
		t.Fatalf("configured fallback ignored: %s", s.Name())
	}
	if err := store.PutSetting(t.Context(), db, store.SettingScheduler, SchedulerSetting{Strategy: "gone"}); err != nil {
		t.Fatal(err)
	}
	if s, _ := LoadScheduler(t.Context(), db, testStrategy, scheduler.Deps{}, log); s.Name() != testStrategy {
		t.Fatalf("an unknown persisted strategy must fall back to the configured one, got %s", s.Name())
	}
	if err := store.PutSetting(t.Context(), db, store.SettingScheduler, SchedulerSetting{Strategy: scheduler.LeastInflight}); err != nil {
		t.Fatal(err)
	}
	if s, _ := LoadScheduler(t.Context(), db, testStrategy, scheduler.Deps{}, log); s.Name() != scheduler.LeastInflight {
		t.Fatalf("persisted setting ignored: %s", s.Name())
	}
}

func TestAdminGate(t *testing.T) {
	e := newEnv(t, &auth.User{Name: "alice", Roles: []string{"Application_Provider"}})

	me := e.want(e.do(http.MethodGet, "/me", ""), http.StatusOK)
	if me["name"] != "alice" || me["admin"] != false {
		t.Fatalf("me = %v", me)
	}
	for _, path := range []string{"/overview", "/models", "/nodes", "/deployments", "/keys", "/settings"} {
		e.want(e.do(http.MethodGet, path, ""), http.StatusOK)
	}
	for _, c := range []struct{ method, path, body string }{
		{http.MethodPost, "/models", `{"name":"m","reference":"r","memory_mb":1}`},
		{http.MethodPost, "/models/inspect", `{"reference":"ghcr.io/org/m:v1"}`},
		{http.MethodPatch, "/models/m_1", `{"auto":false}`},
		{http.MethodDelete, "/models/m_1", ""},
		{http.MethodPost, "/deployments", `{"model_id":"m","cluster":"c1","node":"good"}`},
		{http.MethodDelete, "/deployments/d_1", ""},
		{http.MethodPost, "/deployments/d_1/retry", ""},
		{http.MethodDelete, "/drains?cluster=c1&node=good&reference=r%2Fm%3A1", ""},
		{http.MethodPost, "/keys", `{"name":"k"}`},
		{http.MethodPut, "/settings", `{"scheduler":{"strategy":"least-inflight","config":null}}`},
		{http.MethodPost, "/playground/chat/completions", `{"model":"auto","messages":[]}`},
		{http.MethodPost, "/playground/systemone", `{"model":"auto","state":"x","questions":{"q":{"type":"noul"}}}`},
		{http.MethodGet, "/access", ""},
		{http.MethodPut, "/access", `{"policy":"everyone"}`},
		{http.MethodGet, "/access/directory", ""},
		{http.MethodPut, "/access/users/alice", `{"granted":true,"quota_override":false,"token_quota":null}`},
		{http.MethodDelete, "/access/users/alice", ""},
	} {
		if body := e.want(e.do(c.method, c.path, c.body), http.StatusForbidden); errCode(body) != "forbidden" {
			t.Errorf("%s %s = %v", c.method, c.path, body)
		}
	}

	// Keys are per user: revoking one that is not yours looks like a
	// missing key.
	e.want(e.do(http.MethodDelete, "/keys/k_1", ""), http.StatusNotFound)

	e.token = ""
	if body := e.want(e.do(http.MethodGet, "/me", ""), http.StatusUnauthorized); errCode(body) != "unauthorized" {
		t.Fatalf("no token = %v", body)
	}
	e.token = jwt("mallory")
	e.want(e.do(http.MethodGet, "/me", ""), http.StatusUnauthorized)
}

type fakeInspector struct{ got string }

func (f *fakeInspector) Inspect(_ context.Context, ref string) (modelpack.Info, error) {
	f.got = ref
	if ref == "bad" {
		return modelpack.Info{}, httpx.Unprocessable("bad is not a ModelPack model")
	}
	return modelpack.Info{Repository: "m", ModelType: "qwen3", WeightsBytes: 8 << 30, ToolCalls: "json"}, nil
}

func TestInspectModel(t *testing.T) {
	e := newEnv(t, nil)
	e.want(e.do(http.MethodPost, "/models/inspect", `{"reference":"ghcr.io/org/m:v1"}`), http.StatusServiceUnavailable)

	insp := &fakeInspector{}
	e.rebuild(func(o *Options) { o.Inspector = insp })
	body := e.want(e.do(http.MethodPost, "/models/inspect", `{"reference":"ghcr.io/org/m:v1"}`), http.StatusOK)
	if insp.got != "ghcr.io/org/m:v1" {
		t.Errorf("inspected %q", insp.got)
	}
	model, _ := body["model"].(map[string]any)
	rec, _ := body["recommended"].(map[string]any)
	if model["repository"] != "m" || rec["vgpus"] != 1.0 || rec["memory_mb"] != 15.0*1024 {
		t.Errorf("body = %v", body)
	}
	if args, _ := rec["engine_args"].([]any); len(args) != 2 {
		t.Errorf("engine_args = %v", rec["engine_args"])
	}
	if b := e.want(e.do(http.MethodPost, "/models/inspect", `{"reference":"bad"}`), http.StatusUnprocessableEntity); errCode(b) != "unprocessable" {
		t.Errorf("bad reference = %v", b)
	}
}

func TestUnknownRouteIsJSON404(t *testing.T) {
	e := newEnv(t, nil)
	if body := e.want(e.do(http.MethodGet, "/nope", ""), http.StatusNotFound); errCode(body) != "not_found" {
		t.Fatalf("body = %v", body)
	}
}

func TestPlaygroundReachesGateway(t *testing.T) {
	e := newEnv(t, nil)
	if body := e.want(e.do(http.MethodPost, "/playground/chat/completions", `{}`), http.StatusOK); body["answered_by"] != "chat.completions" {
		t.Fatalf("chat body = %v", body)
	}
	if body := e.want(e.do(http.MethodPost, "/playground/systemone", `{}`), http.StatusOK); body["answered_by"] != "systemone" {
		t.Fatalf("systemone body = %v", body)
	}
}

type fakeCatalog struct{ err error }

func (f fakeCatalog) List(context.Context) ([]catalog.Entry, error) {
	if f.err != nil {
		return nil, f.err
	}
	return []catalog.Entry{{Name: "qwen", Reference: "ghcr.io/acme/models/qwen:v1", UseCases: []string{catalog.UseChat}}}, nil
}

func TestCatalog(t *testing.T) {
	e := newEnv(t, nil)
	body := e.want(e.do(http.MethodGet, "/catalog", ""), http.StatusOK)
	if models, ok := body["models"].([]any); !ok || len(models) != 0 {
		t.Errorf("without a catalog: %v, want an empty list", body)
	}

	e.rebuild(func(o *Options) { o.Catalog = fakeCatalog{} })
	body = e.want(e.do(http.MethodGet, "/catalog", ""), http.StatusOK)
	models, _ := body["models"].([]any)
	var first map[string]any
	if len(models) == 1 {
		first, _ = models[0].(map[string]any)
	}
	if first["reference"] != "ghcr.io/acme/models/qwen:v1" {
		t.Errorf("catalog = %v", body)
	}

	e.rebuild(func(o *Options) { o.Catalog = fakeCatalog{err: httpx.Unavailable("github down")} })
	e.want(e.do(http.MethodGet, "/catalog", ""), http.StatusServiceUnavailable)
}
