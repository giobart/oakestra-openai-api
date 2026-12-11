package main

import (
	"log/slog"
	"net"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/modelcsi"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra/oakestratest"
)

// The fake status endpoint speaks the driver's wire format: the real
// client reads a pulling volume during INSTANTIATION and a mounted one once
// the instance runs, and the token is enforced.
func TestCSIStatusEndpoint(t *testing.T) {
	f, err := parseFlags([]string{"-stage-delay=0"}, noEnv)
	if err != nil {
		t.Fatal(err)
	}
	logger := slog.New(slog.DiscardHandler)
	fake, closeEngines, err := newFake(f, logger)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(closeEngines)
	srv := httptest.NewServer(handler(fake, f, logger))
	t.Cleanup(srv.Close)
	client, err := oakestra.New(oakestratest.ClientOptions(srv.URL, "ooa", "pw"))
	if err != nil {
		t.Fatal(err)
	}
	s := &stack{srv: srv, client: client}
	port := freePort(t)
	svc := s.deploy(t, "node1", port)
	volID := "d_" + strconv.Itoa(port)

	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr, ok := lis.Addr().(*net.TCPAddr)
	if !ok {
		t.Fatalf("listener address %T", lis.Addr())
	}
	var now atomic.Int64
	status := &csiStatus{fake: fake, stage: 10 * time.Second, token: "tok", now: func() time.Time { return time.Unix(0, now.Load()) }}
	go func() { _ = serveCSIStatus(t.Context(), lis, status, logger) }()
	c, err := modelcsi.New(modelcsi.Options{Driver: oakestra.ModelpackCSIDriver, Port: addr.Port, Token: "tok"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })

	vols, err := c.Volumes(t.Context(), "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	if p := vols[volID]; p.State != modelcsi.StateDone || p.RawState != "MOUNTED" || p.TotalBytes != fakeModelBytes {
		t.Fatalf("running instance's volume = %+v", p)
	}

	if err := fake.SetInstanceStatus(svc.ID, oakestra.StatusInstantiation, ""); err != nil {
		t.Fatal(err)
	}
	view, _ := fake.Service(svc.ID)
	since := view.LatestInstance().LastModified.Time
	now.Store(since.Add(500 * time.Millisecond).UnixNano())
	vols, err = c.Volumes(t.Context(), "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	if p := vols[volID]; p.State != modelcsi.StatePulling || p.TotalBytes != 0 || p.LayersTotal != fakeModelLayers {
		t.Fatalf("volume before the size is known = %+v", p)
	}
	now.Store(since.Add(5 * time.Second).UnixNano())
	vols, _ = c.Volumes(t.Context(), "127.0.0.1")
	if p := vols[volID]; p.State != modelcsi.StatePulling || p.TotalBytes != fakeModelBytes || p.DownloadedBytes != fakeModelBytes/2 ||
		p.LayersDone != 2 {
		t.Fatalf("volume halfway = %+v", p)
	}

	if err := fake.SetInstanceStatus(svc.ID, oakestra.StatusFailed, "boom"); err != nil {
		t.Fatal(err)
	}
	if vols, _ = c.Volumes(t.Context(), "127.0.0.1"); len(vols) != 0 {
		t.Errorf("volumes of a failed instance = %+v", vols)
	}

	bad, err := modelcsi.New(modelcsi.Options{Driver: oakestra.ModelpackCSIDriver, Port: addr.Port})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = bad.Close() })
	if _, err := bad.Volumes(t.Context(), "127.0.0.1"); err == nil {
		t.Error("a call without the token was answered")
	}
}
