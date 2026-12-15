package deploy

import (
	"context"
	"encoding/json"
	"maps"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/config"
	"github.com/robertjndw/oakestra-openai-api/internal/modelcsi"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra/oakestratest"
)

// fakePulls stands in for the CSI drivers of the nodes, keyed by node IP.
type fakePulls struct {
	mu    sync.Mutex
	vols  map[string]map[string]modelcsi.Pull
	block map[string]bool
	calls map[string]int
}

func newFakePulls() *fakePulls {
	return &fakePulls{vols: map[string]map[string]modelcsi.Pull{}, block: map[string]bool{}, calls: map[string]int{}}
}

func (f *fakePulls) Volumes(ctx context.Context, host string) (map[string]modelcsi.Pull, error) {
	f.mu.Lock()
	f.calls[host]++
	block := f.block[host]
	vols := maps.Clone(f.vols[host])
	f.mu.Unlock()
	if block {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	return vols, nil
}

func (f *fakePulls) set(host, id string, p modelcsi.Pull) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.vols[host] == nil {
		f.vols[host] = map[string]modelcsi.Pull{}
	}
	f.vols[host][id] = p
}

func (f *fakePulls) callsTo(host string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls[host]
}

func withStatusPort(c *config.Config) { c.ModelCSIStatusPort = 9100 }

func pulling(done, total int64) modelcsi.Pull {
	return modelcsi.Pull{State: modelcsi.StatePulling, RawState: "PULLING", DownloadedBytes: done, TotalBytes: total,
		LayersDone: 1, LayersTotal: 4}
}

func (h *harness) pullOf(id string) *Pull {
	h.t.Helper()
	d, err := h.m.GetDeployment(h.t.Context(), id)
	if err != nil {
		h.t.Fatal(err)
	}
	return d.Pull
}

// The node engine's status_detail when its publish deadline beat the
// driver's answer, which is the usual case.
func publishDeadline(id string) string {
	return "volume " + id + " (model.csi.modelpack.org): NodePublishVolume: rpc error: code = DeadlineExceeded desc = context deadline exceeded"
}

// failWith fails d's instance in Oakestra and lets the loop see it.
func (h *harness) failWith(id, detail string) {
	h.t.Helper()
	if err := h.fake.SetInstanceStatus(h.row(id).serviceID, oakestra.StatusFailed, detail); err != nil {
		h.t.Fatal(err)
	}
	h.tick()
	h.wantState(id, StateFailed)
}

func TestPullProgressWhileDownloading(t *testing.T) {
	h := newHarness(t, withStatusPort)
	d := h.downloading(h.model("qwen"))
	if p := h.pullOf(d.ID); p != nil {
		t.Fatalf("pull before the driver knows the volume = %+v", p)
	}

	h.pulls.set("127.0.0.1", d.ID, pulling(250, 1000))
	h.tick()
	want := Pull{State: PullPulling, DownloadedBytes: 250, TotalBytes: 1000, LayersDone: 1, LayersTotal: 4}
	if p := h.pullOf(d.ID); p == nil || *p != want {
		t.Fatalf("pull = %+v, want %+v", p, want)
	}
	ds, err := h.m.ListDeployments(t.Context())
	if err != nil || len(ds) != 1 || ds[0].Pull == nil || *ds[0].Pull != want {
		t.Fatalf("listed = %+v, %v", ds, err)
	}
	b, _ := json.Marshal(ds[0])
	if !strings.Contains(string(b), `"pull":{"state":"pulling","downloaded_bytes":250,"total_bytes":1000,"layers_done":1,"layers_total":4}`) {
		t.Errorf("JSON = %s", b)
	}

	// The sampled byte count can run ahead of the total; it is clamped.
	h.pulls.set("127.0.0.1", d.ID, pulling(1200, 1000))
	h.tick()
	if p := h.pullOf(d.ID); p == nil || p.DownloadedBytes != 1000 {
		t.Errorf("pull = %+v, want downloaded clamped to 1000", p)
	}
	// A size not known yet stays 0 and nothing is clamped.
	h.pulls.set("127.0.0.1", d.ID, pulling(300, 0))
	h.tick()
	if p := h.pullOf(d.ID); p == nil || p.DownloadedBytes != 300 || p.TotalBytes != 0 {
		t.Errorf("pull = %+v", p)
	}
	// A state that is neither pulling nor done shows nothing.
	h.pulls.set("127.0.0.1", d.ID, modelcsi.Pull{State: modelcsi.StateOther, RawState: "UMOUNTED"})
	h.tick()
	if p := h.pullOf(d.ID); p != nil {
		t.Errorf("pull for UMOUNTED = %+v", p)
	}

	h.pulls.set("127.0.0.1", d.ID, modelcsi.Pull{State: modelcsi.StateDone, RawState: "MOUNTED", DownloadedBytes: 1000, TotalBytes: 1000})
	h.hold(d.ID, oakestra.StatusRunning)
	h.tick()
	h.wantState(d.ID, StateStarting)
	if p := h.pullOf(d.ID); p != nil {
		t.Errorf("pull after the engine started = %+v", p)
	}
	calls := h.pulls.callsTo("127.0.0.1")
	h.tick()
	if got := h.pulls.callsTo("127.0.0.1"); got != calls {
		t.Errorf("a starting row was polled: %d calls, had %d", got, calls)
	}
	b, _ = json.Marshal(h.row(d.ID).Deployment)
	if strings.Contains(string(b), `"pull"`) {
		t.Errorf("JSON without a pull = %s", b)
	}
}

