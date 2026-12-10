package modelcsi

import (
	"context"
	"net"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/container-storage-interface/spec/lib/go/csi"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

const driver = "model.csi.modelpack.org"

// driverServer answers ListVolumes like the driver's external endpoint,
// including its token interceptor.
type driverServer struct {
	csi.UnimplementedControllerServer
	token   string
	entries []*csi.ListVolumesResponse_Entry
	calls   atomic.Int32
}

func (s *driverServer) ListVolumes(context.Context, *csi.ListVolumesRequest) (*csi.ListVolumesResponse, error) {
	s.calls.Add(1)
	return &csi.ListVolumesResponse{Entries: s.entries}, nil
}

func (s *driverServer) auth(ctx context.Context, req any, _ *grpc.UnaryServerInfo, h grpc.UnaryHandler) (any, error) {
	md, ok := metadata.FromIncomingContext(ctx)
	if !ok {
		return nil, status.Error(codes.Unauthenticated, "Missing metadata")
	}
	tokens := md["authorization"]
	if s.token != "" && (len(tokens) == 0 || strings.TrimSpace(tokens[0]) != s.token) {
		return nil, status.Error(codes.Unauthenticated, "Invalid token")
	}
	return h(ctx, req)
}

// serve starts s on a random loopback port and returns the port.
func serve(t *testing.T, s *driverServer) int {
	t.Helper()
	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := grpc.NewServer(grpc.UnaryInterceptor(s.auth))
	csi.RegisterControllerServer(srv, s)
	go func() { _ = srv.Serve(lis) }()
	t.Cleanup(srv.Stop)
	return tcpPort(t, lis)
}

func tcpPort(t *testing.T, lis net.Listener) int {
	t.Helper()
	addr, ok := lis.Addr().(*net.TCPAddr)
	if !ok {
		t.Fatalf("listener address %T", lis.Addr())
	}
	return addr.Port
}

func entry(id, state, progress string) *csi.ListVolumesResponse_Entry {
	return &csi.ListVolumesResponse_Entry{Volume: &csi.Volume{VolumeId: id, VolumeContext: map[string]string{
		driver + "/reference":       "registry.example/" + id + ":1",
		driver + "/status/state":    state,
		driver + "/status/progress": progress,
	}}}
}

func newClient(t *testing.T, port int, token string) *Client {
	t.Helper()
	c, err := New(Options{Driver: driver, Port: port, Token: token, Timeout: 2 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	return c
}

func TestVolumes(t *testing.T) {
	s := &driverServer{entries: []*csi.ListVolumesResponse_Entry{
		entry("dep_a", "PULLING", `{"total":4,"finished":1,"total_bytes":1000,"downloaded_bytes":250,"items":[{"digest":"sha256:x"}]}`),
		entry("dep_b", "MOUNTED", `{"total":4,"finished":4,"total_bytes":1000,"downloaded_bytes":1000,"items":[]}`),
		entry("dep_c", "PULLING", `{not json`),
		entry("dep_d", "SOMETHING_NEW", `{}`),
		entry("dep_e", "PULL_TIMEOUT", `{}`),
		entry("dep_f", "PULL_SUCCEEDED", `{"total":0,"finished":0,"total_bytes":0,"downloaded_bytes":0}`),
		{Volume: &csi.Volume{}}, // no id: skipped
	}}
	c := newClient(t, serve(t, s), "")
	got, err := c.Volumes(t.Context(), "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]Pull{
		"dep_a": {State: StatePulling, RawState: "PULLING", Reference: "registry.example/dep_a:1",
			DownloadedBytes: 250, TotalBytes: 1000, LayersDone: 1, LayersTotal: 4},
		"dep_b": {State: StateDone, RawState: "MOUNTED", Reference: "registry.example/dep_b:1",
			DownloadedBytes: 1000, TotalBytes: 1000, LayersDone: 4, LayersTotal: 4},
		"dep_c": {State: StatePulling, RawState: "PULLING", Reference: "registry.example/dep_c:1"},
		"dep_d": {State: StateOther, RawState: "SOMETHING_NEW", Reference: "registry.example/dep_d:1"},
		"dep_e": {State: StateFailed, RawState: "PULL_TIMEOUT", Reference: "registry.example/dep_e:1"},
		"dep_f": {State: StateDone, RawState: "PULL_SUCCEEDED", Reference: "registry.example/dep_f:1"},
	}
	if len(got) != len(want) {
		t.Fatalf("got %d volumes, want %d: %+v", len(got), len(want), got)
	}
	for id, w := range want {
		if got[id] != w {
			t.Errorf("%s = %+v, want %+v", id, got[id], w)
		}
	}

	// The connection is reused.
	if _, err := c.Volumes(t.Context(), "127.0.0.1"); err != nil {
		t.Fatal(err)
	}
	if n := len(c.conns); n != 1 {
		t.Errorf("connections = %d, want 1", n)
	}
}

func TestVolumesToken(t *testing.T) {
	s := &driverServer{token: "s3cret", entries: []*csi.ListVolumesResponse_Entry{entry("dep_a", "PULLING", `{}`)}}
	port := serve(t, s)

	if got, err := newClient(t, port, "s3cret").Volumes(t.Context(), "127.0.0.1"); err != nil || len(got) != 1 {
		t.Fatalf("with the token: %v, %v", got, err)
	}
	for _, token := range []string{"", "wrong"} {
		_, err := newClient(t, port, token).Volumes(t.Context(), "127.0.0.1")
		if status.Code(err) != codes.Unauthenticated {
			t.Errorf("token %q: err = %v, want Unauthenticated", token, err)
		}
	}
}

func TestVolumesUnreachable(t *testing.T) {
	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := tcpPort(t, lis)
	_ = lis.Close()
	c := newClient(t, port, "")
	start := time.Now()
	if _, err := c.Volumes(t.Context(), "127.0.0.1"); err == nil {
		t.Fatal("no error from a closed port")
	}
	if d := time.Since(start); d > 3*time.Second {
		t.Errorf("took %s, want within the timeout", d)
	}
}

func TestIdleConnectionsClose(t *testing.T) {
	s := &driverServer{}
	port := serve(t, s)
	now := time.Unix(1_800_000_000, 0)
	c, err := New(Options{Driver: driver, Port: port, IdleAfter: time.Minute, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	if _, err := c.Volumes(t.Context(), "127.0.0.1"); err != nil {
		t.Fatal(err)
	}
	now = now.Add(2 * time.Minute)
	if _, err := c.Volumes(t.Context(), "localhost"); err != nil {
		t.Fatal(err)
	}
	if _, ok := c.conns[net.JoinHostPort("127.0.0.1", strconv.Itoa(port))]; ok || len(c.conns) != 1 {
		t.Errorf("connections = %v, want only localhost's", c.conns)
	}
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Volumes(t.Context(), "localhost"); err == nil {
		t.Error("Volumes after Close succeeded")
	}
}

func TestPullContinues(t *testing.T) {
	const deadline = "volume dep_x (model.csi.modelpack.org): NodePublishVolume: rpc error: code = DeadlineExceeded desc = context deadline exceeded"
	const aborted = "volume dep_x (model.csi.modelpack.org): NodePublishVolume: rpc error: code = Aborted desc = model pull still in progress: r:1: context deadline exceeded"
	for _, tc := range []struct {
		detail string
		async  bool
		want   bool
	}{
		{aborted, false, true},
		{aborted, true, true},
		{deadline, true, true},
		{deadline, false, false},
		{"Container exited with code 1", true, false},
		{"NodePublishVolume: rpc error: code = Internal desc = pull failed", true, false},
	} {
		if got := PullContinues(tc.detail, tc.async); got != tc.want {
			t.Errorf("PullContinues(%q, %v) = %v, want %v", tc.detail, tc.async, got, tc.want)
		}
	}
}

func TestKeys(t *testing.T) {
	if AsyncMountKey(driver) != driver+"/async-mount" || StateKey(driver) != driver+"/status/state" ||
		ProgressKey(driver) != driver+"/status/progress" {
		t.Error("key names drifted from the driver's")
	}
}
