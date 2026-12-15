package deploy

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/modelcsi"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra/oakestratest"
	"github.com/robertjndw/oakestra-openai-api/internal/store"
)

// hold sets the Oakestra status of d's instance, so the fake, which runs
// instances at once, stands still in one of the node's steps.
func (h *harness) hold(id, status string) {
	h.t.Helper()
	if err := h.fake.SetInstanceStatus(h.row(id).serviceID, status, ""); err != nil {
		h.t.Fatal(err)
	}
}

func (h *harness) wantPhase(id string, want Phase, since time.Time) {
	h.t.Helper()
	r := h.row(id)
	wantSince := int64(0)
	if want != PhaseNone {
		wantSince = store.Millis(since)
	}
	if r.Phase != want || r.PhaseSince != wantSince {
		h.t.Fatalf("deployment %s (state %s) phase = %q since %d, want %q since %d",
			id, r.State, r.Phase, r.PhaseSince, want, wantSince)
	}
}

// downloading walks a new deployment of mod on c1/n1 to the downloading
// phase.
func (h *harness) downloading(mod Model) Deployment {
	h.t.Helper()
	d := h.deploy(mod, "c1", "n1")
	h.tick()
	h.hold(d.ID, oakestra.StatusInstantiation)
	h.tick()
	h.wantState(d.ID, StateScheduling)
	if p := h.row(d.ID).Phase; p != PhaseDownloading {
		h.t.Fatalf("phase = %q, want downloading", p)
	}
	return d
}

func TestPhaseProgression(t *testing.T) {
	h := newHarness(t, nil)
	t0 := h.now()
	d := h.deploy(h.model("qwen"), "c1", "n1")
	if d.Phase != PhaseCreating || d.PhaseSince != store.Millis(t0) {
		t.Fatalf("created with phase %q since %d", d.Phase, d.PhaseSince)
	}
	h.wantPhase(d.ID, PhaseCreating, t0)

	h.advance(time.Second)
	h.tick()
	h.wantState(d.ID, StateScheduling)
	h.wantPhase(d.ID, PhasePlacing, h.now())

	// The fake ran the instance already; step it back through the node.
	h.hold(d.ID, oakestra.StatusNodeScheduled)
	h.advance(time.Second)
	sending := h.now()
	h.tick()
	h.wantPhase(d.ID, PhaseSending, sending)
	h.advance(time.Second)
	h.tick()
	h.wantPhase(d.ID, PhaseSending, sending) // unchanged phase keeps its start

	for _, st := range []string{oakestra.StatusInstantiation, oakestra.StatusCreating, oakestra.StatusCreated} {
		h.hold(d.ID, st)
		h.tick()
		h.wantPhase(d.ID, PhaseDownloading, h.now())
	}

	b, _ := json.Marshal(h.row(d.ID).Deployment)
	if !strings.Contains(string(b), `"phase":"downloading"`) || !strings.Contains(string(b), `"phase_since":`) {
		t.Errorf("deployment JSON = %s", b)
	}

	h.hold(d.ID, oakestra.StatusRunning)
	h.advance(time.Second)
	h.tick()
	h.wantState(d.ID, StateStarting)
	h.wantPhase(d.ID, PhaseLoading, h.now())
	h.tick()
	h.wantState(d.ID, StateReady)
	h.wantPhase(d.ID, PhaseNone, time.Time{})

	if err := h.m.DeleteDeployment(t.Context(), d.ID); err != nil {
		t.Fatal(err)
	}
	h.wantPhase(d.ID, PhaseStopping, h.now())
}

func TestFailedAndRetriedPhases(t *testing.T) {
	h := newHarness(t, nil)
	d := h.deploy(h.model("qwen"), "c1", "n1")
	h.tick()
	h.hold(d.ID, oakestra.StatusFailed)
	h.tick()
	h.wantState(d.ID, StateFailed)
	h.wantPhase(d.ID, PhaseNone, time.Time{})
	h.advance(time.Second)
	if _, err := h.m.RetryDeployment(t.Context(), d.ID); err != nil {
		t.Fatal(err)
	}
	h.wantPhase(d.ID, PhaseCreating, h.now())
}