func TestPullPollingOffWithoutPort(t *testing.T) {
	h := newHarness(t, nil)
	d := h.downloading(h.model("qwen"))
	h.pulls.set("127.0.0.1", d.ID, pulling(250, 1000))
	h.tick()
	if n := h.pulls.callsTo("127.0.0.1"); n != 0 {
		t.Errorf("calls = %d with no status port", n)
	}
	if p := h.pullOf(d.ID); p != nil {
		t.Errorf("pull = %+v", p)
	}
}

// One ListVolumes per node address and tick, however many deployments it
// has; a node that does not answer costs the others nothing but time,
// bounded by the poll timeout.
func TestPullOneCallPerNodeAndSlowNodes(t *testing.T) {
	h := newHarness(t, withStatusPort)
	h.m.pullTimeout = 200 * time.Millisecond
	h.addNode("c1", oakestratest.NodeSpec{Name: "n2", IP: "10.0.0.2"})
	h.addNode("c1", oakestratest.NodeSpec{Name: "n3", IP: "10.0.0.3"})
	a := h.deploy(h.model("qwen"), "c1", "n1")
	b := h.deploy(h.model("llama"), "c1", "n1")
	c := h.deploy(h.model("gemma"), "c1", "n2")
	x := h.deploy(h.model("mistral"), "c1", "n3")
	ids := []string{a.ID, b.ID, c.ID, x.ID}
	h.tick()
	for _, id := range ids {
		h.hold(id, oakestra.StatusInstantiation)
	}
	h.pulls.set("127.0.0.1", a.ID, pulling(1, 10))
	h.pulls.set("127.0.0.1", b.ID, pulling(2, 10))
	h.pulls.set("10.0.0.2", c.ID, pulling(3, 10))
	h.pulls.set("10.0.0.3", x.ID, pulling(4, 10))
	h.pulls.mu.Lock()
	h.pulls.block["10.0.0.3"] = true
	h.pulls.mu.Unlock()

	start := time.Now()
	h.tick()
	if d := time.Since(start); d > 2*time.Second {
		t.Errorf("tick took %s with one silent node", d)
	}
	for host, want := range map[string]int{"127.0.0.1": 1, "10.0.0.2": 1, "10.0.0.3": 1} {
		if got := h.pulls.callsTo(host); got != want {
			t.Errorf("calls to %s = %d, want %d", host, got, want)
		}
	}
	for id, want := range map[string]int64{a.ID: 1, b.ID: 2, c.ID: 3} {
		if p := h.pullOf(id); p == nil || p.DownloadedBytes != want {
			t.Errorf("pull of %s = %+v, want %d bytes", id, p, want)
		}
	}
	if p := h.pullOf(x.ID); p != nil {
		t.Errorf("pull from the silent node = %+v", p)
	}
}

