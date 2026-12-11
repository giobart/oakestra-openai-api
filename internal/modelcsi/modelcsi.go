package modelcsi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/container-storage-interface/spec/lib/go/csi"
	"google.golang.org/grpc"
	"google.golang.org/grpc/backoff"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
)

// PullInProgressMarker starts the message the driver answers a publish with
// when an async mount's caller gave up before the pull finished.
const PullInProgressMarker = "model pull still in progress"

// AsyncMountKey is the volume attribute that turns on async mounts.
func AsyncMountKey(driver string) string { return driver + "/async-mount" }

// StateKey is the volume_context key of a ListVolumes entry that carries
// the pull state.
func StateKey(driver string) string { return driver + "/status/state" }

// ProgressKey is the volume_context key that carries the progress JSON.
func ProgressKey(driver string) string { return driver + "/status/progress" }

// PullContinues reports whether a failed publish, described by detail (the
// instance's status_detail), left the driver pulling in the background. The
// marker says so outright. A publish that ran into the node engine's own
// deadline says so too when the volume asked for an async mount, since the
// driver detaches the pull when its side of the call ends either way.
func PullContinues(detail string, asyncMount bool) bool {
	if strings.Contains(detail, PullInProgressMarker) {
		return true
	}
	return asyncMount && strings.Contains(detail, "NodePublishVolume") &&
		(strings.Contains(detail, "DeadlineExceeded") || strings.Contains(detail, "context deadline exceeded"))
}

// State is a pull state, normalised from the driver's.
type State string

// Pull states. Everything the driver reports that is not pulling, done or
// failed (UMOUNTED, or a state a newer driver adds) is StateOther.
const (
	StatePulling State = "pulling"
	StateDone    State = "done"
	StateFailed  State = "failed"
	StateOther   State = "other"
)

func normalise(s string) State {
	switch s {
	case "PULLING":
		return StatePulling
	case "PULL_SUCCEEDED", "MOUNTED":
		return StateDone
	case "PULL_FAILED", "PULL_TIMEOUT", "PULL_CANCELED":
		return StateFailed
	}
	return StateOther
}

// Pull is what the driver reports for one volume.
type Pull struct {
	State State
	// RawState is the driver's state as sent.
	RawState  string
	Reference string
	// TotalBytes is 0 while the manifest is not known yet. DownloadedBytes
	// is sampled from disk and may briefly exceed it.
	DownloadedBytes, TotalBytes int64
	LayersDone, LayersTotal     int
}

// Options configure a Client.
type Options struct {
	// Driver is the driver's name, the prefix of its volume_context keys.
	Driver string
	// Port is the driver's external_csi_endpoint port on every node.
	Port int
	// Token is the driver's external_csi_authorization; empty sends none.
	Token string
	// Timeout bounds one ListVolumes call, connecting included. Default 3s.
	Timeout time.Duration
	// IdleAfter closes a node's connection when it was not used for that
	// long, so nodes that left do not keep one open. Default 10 minutes.
	IdleAfter time.Duration
	// Now is the clock for IdleAfter; time.Now when nil.
	Now func() time.Time
}

// Client lists the volumes of the driver on any node. It is safe for
// concurrent use.
type Client struct {
	opts Options

	mu     sync.Mutex
	conns  map[string]*conn
	closed bool
}

type conn struct {
	cc       *grpc.ClientConn
	lastUsed time.Time
}

