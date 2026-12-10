package oakestra_test

import (
	"errors"
	"net"
	"net/http"
	"path/filepath"
	"testing"

	"github.com/robertjndw/oakestra-openai-api/internal/oakestra"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra/oakestratest"
)

// p2pNetwork serves a fake node on a Unix socket, as a real node does for
// an addon, and returns a client that dials it.
func p2pNetwork(t *testing.T, nodes ...oakestratest.P2PNodeSpec) (*oakestratest.P2PNode, *oakestra.P2PClient) {
	t.Helper()
	node := oakestratest.NewP2PNode(nodes...)
	socket := filepath.Join(t.TempDir(), "api.sock")
	ln, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: node}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })

	c, err := oakestra.NewP2P(oakestra.P2POptions{Socket: socket})
	if err != nil {
		t.Fatal(err)
	}
	return node, c
}

func engineService(t *testing.T, node string) oakestra.Microservice {
	t.Helper()
	ms, err := oakestra.BuildMicroservice(oakestra.ServiceSpec{
		Name: "engine1", Namespace: "ooa", Image: "vllm/vllm-openai:v1", MemoryMB: 1024, VGPUs: 1,
		HostPort: 18000, ContainerPort: 8000, Cluster: oakestra.P2PClusterName, Node: node,
		Volumes: []oakestra.Volume{{VolumeID: "d1", CSIDriver: oakestra.ModelpackCSIDriver, MountPath: "/model"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return ms
}

func TestP2PNewNeedsASocket(t *testing.T) {
	if _, err := oakestra.NewP2P(oakestra.P2POptions{Socket: "api.sock"}); err == nil {
		t.Fatal("relative socket path accepted")
	}
}

func TestP2PListsTheNetworkAsOneCluster(t *testing.T) {
	_, c := p2pNetwork(t,
		oakestratest.P2PNodeSpec{ID: "uuid-a", Hostname: "spark", Address: "192.168.1.10", Architecture: "arm64",
			VCPUs: 20, VGPUs: 1, FreeMemoryMB: 60000, MemoryPercent: 50},
		oakestratest.P2PNodeSpec{ID: "uuid-b", Hostname: "spark", Address: "192.168.1.11", VGPUs: 2, VRAMMB: 48000, Inactive: true},
	)
	clusters, err := c.ListClusters(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if len(clusters) != 1 || clusters[0].DisplayName() != oakestra.P2PClusterName || !clusters[0].Active || clusters[0].ActiveNodes != 1 {
		t.Fatalf("clusters = %+v", clusters)
	}
	nodes, err := c.ListNodes(t.Context(), clusters[0])
	if err != nil {
		t.Fatal(err)
	}
	if len(nodes) != 2 {
		t.Fatalf("nodes = %+v", nodes)
	}
	a, b := nodes[0], nodes[1]
	// Two nodes may share a host name, so the name a constraint uses is the id.
	if a.Name() != "uuid-a" || b.Name() != "uuid-b" || a.Host != "spark" {
		t.Errorf("names = %q, %q (host %q)", a.Name(), b.Name(), a.Host)
	}
	if a.IP != "192.168.1.10" || a.Architecture != "arm64" || a.VCPUs != 20 || a.VGPUs != 1 || a.MemoryMB != 60000 || a.TotalMemoryMB() != 120000 {
		t.Errorf("node a = %+v", a)
	}
	if !a.Active || b.Active {
		t.Errorf("active = %v, %v; want true, false", a.Active, b.Active)
	}
	if a.VRAMMB != 0 || b.VRAMMB != 48000 {
		t.Errorf("vram = %v, %v", a.VRAMMB, b.VRAMMB)
	}
	if len(a.CSIDrivers) != 2 || a.CSIDrivers[1].Name != oakestra.ModelpackCSIDriver {
		t.Errorf("csi drivers = %+v", a.CSIDrivers)
	}
	other, err := c.ListNodes(t.Context(), oakestra.Cluster{ID: "elsewhere"})
	if err != nil || len(other) != 0 {
		t.Errorf("nodes of an unknown cluster = %+v, %v", other, err)
	}
}

func TestP2PServiceLifecycle(t *testing.T) {
	node, c := p2pNetwork(t, oakestratest.P2PNodeSpec{ID: "uuid-a", Address: "192.168.1.10"})
	ctx := t.Context()

	app, err := oakestra.NewApplication("openaiapi", "ooa", "engines")
	if err != nil {
		t.Fatal(err)
	}
	// Ensuring twice must not conflict: nothing exists until a service does.
	info, err := oakestra.EnsureApplication(ctx, c, app)
	if err != nil {
		t.Fatal(err)
	}
	if again, err := oakestra.EnsureApplication(ctx, c, app); err != nil || again.ApplicationID != info.ApplicationID {
		t.Fatalf("second ensure = %+v, %v", again, err)
	}
	if info.ApplicationID != "openaiapi.ooa" {
		t.Fatalf("application id = %q", info.ApplicationID)
	}
	if apps, err := c.GetApplications(ctx); err != nil || len(apps) != 0 {
		t.Fatalf("applications before any service = %+v, %v", apps, err)
	}
	if services, err := c.ListServices(ctx, info.ApplicationID); err != nil || len(services) != 0 {
		t.Fatalf("services before any = %+v, %v", services, err)
	}

	id, err := c.CreateService(ctx, info.ApplicationID, engineService(t, "uuid-a"))
	if err != nil {
		t.Fatal(err)
	}
	if id != "openaiapi.ooa.engine1.ooa" {
		t.Fatalf("service id = %q", id)
	}
	sent, _ := node.Microservice(id)
	if len(sent.Constraints) != 1 || sent.Constraints[0].Cluster != "p2p" || sent.Constraints[0].Node != "uuid-a" {
		t.Errorf("constraints sent = %+v", sent.Constraints)
	}

	// The first instance is placed by the create: deploying it must not
	// ask the node for another one.
	if err := c.DeployInstance(ctx, id); err != nil {
		t.Fatal(err)
	}
	if n := node.Requests(http.MethodPost, "/api/service/"+id+"/instance"); n != 0 {
		t.Errorf("deploy asked the node for %d more instance(s)", n)
	}

	svc, err := c.GetService(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	inst := svc.LatestInstance()
	if svc.ID != id || svc.MicroserviceName != "engine1" || svc.AppName != "openaiapi" || svc.AppNS != "ooa" || inst == nil {
		t.Fatalf("service = %+v", svc)
	}
	if inst.Status != oakestra.StatusRunning || inst.PublicIP != "192.168.1.10" || int(inst.HostPort) != 18000 || inst.WorkerID != "uuid-a" {
		t.Errorf("instance = %+v", inst)
	}
	listed, err := c.ListServices(ctx, info.ApplicationID)
	if err != nil || len(listed) != 1 || listed[0].ID != id {
		t.Fatalf("listed = %+v, %v", listed, err)
	}
	if apps, err := c.GetApplications(ctx); err != nil || len(apps) != 1 || apps[0].ApplicationID != info.ApplicationID {
		t.Fatalf("applications = %+v, %v", apps, err)
	}

	node.SetStatus(id, oakestra.StatusFailed, "Container failed to start: no such image")
	svc, _ = c.GetService(ctx, id)
	if status, detail := svc.CurrentStatus(); status != oakestra.StatusFailed || detail != "Container failed to start: no such image" {
		t.Errorf("status = %q, %q", status, detail)
	}

	if err := c.DeleteService(ctx, id); err != nil {
		t.Fatal(err)
	}
	if err := c.DeleteService(ctx, id); err != nil {
		t.Errorf("deleting a missing service: %v", err)
	}
	if _, err := c.GetService(ctx, id); !errors.Is(err, oakestra.ErrNotFound) {
		t.Errorf("get after delete: %v", err)
	}
	if err := c.DeployInstance(ctx, id); !errors.Is(err, oakestra.ErrNotFound) {
		t.Errorf("deploy after delete: %v", err)
	}
}

func TestP2PServiceWaitsForItsNode(t *testing.T) {
	node, c := p2pNetwork(t, oakestratest.P2PNodeSpec{ID: "uuid-a"})
	ctx := t.Context()
	id, err := c.CreateService(ctx, "openaiapi.ooa", engineService(t, "uuid-b"))
	if err != nil {
		t.Fatal(err)
	}
	svc, err := c.GetService(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if status, _ := svc.CurrentStatus(); status != oakestra.StatusPending || len(svc.InstanceList) != 0 || svc.StatusDetail == "" {
		t.Fatalf("parked service = %+v", svc)
	}
	// The network retries on its own, so deploy leaves a parked service be.
	if err := c.DeployInstance(ctx, id); err != nil {
		t.Fatal(err)
	}
	if n := node.Requests(http.MethodPost, "/api/service/"+id+"/instance"); n != 0 {
		t.Errorf("deploy asked the node for an instance of a parked service")
	}
	node.AddNode(oakestratest.P2PNodeSpec{ID: "uuid-b", Address: "192.168.1.11"})
	svc, _ = c.GetService(ctx, id)
	if inst := svc.LatestInstance(); inst == nil || inst.WorkerID != "uuid-b" {
		t.Fatalf("after the node joined: %+v", svc)
	}
}

func TestP2PErrors(t *testing.T) {
	_, c := p2pNetwork(t, oakestratest.P2PNodeSpec{ID: "uuid-a"})
	ctx := t.Context()

	ms := engineService(t, "uuid-a")
	ms.Constraints[0].Cluster = "edge"
	_, err := c.CreateService(ctx, "openaiapi.ooa", ms)
	// The node answers in plain text; the message must survive.
	if apiErr, ok := errors.AsType[*oakestra.APIError](err); !ok || !errors.Is(err, oakestra.ErrInvalid) || apiErr.Message == "" {
		t.Errorf("wrong cluster: %v", err)
	}
	if _, err := c.CreateService(ctx, "not an id", engineService(t, "uuid-a")); !errors.Is(err, oakestra.ErrNotFound) {
		t.Errorf("malformed application id: %v", err)
	}
	if _, err := c.CreateApplication(ctx, oakestra.Application{ApplicationName: "open-ai", ApplicationNamespace: "ooa"}); !errors.Is(err, oakestra.ErrInvalid) {
		t.Errorf("invalid application name: %v", err)
	}

	gone, err := oakestra.NewP2P(oakestra.P2POptions{Socket: filepath.Join(t.TempDir(), "missing.sock")})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := gone.ListClusters(ctx); !errors.Is(err, oakestra.ErrUnavailable) {
		t.Errorf("missing socket: %v", err)
	}
}