// A publish that ran out of the node engine's time with async mount on
// fails the deployment, but the node keeps downloading: the stored error
// says so and the loop keeps polling until the download ends, then stops.
// Nothing is retried.
func TestFailedWithBackgroundPull(t *testing.T) {
	h := newHarness(t, withStatusPort)
	d := h.downloading(h.model("qwen"))
	services := len(h.fake.Services())
	h.pulls.set("127.0.0.1", d.ID, pulling(100, 1000))
	h.failWith(d.ID, publishDeadline(d.ID))

	r := h.row(d.ID)
	for _, want := range []string{"in the background", modelcsi.PullInProgressMarker, "Retry continues", publishDeadline(d.ID)} {
		if !strings.Contains(r.Error, want) {
			t.Errorf("error %q lacks %q", r.Error, want)
		}
	}
	if p := h.pullOf(d.ID); p == nil || p.State != PullPulling || p.DownloadedBytes != 100 {
		t.Fatalf("pull right after failing = %+v", p)
	}

	h.pulls.set("127.0.0.1", d.ID, pulling(600, 1000))
	h.tick()
	if p := h.pullOf(d.ID); p == nil || p.DownloadedBytes != 600 {
		t.Fatalf("pull = %+v, want 600 bytes", p)
	}

	h.pulls.set("127.0.0.1", d.ID, modelcsi.Pull{State: modelcsi.StateDone, RawState: "PULL_SUCCEEDED", DownloadedBytes: 1000, TotalBytes: 1000})
	h.tick()
	if p := h.pullOf(d.ID); p == nil || p.State != PullDone || p.DownloadedBytes != 1000 {
		t.Fatalf("pull once done = %+v", p)
	}
	calls := h.pulls.callsTo("127.0.0.1")
	h.tick()
	h.tick()
	if got := h.pulls.callsTo("127.0.0.1"); got != calls {
		t.Errorf("polled on after the download ended: %d calls, had %d", got, calls)
	}
	if p := h.pullOf(d.ID); p == nil || p.State != PullDone {
		t.Errorf("pull after polling stopped = %+v, want done kept", p)
	}
	h.wantState(d.ID, StateFailed)
	if n := len(h.fake.Services()); n != services {
		t.Errorf("services = %d, want %d: nothing is retried automatically", n, services)
	}

	// Retry starts over with a clean slate, pull included.
	if _, err := h.m.RetryDeployment(t.Context(), d.ID); err != nil {
		t.Fatal(err)
	}
	if p := h.pullOf(d.ID); p != nil {
		t.Errorf("pull after Retry = %+v", p)
	}
	if !h.m.pullRunning(d.ID) {
		t.Error("Retry kept the settled answer")
	}
}

func TestFailedBackgroundPullVolumeGone(t *testing.T) {
	h := newHarness(t, withStatusPort)
	d := h.downloading(h.model("qwen"))
	h.failWith(d.ID, publishDeadline(d.ID))
	if p := h.pullOf(d.ID); p != nil {
		t.Errorf("pull without a volume = %+v", p)
	}
	calls := h.pulls.callsTo("127.0.0.1")
	h.tick()
	if got := h.pulls.callsTo("127.0.0.1"); got != calls {
		t.Errorf("a gone volume was polled again: %d calls, had %d", got, calls)
	}
}

// An unreachable driver is no answer: the row is polled again next tick.
func TestFailedBackgroundPullNodeUnreachable(t *testing.T) {
	h := newHarness(t, withStatusPort)
	h.m.pullTimeout = 50 * time.Millisecond
	d := h.downloading(h.model("qwen"))
	h.pulls.mu.Lock()
	h.pulls.block["127.0.0.1"] = true
	h.pulls.mu.Unlock()
	h.failWith(d.ID, publishDeadline(d.ID))
	calls := h.pulls.callsTo("127.0.0.1")
	h.tick()
	if got := h.pulls.callsTo("127.0.0.1"); got != calls+1 {
		t.Errorf("calls = %d, want %d", got, calls+1)
	}
}

