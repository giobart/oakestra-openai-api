package deploy

import (
	"context"
	"strings"
	"sync"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/modelcsi"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra"
)

// PullStatus reads the model downloads the CSI driver on a node knows,
// keyed by volume id, which is the deployment id. *modelcsi.Client is the
// real one.
type PullStatus interface {
	Volumes(ctx context.Context, host string) (map[string]modelcsi.Pull, error)
}

// PullState is where a model download stands.
type PullState string

// Pull states. A download the driver reports in any other state, or not at
// all, has no Pull.
const (
	PullPulling PullState = "pulling"
	PullDone    PullState = "done"
)

// Pull is a deployment's model download as its node's CSI driver last
// reported it. It lives in memory only: it is cheap to ask again, and a
// stored copy would go stale the moment the loop stopped.
type Pull struct {
	State PullState `json:"state"`
	// TotalBytes is 0 while the driver does not know the size yet.
	// DownloadedBytes never exceeds a known TotalBytes.
	DownloadedBytes int64 `json:"downloaded_bytes"`
	TotalBytes      int64 `json:"total_bytes"`
	LayersDone      int   `json:"layers_done"`
	LayersTotal     int   `json:"layers_total"`
}

// pullPollTimeout bounds the progress polling of one tick as a whole, so a
// node that does not answer delays the tick by at most that much.
const pullPollTimeout = 3 * time.Second

// pullConcurrency bounds how many nodes are asked at once.
const pullConcurrency = 8

// pullFrom maps what the driver reports to what the UI shows; nil means
// nothing to show.
func pullFrom(p modelcsi.Pull) *Pull {
	var st PullState
	switch p.State {
	case modelcsi.StatePulling:
		st = PullPulling
	case modelcsi.StateDone:
		st = PullDone
	default:
		return nil
	}
	out := &Pull{State: st, DownloadedBytes: p.DownloadedBytes, TotalBytes: p.TotalBytes,
		LayersDone: p.LayersDone, LayersTotal: p.LayersTotal}
	if out.TotalBytes > 0 {
		out.DownloadedBytes = min(out.DownloadedBytes, out.TotalBytes)
	}
	return out
}

// backgroundPull reports whether a failed row's error says its node keeps
// downloading the model; see explainFailure.
func backgroundPull(errText string) bool {
	return strings.Contains(errText, modelcsi.PullInProgressMarker)
}

// explainFailure turns the reason Oakestra gave for a failed instance into
// the error stored for the user. A publish that ran out of the node
// engine's time while the driver went on downloading gets a plain account
// of what happened and what Retry does. The wording keeps the driver's
// marker, so backgroundPull still finds such rows however the node engine
// phrased the detail.
func (m *Manager) explainFailure(reason string) string {
	if reason == "" || !modelcsi.PullContinues(reason, m.cfg.ModelCSIAsyncMount) {
		return reason
	}
	return "The model download took longer than the node engine allows for a volume mount, so this attempt failed. " +
		"The node keeps downloading in the background (" + modelcsi.PullInProgressMarker +
		"); Retry continues from there, during the download or after it. Detail: " + reason
}

// scheduleTimeoutNote is appended to a schedule timeout that hit while the
// node was downloading. The node engine cannot cancel a mount in progress,
// so the download goes on; the marker makes the loop keep showing it.
const scheduleTimeoutNote = " The node may still be downloading the model (" + modelcsi.PullInProgressMarker +
	"); press Retry once it is done, or raise OOA_SCHEDULE_TIMEOUT for models this large."