func TestDeleteWhileDownloadingDrainsNode(t *testing.T) {
	h := newHarness(t, nil)
	h.addNode("c1", oakestratest.NodeSpec{Name: "n2"})
	ctx := t.Context()
	mod := h.model("qwen")
	d := h.downloading(mod)

	deletedAt := h.now()
	if err := h.m.DeleteDeployment(ctx, d.ID); err != nil {
		t.Fatal(err)
	}
	h.tick()
	if !h.gone(d.ID) {
		t.Fatal("row survived")
	}

	nl, err := h.m.Nodes(ctx)
	if err != nil {
		t.Fatal(err)
	}
	until := store.Millis(deletedAt.Add(h.cfg.ScheduleTimeout))
	want := Drain{Cluster: "c1", Node: "n1", Reference: mod.Reference, ModelName: "qwen", Until: until,
		nodeIP: "127.0.0.1", volumeID: d.ID}
	if len(nl.Drains) != 1 || nl.Drains[0] != want {
		t.Fatalf("drains = %+v, want %+v", nl.Drains, want)
	}

	_, err = h.m.CreateDeployment(ctx, mod.ID, "c1", "n1")
	assertStatus(t, err, http.StatusConflict)
	if !strings.Contains(err.Error(), "still downloading on node n1") || !strings.Contains(err.Error(), "UTC") {
		t.Errorf("error = %v", err)
	}
	// Another node, or another model on the same node, is fine.
	h.deploy(mod, "c1", "n2")
	h.deploy(h.model("llama"), "c1", "n1")

	h.advance(h.cfg.ScheduleTimeout - time.Second)
	_, err = h.m.CreateDeployment(ctx, mod.ID, "c1", "n1")
	assertStatus(t, err, http.StatusConflict)

	h.advance(time.Second)
	h.tick()
	var left int
	if err := h.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM node_drains`).Scan(&left); err != nil || left != 0 {
		t.Fatalf("drains left after expiry = %d, %v", left, err)
	}
	if nl, err := h.m.Nodes(ctx); err != nil || nl.Drains == nil || len(nl.Drains) != 0 {
		t.Fatalf("drains after expiry = %#v, %v", nl.Drains, err)
	}
	h.deploy(mod, "c1", "n1")
}

func TestDeleteWhileSendingDrainsNode(t *testing.T) {
	h := newHarness(t, nil)
	mod := h.model("qwen")
	d := h.deploy(mod, "c1", "n1")
	h.tick()
	h.hold(d.ID, oakestra.StatusNodeScheduled)
	h.tick()
	if err := h.m.DeleteDeployment(t.Context(), d.ID); err != nil {
		t.Fatal(err)
	}
	_, err := h.m.CreateDeployment(t.Context(), mod.ID, "c1", "n1")
	assertStatus(t, err, http.StatusConflict)
}

func TestDeleteBeforeNodeWorksLeavesNoDrain(t *testing.T) {
	h := newHarness(t, nil)
	ctx := t.Context()
	mod := h.model("qwen")

	// Placing: Oakestra has not handed the instance to the node yet.
	d := h.deploy(mod, "c1", "n1")
	h.tick()
	h.hold(d.ID, oakestra.StatusClusterScheduled)
	h.tick()
	h.wantPhase(d.ID, PhasePlacing, h.now())
	if err := h.m.DeleteDeployment(ctx, d.ID); err != nil {
		t.Fatal(err)
	}
	h.tick()

	// Creating: no service yet.
	d = h.deploy(mod, "c1", "n1")
	if err := h.m.DeleteDeployment(ctx, d.ID); err != nil {
		t.Fatal(err)
	}
	h.tick()

	nl, err := h.m.Nodes(ctx)
	if err != nil || len(nl.Drains) != 0 {
		t.Fatalf("drains = %+v, %v", nl.Drains, err)
	}
	h.deploy(mod, "c1", "n1")
}

// The drain is keyed by reference: deleting the model and creating it again
// is still the same download on the node.
func TestDrainSurvivesModelRecreation(t *testing.T) {
	h := newHarness(t, nil)
	ctx := t.Context()
	mod := h.model("qwen")
	d := h.downloading(mod)
	if err := h.m.DeleteDeployment(ctx, d.ID); err != nil {
		t.Fatal(err)
	}
	h.tick()
	if err := h.m.DeleteModel(ctx, mod.ID); err != nil {
		t.Fatal(err)
	}
	again := h.model("qwen")
	if again.ID == mod.ID || again.Reference != mod.Reference {
		t.Fatalf("recreated %+v from %+v", again, mod)
	}
	_, err := h.m.CreateDeployment(ctx, again.ID, "c1", "n1")
	assertStatus(t, err, http.StatusConflict)
}

// Models may share a reference. Removing a second copy later extends the
// drain; one that would end sooner must not shorten it.
func TestDrainNeverShortens(t *testing.T) {
	h := newHarness(t, nil)
	ctx := t.Context()
	a := h.model("qwen")
	var ds []Deployment
	for _, name := range []string{"copy1", "copy2"} {
		if _, err := h.m.CreateModel(ctx, ModelInput{Name: name, Reference: a.Reference, MemoryMB: 1024}); err != nil {
			t.Fatal(err)
		}
	}
	models, err := h.m.ListModels(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, mod := range models {
		ds = append(ds, h.downloading(mod))
	}

	wantUntil := func(want time.Time) {
		t.Helper()
		nl, err := h.m.Nodes(ctx)
		if err != nil || len(nl.Drains) != 1 || nl.Drains[0].Until != store.Millis(want) {
			t.Fatalf("drains = %+v, %v; want one until %d", nl.Drains, err, store.Millis(want))
		}
	}
	if err := h.m.DeleteDeployment(ctx, ds[0].ID); err != nil {
		t.Fatal(err)
	}
	wantUntil(h.now().Add(h.cfg.ScheduleTimeout))

	h.advance(time.Minute)
	if err := h.m.DeleteDeployment(ctx, ds[1].ID); err != nil {
		t.Fatal(err)
	}
	later := h.now().Add(h.cfg.ScheduleTimeout)
	wantUntil(later)

	far := later.Add(time.Hour)
	if _, err := h.db.ExecContext(ctx, `UPDATE node_drains SET until = ?`, store.Millis(far)); err != nil {
		t.Fatal(err)
	}
	if err := h.m.DeleteDeployment(ctx, ds[2].ID); err != nil {
		t.Fatal(err)
	}
	wantUntil(far)
}

func TestUntilText(t *testing.T) {
	now := time.Date(2026, 1, 2, 13, 40, 0, 0, time.UTC)
	for d, want := range map[time.Duration]string{
		25 * time.Minute:                "14:05 UTC (in 25 min)",
		30 * time.Second:                "13:40 UTC (in 1 min)",
		90*time.Minute + 30*time.Second: "15:10 UTC (in 1h31m)",
		2 * time.Hour:                   "15:40 UTC (in 2h00m)",
	} {
		if got := untilText(now.Add(d), now); got != want {
			t.Errorf("untilText(+%s) = %q, want %q", d, got, want)
		}
	}
}

// A drain only stands in for a download nobody can see. Once the node's
// driver says it is not fetching the model, the node is free again,
// without waiting out ScheduleTimeout.
func TestDrainEndsWhenTheNodeIsDoneDownloading(t *testing.T) {
	h := newHarness(t, withStatusPort)
	ctx := t.Context()
	mod := h.model("qwen")
	d := h.downloading(mod)
	h.pulls.set("127.0.0.1", d.ID, pulling(250, 1000))
	h.tick()

	if err := h.m.DeleteDeployment(ctx, d.ID); err != nil {
		t.Fatal(err)
	}
	h.tick()
	if nl, err := h.m.Nodes(ctx); err != nil || len(nl.Drains) != 1 {
		t.Fatalf("drains while the node downloads = %+v, %v", nl.Drains, err)
	}
	_, err := h.m.CreateDeployment(ctx, mod.ID, "c1", "n1")
	assertStatus(t, err, http.StatusConflict)

	h.pulls.set("127.0.0.1", d.ID, modelcsi.Pull{State: modelcsi.StateDone, RawState: "PULL_SUCCEEDED"})
	h.tick()
	if nl, err := h.m.Nodes(ctx); err != nil || len(nl.Drains) != 0 {
		t.Fatalf("drains after the download ended = %+v, %v", nl.Drains, err)
	}
	h.deploy(mod, "c1", "n1")
}

// A volume the driver has unmounted is not being fetched either.
func TestDrainEndsOnAnyStateButPulling(t *testing.T) {
	h := newHarness(t, withStatusPort)
	ctx := t.Context()
	mod := h.model("qwen")
	d := h.downloading(mod)
	h.pulls.set("127.0.0.1", d.ID, pulling(250, 1000))
	h.tick()
	if err := h.m.DeleteDeployment(ctx, d.ID); err != nil {
		t.Fatal(err)
	}
	h.tick()
	h.pulls.set("127.0.0.1", d.ID, modelcsi.Pull{State: modelcsi.StateOther, RawState: "UMOUNTED"})
	h.tick()
	if nl, err := h.m.Nodes(ctx); err != nil || len(nl.Drains) != 0 {
		t.Fatalf("drains = %+v, %v", nl.Drains, err)
	}
}

// A node the addon cannot read keeps its drain: an unreachable driver is
// not evidence that the download is over.
func TestDrainSurvivesAnUnreadableNode(t *testing.T) {
	h := newHarness(t, withStatusPort)
	ctx := t.Context()
	mod := h.model("qwen")
	d := h.downloading(mod)
	h.pulls.set("127.0.0.1", d.ID, pulling(250, 1000))
	h.tick()
	if err := h.m.DeleteDeployment(ctx, d.ID); err != nil {
		t.Fatal(err)
	}
	h.tick()
	h.pulls.block["127.0.0.1"] = true
	h.tick()
	if nl, err := h.m.Nodes(ctx); err != nil || len(nl.Drains) != 1 {
		t.Fatalf("drains = %+v, %v", nl.Drains, err)
	}
}

// Removing a deployment whose download the loop saw finish drains nothing:
// the model is on the node, so a second copy has nothing to collide with.
func TestDeleteAfterDownloadFinishedLeavesNoDrain(t *testing.T) {
	h := newHarness(t, withStatusPort)
	ctx := t.Context()
	mod := h.model("qwen")
	d := h.downloading(mod)
	h.pulls.set("127.0.0.1", d.ID, modelcsi.Pull{State: modelcsi.StateDone, RawState: "PULL_SUCCEEDED"})
	h.tick()

	if err := h.m.DeleteDeployment(ctx, d.ID); err != nil {
		t.Fatal(err)
	}
	h.tick()
	if nl, err := h.m.Nodes(ctx); err != nil || len(nl.Drains) != 0 {
		t.Fatalf("drains = %+v, %v", nl.Drains, err)
	}
	h.deploy(mod, "c1", "n1")
}

// Without a readable driver the addon cannot tell, so the drain stands and
// the operator is the one who can end it.
func TestClearDrain(t *testing.T) {
	h := newHarness(t, nil)
	ctx := t.Context()
	mod := h.model("qwen")
	d := h.downloading(mod)
	if err := h.m.DeleteDeployment(ctx, d.ID); err != nil {
		t.Fatal(err)
	}
	h.tick()
	_, err := h.m.CreateDeployment(ctx, mod.ID, "c1", "n1")
	assertStatus(t, err, http.StatusConflict)

	if err := h.m.ClearDrain(ctx, "c1", "n1", mod.Reference); err != nil {
		t.Fatal(err)
	}
	if nl, err := h.m.Nodes(ctx); err != nil || len(nl.Drains) != 0 {
		t.Fatalf("drains after clearing = %+v, %v", nl.Drains, err)
	}
	h.deploy(mod, "c1", "n1")

	assertStatus(t, h.m.ClearDrain(ctx, "c1", "n1", mod.Reference), http.StatusNotFound)
	assertStatus(t, h.m.ClearDrain(ctx, "c1", "nope", mod.Reference), http.StatusNotFound)
}