func TestFailureWording(t *testing.T) {
	aborted := func(id string) string {
		return "volume " + id + " (model.csi.modelpack.org): NodePublishVolume: rpc error: code = Aborted desc = " +
			modelcsi.PullInProgressMarker + ": registry.example/qwen:1: context deadline exceeded"
	}
	for _, tc := range []struct {
		name       string
		async      bool
		detail     func(id string) string
		background bool
	}{
		{"deadline with async mount", true, publishDeadline, true},
		{"driver's answer with async mount", true, aborted, true},
		// The marker only comes from an async mount, whatever the setting is now.
		{"driver's answer, async mount since turned off", false, aborted, true},
		{"deadline without async mount", false, publishDeadline, false},
		{"other failure", true, func(string) string { return "Container exited with code 1" }, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t, func(c *config.Config) {
				c.ModelCSIAsyncMount = tc.async
				c.ModelCSIStatusPort = 9100
			})
			d := h.downloading(h.model("qwen"))
			detail := tc.detail(d.ID)
			h.pulls.set("127.0.0.1", d.ID, pulling(1, 10))
			h.failWith(d.ID, detail)
			r := h.row(d.ID)
			if got := backgroundPull(r.Error); got != tc.background {
				t.Errorf("background pull = %v, want %v; error %q", got, tc.background, r.Error)
			}
			if !tc.background && r.Error != oakestra.StatusFailed+": "+detail {
				t.Errorf("error = %q, want the raw reason", r.Error)
			}
			polledBefore := h.pulls.callsTo("127.0.0.1")
			h.tick()
			if polled := h.pulls.callsTo("127.0.0.1") > polledBefore; polled != tc.background {
				t.Errorf("polled = %v, want %v", polled, tc.background)
			}
		})
	}
}

func TestDeleteFailedWithBackgroundPullDrainsNode(t *testing.T) {
	h := newHarness(t, withStatusPort)
	mod := h.model("qwen")
	d := h.downloading(mod)
	h.pulls.set("127.0.0.1", d.ID, pulling(100, 1000))
	h.failWith(d.ID, publishDeadline(d.ID))
	if err := h.m.DeleteDeployment(t.Context(), d.ID); err != nil {
		t.Fatal(err)
	}
	if p := h.pullOf(d.ID); p != nil {
		t.Errorf("pull of a deleting row = %+v", p)
	}
	h.tick()
	_, err := h.m.CreateDeployment(t.Context(), mod.ID, "c1", "n1")
	assertStatus(t, err, http.StatusConflict)
}

func TestDeleteFailedAfterBackgroundPullEndedLeavesNoDrain(t *testing.T) {
	h := newHarness(t, withStatusPort)
	mod := h.model("qwen")
	d := h.downloading(mod)
	h.pulls.set("127.0.0.1", d.ID, modelcsi.Pull{State: modelcsi.StateDone, RawState: "PULL_SUCCEEDED"})
	h.failWith(d.ID, publishDeadline(d.ID))
	if h.m.pullRunning(d.ID) {
		t.Fatal("the loop did not learn that the download ended")
	}
	if err := h.m.DeleteDeployment(t.Context(), d.ID); err != nil {
		t.Fatal(err)
	}
	h.tick()
	h.deploy(mod, "c1", "n1")
}

func TestAsyncMountKeyInSLA(t *testing.T) {
	for _, async := range []bool{true, false} {
		h := newHarness(t, func(c *config.Config) { c.ModelCSIAsyncMount = async })
		h.deploy(h.model("qwen"), "c1", "n1")
		h.tick()
		svcs := h.fake.Services()
		if len(svcs) != 1 || len(svcs[0].SLA.Volumes) != 1 {
			t.Fatalf("services = %+v", svcs)
		}
		v, ok := svcs[0].SLA.Volumes[0].Config[oakestra.ModelpackCSIDriver+"/async-mount"]
		if ok != async || (async && v != "true") {
			t.Errorf("async mount %v: volume config = %v", async, svcs[0].SLA.Volumes[0].Config)
		}
	}
}

// The node engine cannot cancel a mount, so a deployment that ran into the
// schedule timeout while downloading keeps its progress; one that timed out
// before reaching the node has no download to show.
func TestScheduleTimeoutWhileDownloadingKeepsProgress(t *testing.T) {
	h := newHarness(t, withStatusPort)
	d := h.downloading(h.model("qwen"))
	h.pulls.set("127.0.0.1", d.ID, pulling(100, 1000))
	h.advance(h.cfg.ScheduleTimeout + time.Second)
	h.tick()

	r := h.wantState(d.ID, StateFailed)
	if !strings.Contains(r.Error, "within") || !backgroundPull(r.Error) {
		t.Errorf("error = %q, want the timeout with the download note", r.Error)
	}
	h.pulls.set("127.0.0.1", d.ID, pulling(400, 1000))
	h.tick()
	if p := h.pullOf(d.ID); p == nil || p.DownloadedBytes != 400 {
		t.Errorf("pull after the timeout = %+v, want 400 bytes", p)
	}
}
