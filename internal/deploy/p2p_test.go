package deploy

import (
	"log/slog"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/config"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra/oakestratest"
	"github.com/robertjndw/oakestra-openai-api/internal/store"
)

// The loop is the same in a p2p network; only the client differs. An engine
// is pinned to the node the user picked, by the node's id, and removed
// through the same client.
func TestDeploymentInAP2PNetwork(t *testing.T) {
	cfg, err := config.LoadFrom(map[string]string{
		"ORCHESTRATION_PLANE": "p2p", "OAKESTRA_API_SOCKET": "/run/oakestra/api.sock",
	})
	if err != nil {
		t.Fatal(err)
	}
	node := oakestratest.NewP2PNode(
		oakestratest.P2PNodeSpec{ID: "uuid-a", Hostname: "spark", Address: "192.168.1.10", VGPUs: 1, FreeMemoryMB: 60000, MemoryPercent: 50},
		oakestratest.P2PNodeSpec{ID: "uuid-b", Hostname: "spark", Address: "192.168.1.11", CSIDrivers: []string{}},
	)
	srv := httptest.NewServer(node)
	t.Cleanup(srv.Close)
	oak, err := oakestra.NewP2P(oakestra.P2POptions{HTTPClient: srv.Client(), BaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	db, err := store.Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	engines := newEngines(t)
	clock := time.UnixMilli(1_800_000_000_000)
	// Pull progress is read from the driver at the node's own address,
	// which the p2p node reports like an abstractor does.
	cfg.ModelCSIStatusPort = 9100
	pulls := newFakePulls()
	m, err := New(Options{Config: cfg, DB: db, Oakestra: oak, ProbeClient: engines.client(),
		Now: func() time.Time { return clock }, Logger: slog.New(slog.DiscardHandler), Pulls: pulls})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()

	nl, err := m.RefreshNodes(ctx)
	if err != nil || len(nl.Nodes) != 2 || len(nl.Warnings) != 0 {
		t.Fatalf("nodes = %+v, %v", nl, err)
	}
	if a := nl.Nodes[0]; a.Cluster != "p2p" || a.Name != "uuid-a" || a.IP != "192.168.1.10" || !a.ModelpackCSI || !a.UnifiedMemory() {
		t.Errorf("node a = %+v", a)
	}

	mod, err := m.CreateModel(ctx, ModelInput{Name: "qwen", Reference: "registry.example/qwen:1", MemoryMB: 1024, VGPUs: 1})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.CreateDeployment(ctx, mod.ID, "p2p", "uuid-b"); err == nil || !strings.Contains(err.Error(), "CSI driver") {
		t.Fatalf("deployment on a node without the driver: %v", err)
	}
	d, err := m.CreateDeployment(ctx, mod.ID, "p2p", "uuid-a")
	if err != nil {
		t.Fatal(err)
	}

	m.tick(ctx)
	r, err := m.getRow(ctx, d.ID)
	if err != nil || r.State != StateScheduling {
		t.Fatalf("after the first tick: state %s, error %q, %v", r.State, r.Error, err)
	}
	ids := node.ServiceIDs()
	if len(ids) != 1 || ids[0] != r.serviceID || !strings.HasPrefix(ids[0], cfg.AppName+"."+cfg.AppNS+".") {
		t.Fatalf("services = %v, row has %q", ids, r.serviceID)
	}
	sla, _ := node.Microservice(ids[0])
	if len(sla.Constraints) != 1 || sla.Constraints[0].Cluster != "p2p" || sla.Constraints[0].Node != "uuid-a" {
		t.Errorf("constraints = %+v", sla.Constraints)
	}

	node.SetStatus(ids[0], oakestra.StatusInstantiation, "")
	pulls.set("192.168.1.10", d.ID, pulling(5, 10))
	m.tick(ctx)
	if got, _ := m.GetDeployment(ctx, d.ID); got.Phase != PhaseDownloading || got.Pull == nil || got.Pull.DownloadedBytes != 5 {
		t.Fatalf("downloading: phase %q, pull %+v", got.Phase, got.Pull)
	}

	// Running in Oakestra moves it on; a second tick creates nothing more.
	node.SetStatus(ids[0], oakestra.StatusRunning, "")
	m.tick(ctx)
	if r, _ = m.getRow(ctx, d.ID); r.State != StateStarting {
		t.Fatalf("state %s, error %q; want starting", r.State, r.Error)
	}
	if len(node.ServiceIDs()) != 1 {
		t.Errorf("services = %v; want still one", node.ServiceIDs())
	}

	node.SetStatus(ids[0], oakestra.StatusDead, "Container exited with code 1")
	m.tick(ctx)
	if r, _ = m.getRow(ctx, d.ID); r.State != StateFailed || !strings.Contains(r.Error, "Container exited with code 1") {
		t.Fatalf("state %s, error %q; want failed with the node's reason", r.State, r.Error)
	}

	if err := m.DeleteDeployment(ctx, d.ID); err != nil {
		t.Fatal(err)
	}
	m.tick(ctx)
	if len(node.ServiceIDs()) != 0 {
		t.Errorf("services after delete = %v", node.ServiceIDs())
	}
}