// pollPulls asks the CSI driver of every node with a download in progress
// how far it got. Two kinds of rows qualify: scheduling rows in the
// downloading phase, and failed rows whose node keeps downloading in the
// background (backgroundPull). A failed row is asked until the driver says
// the download ended or the volume is gone; that answer is remembered, so
// it is not asked forever. The drains of removed deployments are asked
// about too, and one the driver no longer reports as pulling ends. Every
// node is asked once per tick, however many rows and drains it has.
func (m *Manager) pollPulls(ctx context.Context) {
	if m.pulls == nil || m.cfg.ModelCSIStatusPort == 0 {
		return
	}
	rows, err := m.queryRows(ctx, `WHERE (d.state = ? AND d.phase = ?) OR (d.state = ? AND instr(d.error, ?) > 0)`,
		StateScheduling, PhaseDownloading, StateFailed, modelcsi.PullInProgressMarker)
	if err != nil {
		m.log.Error("deploy: list downloading deployments", "err", err)
		return
	}

	m.pullMu.Lock()
	qualifies := make(map[string]bool, len(rows))
	byHost := make(map[string][]row)
	for _, r := range rows {
		qualifies[r.ID] = true
		if r.State == StateFailed && m.pullSettled[r.ID] {
			continue
		}
		byHost[r.nodeIP] = append(byHost[r.nodeIP], r)
	}
	for id := range m.pullOf {
		if !qualifies[id] {
			delete(m.pullOf, id)
		}
	}
	for id := range m.pullSettled {
		if !qualifies[id] {
			delete(m.pullSettled, id)
		}
	}
	m.pullMu.Unlock()

	// Drains outlive their deployment, so their node is asked here too:
	// one call per node answers for the rows and the drains on it.
	drains := m.drainsToCheck(ctx)
	hosts := make(map[string]bool, len(byHost)+len(drains))
	for host := range byHost {
		hosts[host] = true
	}
	for _, d := range drains {
		hosts[d.nodeIP] = true
	}
	if len(hosts) == 0 {
		clear(m.pullHostsDown)
		return
	}

	type answer struct {
		vols map[string]modelcsi.Pull
		err  error
	}
	answers := make(map[string]answer, len(hosts))
	var (
		mu sync.Mutex
		wg sync.WaitGroup
	)
	pctx, cancel := context.WithTimeout(ctx, m.pullTimeout)
	defer cancel()
	sem := make(chan struct{}, pullConcurrency)
	for host := range hosts {
		wg.Go(func() {
			var a answer
			select {
			case sem <- struct{}{}:
				a.vols, a.err = m.pulls.Volumes(pctx, host)
				<-sem
			case <-pctx.Done():
				a.err = pctx.Err()
			}
			mu.Lock()
			answers[host] = a
			mu.Unlock()
		})
	}
	wg.Wait()

	for _, d := range drains {
		a := answers[d.nodeIP]
		if a.err != nil {
			continue
		}
		if v, ok := a.vols[d.volumeID]; ok && v.State != modelcsi.StatePulling {
			// The node has the model and is not fetching it, so a second
			// copy placed here now has nothing to collide with. A volume
			// the driver does not list is left to the timer: a publish on
			// its way has no directory yet either.
			m.endDrain(ctx, d)
		}
	}

	down := make(map[string]bool, len(hosts))
	m.pullMu.Lock()
	defer m.pullMu.Unlock()
	for host, rs := range byHost {
		a := answers[host]
		if a.err != nil {
			down[host] = true
			m.logPullFailure(ctx, host, a.err)
			// Unknown, not stale: an old figure would read as a stalled
			// download.
			for _, r := range rs {
				delete(m.pullOf, r.ID)
			}
			continue
		}
		if m.pullHostsDown[host] {
			m.log.Debug("deploy: pull progress readable again", "node_ip", host)
		}
		for _, r := range rs {
			v, ok := a.vols[r.ID]
			var p *Pull
			if ok {
				p = pullFrom(v)
			}
			if p != nil {
				m.pullOf[r.ID] = *p
			} else {
				delete(m.pullOf, r.ID)
			}
			if r.State == StateFailed && (!ok || v.State != modelcsi.StatePulling) {
				m.pullSettled[r.ID] = true
			}
		}
	}
	m.pullHostsDown = down
}

// logPullFailure logs a node whose driver cannot be read once at info, and
// again only at debug while it stays that way: polling is best effort, and
// a node without the external endpoint would otherwise log every tick.
func (m *Manager) logPullFailure(ctx context.Context, host string, err error) {
	if ctx.Err() != nil {
		return
	}
	if m.pullHostsDown[host] {
		m.log.Debug("deploy: cannot read pull progress", "node_ip", host, "err", err)
		return
	}
	m.log.Info("deploy: cannot read pull progress from the node's CSI driver; is its external_csi_endpoint reachable?",
		"node_ip", host, "port", m.cfg.ModelCSIStatusPort, "err", err)
}

// withPull adds what the loop knows about d's download.
func (m *Manager) withPull(d Deployment) Deployment {
	m.pullMu.Lock()
	defer m.pullMu.Unlock()
	if p, ok := m.pullOf[d.ID]; ok {
		d.Pull = &p
	}
	return d
}

// forgetPull drops what the loop knows about id's download, for a row
// that stops qualifying outside the loop (Retry, Delete), so the API does
// not show it until the next tick prunes it.
func (m *Manager) forgetPull(id string) {
	m.pullMu.Lock()
	defer m.pullMu.Unlock()
	delete(m.pullOf, id)
	delete(m.pullSettled, id)
}

// pullRunning reports whether the model download of deployment id may
// still be under way, as the loop last saw it: a download seen to end, or
// one the driver reported done, is over. Anything else counts as running,
// including a download nothing is known about, since the addon cannot read
// progress on every node and a drain that is not recorded cannot be
// recovered.
func (m *Manager) pullRunning(id string) bool {
	m.pullMu.Lock()
	defer m.pullMu.Unlock()
	if m.pullSettled[id] {
		return false
	}
	p, ok := m.pullOf[id]
	return !ok || p.State != PullDone
}

var _ PullStatus = (*modelcsi.Client)(nil)

// oakFailure is failureReason as stored: explained when the node keeps
// downloading.
func (m *Manager) oakFailure(s oakestra.Service) string {
	return m.explainFailure(failureReason(s))
}