// New returns a Client. It does not connect anywhere yet.
func New(opts Options) (*Client, error) {
	if opts.Driver == "" {
		return nil, errors.New("modelcsi: Driver is required")
	}
	if opts.Port <= 0 || opts.Port > 65535 {
		return nil, fmt.Errorf("modelcsi: port %d is not a port", opts.Port)
	}
	if opts.Timeout <= 0 {
		opts.Timeout = 3 * time.Second
	}
	if opts.IdleAfter <= 0 {
		opts.IdleAfter = 10 * time.Minute
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	return &Client{opts: opts, conns: make(map[string]*conn)}, nil
}

// Volumes lists the volumes the driver on host knows, keyed by volume id.
func (c *Client) Volumes(ctx context.Context, host string) (map[string]Pull, error) {
	cc, err := c.conn(host)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, c.opts.Timeout)
	defer cancel()
	// The driver refuses a call without metadata even when it checks no
	// token, so there is always at least the client pair.
	md := metadata.Pairs("x-client", "oakestra-openai-api")
	if c.opts.Token != "" {
		md.Set("authorization", c.opts.Token)
	}
	ctx = metadata.NewOutgoingContext(ctx, md)
	resp, err := csi.NewControllerClient(cc).ListVolumes(ctx, &csi.ListVolumesRequest{})
	if err != nil {
		return nil, fmt.Errorf("modelcsi: list volumes on %s: %w", host, err)
	}
	return c.parse(resp.GetEntries()), nil
}

func (c *Client) parse(entries []*csi.ListVolumesResponse_Entry) map[string]Pull {
	stateKey, progressKey := StateKey(c.opts.Driver), ProgressKey(c.opts.Driver)
	refKey := c.opts.Driver + "/reference"
	out := make(map[string]Pull, len(entries))
	for _, e := range entries {
		v := e.GetVolume()
		if v.GetVolumeId() == "" {
			continue
		}
		vc := v.GetVolumeContext()
		p := Pull{RawState: vc[stateKey], Reference: vc[refKey]}
		p.State = normalise(p.RawState)
		var prog struct {
			Total           int   `json:"total"`
			Finished        int   `json:"finished"`
			TotalBytes      int64 `json:"total_bytes"`
			DownloadedBytes int64 `json:"downloaded_bytes"`
		}
		// An unreadable progress costs this volume its numbers, not its
		// state, and never the other volumes.
		if s := vc[progressKey]; s != "" && json.Unmarshal([]byte(s), &prog) == nil {
			p.LayersTotal, p.LayersDone = max(prog.Total, 0), max(prog.Finished, 0)
			p.TotalBytes, p.DownloadedBytes = max(prog.TotalBytes, 0), max(prog.DownloadedBytes, 0)
		}
		out[v.GetVolumeId()] = p
	}
	return out
}

// conn returns the connection to host's driver, dialling lazily, and closes
// the connections that went idle.
func (c *Client) conn(host string) (*grpc.ClientConn, error) {
	addr := net.JoinHostPort(host, strconv.Itoa(c.opts.Port))
	now := c.opts.Now()
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil, errors.New("modelcsi: client is closed")
	}
	for a, cn := range c.conns {
		if a != addr && now.Sub(cn.lastUsed) > c.opts.IdleAfter {
			_ = cn.cc.Close()
			delete(c.conns, a)
		}
	}
	if cn, ok := c.conns[addr]; ok {
		cn.lastUsed = now
		return cn.cc, nil
	}
	// passthrough hands the address to the dialer as is, which resolves
	// names per connection attempt like net.Dial; the default dns resolver
	// would add its own re-resolution backoff on top of the call timeout.
	// gRPC backs off up to two minutes between reconnects by default, which
	// would keep a node that came back dark for that long.
	bo := backoff.DefaultConfig
	bo.MaxDelay = 15 * time.Second
	cc, err := grpc.NewClient("passthrough:///"+addr,
		grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithConnectParams(grpc.ConnectParams{Backoff: bo, MinConnectTimeout: c.opts.Timeout}))
	if err != nil {
		return nil, fmt.Errorf("modelcsi: connect %s: %w", addr, err)
	}
	c.conns[addr] = &conn{cc: cc, lastUsed: now}
	return cc, nil
}

// Close closes every connection. Volumes fails afterwards.
func (c *Client) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closed = true
	var errs []error
	for a, cn := range c.conns {
		errs = append(errs, cn.cc.Close())
		delete(c.conns, a)
	}
	return errors.Join(errs...)
}
