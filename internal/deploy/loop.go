package deploy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"

	"github.com/robertjndw/oakestra-openai-api/internal/modelcsi"
	"github.com/robertjndw/oakestra-openai-api/internal/oakestra"
	"github.com/robertjndw/oakestra-openai-api/internal/store"
)

// unhealthyAfter is how many probes in a row must fail before a ready
// engine is taken out of rotation. One slow answer under load is normal.
const unhealthyAfter = 3

// scheduleTimeoutText starts the error of a deployment that failed on
// ScheduleTimeout; reviveLate finds those deployments by it.
const scheduleTimeoutText = "Oakestra did not report the engine running within"

// refusedDeleteText starts the error of a deployment whose removal Oakestra
// turned down; stepDeleting reads it back to tell a repeated Delete from the
// first one.
const refusedDeleteText = "Oakestra refuses to remove service"

// tick runs one step for every deployment that is not failed, and checks
// whether one that failed on ScheduleTimeout came up after all.
func (m *Manager) tick(ctx context.Context) {
	m.tickMu.Lock()
	defer m.tickMu.Unlock()

	rows, err := m.queryRows(ctx, `WHERE d.state != ?`, StateFailed)
	if err != nil {
		m.log.Error("deploy: tick", "err", err)
		return
	}
	// Engines that take traffic are probed first: their steps only talk to
	// the engine, so a slow Oakestra cannot delay taking a dead one out of
	// rotation.
	var serving, rest []row
	for _, r := range rows {
		if r.State == StateReady || r.State == StateUnhealthy {
			serving = append(serving, r)
		} else {
			rest = append(rest, r)
		}
	}
	probes := m.probeAll(ctx, serving)
	alive := make(map[string]bool, len(serving))
	for i, r := range serving {
		if ctx.Err() != nil {
			return
		}
		alive[r.ID] = true
		m.stepServing(ctx, r, probes[i])
	}
	for _, r := range rest {
		if ctx.Err() != nil {
			return
		}
		m.step(ctx, r)
	}
	m.reviveLate(ctx)
	for id := range m.probeFailures {
		if !alive[id] {
			delete(m.probeFailures, id)
		}
	}
	m.pollPulls(ctx)
	m.pruneDrains(ctx)
	m.publish(ctx, false)
}

// reviveLate moves a deployment that failed on ScheduleTimeout to starting
// once Oakestra reports its engine running. The timeout leaves the service
// in place, so a slow image or model pull can still finish; a Retry would
// delete the service and start the pull over.
func (m *Manager) reviveLate(ctx context.Context) {
	rows, err := m.queryRows(ctx, `WHERE d.state = ? AND d.service_id != '' AND d.error LIKE ?`,
		StateFailed, scheduleTimeoutText+"%")
	if err != nil {
		m.log.Error("deploy: list timed out deployments", "err", err)
		return
	}
	for _, r := range rows {
		if ctx.Err() != nil {
			return
		}
		svc, err := m.oak.GetService(ctx, r.serviceID)
		if err != nil {
			continue
		}
		if inst := svc.LatestInstance(); inst != nil && inst.Status == oakestra.StatusRunning {
			m.transition(ctx, r, StateStarting, "")
		}
	}
}

// step advances a deployment that is not serving; serving ones are
// handled by tick, which probes them together.
func (m *Manager) step(ctx context.Context, r row) {
	// Scheduling has its phase from Oakestra; the other states have one
	// phase each, set here for rows from before phases existed.
	if r.State != StateScheduling {
		m.setPhase(ctx, &r, phaseFor(r.State, ""))
	}
	switch r.State {
	case StatePending:
		m.stepPending(ctx, r)
	case StateScheduling:
		m.stepScheduling(ctx, r)
	case StateStarting:
		m.stepStarting(ctx, r)
	case StateDeleting:
		m.stepDeleting(ctx, r)
	default:
		m.log.Warn("deploy: deployment in unknown state", "deployment", r.ID, "state", r.State)
	}
}

// stepPending gets the service created and one instance requested. The
// service id is stored before DeployInstance, and a row without one first
// looks for a service with its deterministic name, so a crash at any point
// neither loses nor duplicates the service.
func (m *Manager) stepPending(ctx context.Context, r row) {
	mod, err := m.GetModel(ctx, r.ModelID)
	if err != nil {
		m.note(ctx, r, err.Error())
		return
	}
	svc, ok := m.ensureService(ctx, &r, mod)
	if !ok {
		return
	}
	// An instance or a scheduling verdict means DeployInstance already ran
	// before a crash; asking again would place a second engine.
	if len(svc.InstanceList) == 0 && !isFailure(svc.Status) {
		if err := m.oak.DeployInstance(ctx, r.serviceID); err != nil {
			m.note(ctx, r, err.Error())
			return
		}
	}
	m.transition(ctx, r, StateScheduling, "")
}

// ensureService returns r's service and stores its id in r. A row without
// an id adopts the service with its name or creates one. It records the
// outcome itself and reports false when the step cannot go on.
func (m *Manager) ensureService(ctx context.Context, r *row, mod Model) (oakestra.Service, bool) {
	if r.serviceID != "" {
		svc, err := m.oak.GetService(ctx, r.serviceID)
		if errors.Is(err, oakestra.ErrNotFound) {
			// Removed in Oakestra since; the next tick creates it anew.
			if err := m.setServiceID(ctx, r.ID, ""); err != nil {
				m.note(ctx, *r, err.Error())
				return oakestra.Service{}, false
			}
			m.note(ctx, *r, fmt.Sprintf("service %s disappeared from Oakestra; creating it again", r.serviceID))
			return oakestra.Service{}, false
		}
		if err != nil {
			m.note(ctx, *r, err.Error())
			return oakestra.Service{}, false
		}
		return svc, true
	}

	appID, err := m.application(ctx)
	if err != nil {
		m.note(ctx, *r, err.Error())
		return oakestra.Service{}, false
	}
	found, err := m.servicesNamed(ctx, appID, r.serviceName)
	if err != nil {
		m.note(ctx, *r, err.Error())
		return oakestra.Service{}, false
	}
	var svc oakestra.Service
	if len(found) > 0 {
		svc = found[0]
		m.log.Info("deploy: adopting existing service", "deployment", r.ID, "service", svc.ID)
	} else {
		id, ok := m.createService(ctx, *r, mod, appID)
		if !ok {
			return oakestra.Service{}, false
		}
		svc.ID = id
	}
	if err := m.setServiceID(ctx, r.ID, svc.ID); err != nil {
		m.note(ctx, *r, err.Error())
		return oakestra.Service{}, false
	}
	r.serviceID = svc.ID
	return svc, true
}

// createService creates r's service and returns its id. Like
// ensureService, it records a failure itself and then reports false.
func (m *Manager) createService(ctx context.Context, r row, mod Model, appID string) (string, bool) {
	node, err := m.placementNode(ctx, r)
	if err != nil {
		m.note(ctx, r, err.Error())
		return "", false
	}
	ms, err := oakestra.BuildMicroservice(m.serviceSpec(r, mod, node))
	if err != nil {
		m.transition(ctx, r, StateFailed, err.Error())
		return "", false
	}
	id, err := m.oak.CreateService(ctx, appID, ms)
	switch {
	case errors.Is(err, oakestra.ErrInvalid):
		m.transition(ctx, r, StateFailed, err.Error())
		return "", false
	case err != nil:
		m.note(ctx, r, err.Error())
		return "", false
	}
	return id, true
}

func (m *Manager) stepScheduling(ctx context.Context, r row) {
	svc, err := m.oak.GetService(ctx, r.serviceID)
	if errors.Is(err, oakestra.ErrNotFound) {
		m.transition(ctx, r, StateFailed, fmt.Sprintf("service %s no longer exists in Oakestra", r.serviceID))
		return
	}
	if err != nil {
		m.note(ctx, r, err.Error())
		return
	}
	if inst := svc.LatestInstance(); inst != nil && inst.Status == oakestra.StatusRunning {
		m.transition(ctx, r, StateStarting, "")
		return
	}
	if reason := m.oakFailure(svc); reason != "" {
		m.transition(ctx, r, StateFailed, reason)
		return
	}
	phase := phaseFor(r.State, currentStatus(svc))
	m.setPhase(ctx, &r, phase)
	if waited := m.now().Sub(r.stateSince); waited > m.cfg.ScheduleTimeout {
		reason := fmt.Sprintf(scheduleTimeoutText+" %s (status %q).",
			m.cfg.ScheduleTimeout, currentStatus(svc))
		if phase == PhaseDownloading {
			reason += scheduleTimeoutNote
		}
		m.transition(ctx, r, StateFailed, reason)
		return
	}
	m.note(ctx, r, "")
}

func (m *Manager) stepStarting(ctx context.Context, r row) {
	// Oakestra is only asked to fail fast on a dead container. When it is
	// unreachable the probe still decides, since the engine may be fine.
	svc, err := m.oak.GetService(ctx, r.serviceID)
	switch {
	case errors.Is(err, oakestra.ErrNotFound):
		m.transition(ctx, r, StateFailed, fmt.Sprintf("service %s no longer exists in Oakestra", r.serviceID))
		return
	case err == nil:
		if reason := m.oakFailure(svc); reason != "" {
			m.transition(ctx, r, StateFailed, reason)
			return
		}
	}
	p := m.probeEngine(ctx, r)
	perr := p.err
	if perr == nil {
		m.setMaxModelLen(ctx, &r, p.maxModelLen)
		m.transition(ctx, r, StateReady, "")
		return
	}
	if waited := m.now().Sub(r.stateSince); waited > m.cfg.StartupTimeout {
		m.transition(ctx, r, StateFailed, fmt.Sprintf("engine did not become ready within %s: %v", m.cfg.StartupTimeout, perr))
		return
	}
	m.note(ctx, r, perr.Error())
}

// stepServing applies the probe result of a ready or unhealthy engine.
// Neither state deletes or redeploys anything; unhealthy only takes the
// engine out of routing.
func (m *Manager) stepServing(ctx context.Context, r row, p probeResult) {
	err := p.err
	if err == nil {
		delete(m.probeFailures, r.ID)
		m.setMaxModelLen(ctx, &r, p.maxModelLen)
		if r.State == StateUnhealthy {
			m.transition(ctx, r, StateReady, "")
		} else {
			m.note(ctx, r, "")
		}
		return
	}
	m.probeFailures[r.ID]++
	if r.State == StateReady && m.probeFailures[r.ID] >= unhealthyAfter {
		m.transition(ctx, r, StateUnhealthy, err.Error())
		return
	}
	m.note(ctx, r, err.Error())
}

func (m *Manager) stepDeleting(ctx context.Context, r row) {
	ids := []string{r.serviceID}
	if r.serviceID == "" {
		// CreateService may have succeeded without the id reaching the row
		// (a timeout after the server did the work, or a crash). Look the
		// service up by its deterministic name so it is not left behind.
		found, err := m.orphanedServices(ctx, r.serviceName)
		if err != nil {
			m.noteDeleting(ctx, r, err)
			return
		}
		ids = found
	}
	for _, id := range ids {
		err := m.oak.DeleteService(ctx, id)
		if refused(err) {
			if strings.HasPrefix(r.Error, refusedDeleteText) {
				// Second refusal: drop the row so the deployment does not
				// become impossible to delete.
				m.forget(ctx, r, id, err)
				return
			}
			// Retrying on every tick would leave the row stuck in deleting
			// with no visible reason. Fail it instead; it keeps its service
			// id, so the next Delete asks Oakestra again in case the refusal
			// has been sorted out.
			m.transition(ctx, r, StateFailed, fmt.Sprintf("%s %s: %v", refusedDeleteText, id, err))
			return
		}
		if err != nil {
			m.noteDeleting(ctx, r, err)
			return
		}
	}
	_, err := m.db.ExecContext(ctx, `DELETE FROM deployments WHERE id = ? AND state = ?`, r.ID, StateDeleting)
	if err != nil {
		m.log.Error("deploy: delete deployment row", "deployment", r.ID, "err", err)
		return
	}
	m.log.Info("deploy: deployment removed", "deployment", r.ID, "model", r.ModelName)
}

// noteDeleting records a transient error, unless the row already holds a
// refusal: that text is the only sign that this is the second Delete, and
// losing it would send the row back to failed on the next refusal.
func (m *Manager) noteDeleting(ctx context.Context, r row, err error) {
	if strings.HasPrefix(r.Error, refusedDeleteText) {
		m.log.Debug("deploy: step did not complete", "deployment", r.ID, "state", r.State, "error", err)
		return
	}
	m.note(ctx, r, err.Error())
}

// forget removes a deployment whose service Oakestra will not remove. The
// service may still be running, so the log names everything needed to remove
// it by hand. Until someone does, its host port counts as free and can be
// given to another engine on the same address.
func (m *Manager) forget(ctx context.Context, r row, serviceID string, cause error) {
	res, err := m.db.ExecContext(ctx, `DELETE FROM deployments WHERE id = ? AND state = ?`, r.ID, StateDeleting)
	if err != nil {
		m.log.Error("deploy: forget deployment", "deployment", r.ID, "err", err)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return
	}
	m.log.Warn("deploy: deployment forgotten after Oakestra refused to remove its service; the engine may still be running and has to be removed in Oakestra",
		"deployment", r.ID, "model", r.ModelName, "service", serviceID, "cluster", r.Cluster,
		"node", r.Node, "address", r.nodeIP, "port", r.hostPort, "err", cause)
}

// refused reports whether Oakestra rejected the request outright, so asking
// again will not help. A missing service does not count: the clients treat it
// as deleted.
func refused(err error) bool {
	return errors.Is(err, oakestra.ErrForbidden) || errors.Is(err, oakestra.ErrInvalid)
}

// orphanedServices returns the ids of services called name that no row
// recorded. It never creates the application: as long as none was ever
// ensured, no service can exist, and a deployment removed before its first
// step goes away without needing Oakestra.
func (m *Manager) orphanedServices(ctx context.Context, name string) ([]string, error) {
	appID, err := m.knownApplication(ctx)
	if err != nil || appID == "" {
		return nil, err
	}
	services, err := m.servicesNamed(ctx, appID, name)
	if errors.Is(err, oakestra.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	ids := make([]string, len(services))
	for i, s := range services {
		ids[i] = s.ID
	}
	return ids, nil
}

// servicesNamed returns the application's services called name. When the
// application was deleted behind our back it forgets the id, so the next
// application call ensures it again, and returns oakestra.ErrNotFound.
func (m *Manager) servicesNamed(ctx context.Context, appID, name string) ([]oakestra.Service, error) {
	services, err := m.oak.ListServices(ctx, appID)
	if errors.Is(err, oakestra.ErrNotFound) {
		m.forgetApplication(ctx)
	}
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(services, func(s oakestra.Service) bool { return s.MicroserviceName != name }), nil
}

// placementNode returns the node r is pinned to, for the parts of the SLA
// that depend on it (see CapUnifiedMemory). A node missing from a complete
// listing yields the zero Node: the service is created as before and
// Oakestra reports the placement failure. A listing that failed, for all
// clusters or just r's, is an error, so the service is not created without
// the memory cap it may need; the caller retries on the next tick.
func (m *Manager) placementNode(ctx context.Context, r row) (Node, error) {
	nl, err := m.Nodes(ctx)
	if err != nil {
		return Node{}, err
	}
	n, _, err := nl.find(r.Cluster, r.Node)
	return n, err
}

// engineCommand is the SLA cmd: the model's argv plus the flags the server
// adds to a vLLM argv that lacks them.
func (m *Manager) engineCommand(r row, mod Model, node Node) []string {
	argv := EngineArgv(mod, m.cfg.ModelMountPath, r.engineKey)
	argv = CapUnifiedMemory(argv, mod, node)
	argv = FitContextLength(argv)
	return EnableDecisions(argv, mod)
}

func (m *Manager) serviceSpec(r row, mod Model, node Node) oakestra.ServiceSpec {
	volConfig := map[string]string{m.cfg.ModelCSIRefKey: mod.Reference}
	if m.cfg.ModelCSIAsyncMount {
		// The deployment id is the volume id, and Retry keeps it, so a
		// retried publish joins the download the failed one left running.
		volConfig[modelcsi.AsyncMountKey(m.cfg.ModelCSIDriver)] = "true"
	}
	return oakestra.ServiceSpec{
		Name:          r.serviceName,
		Namespace:     m.cfg.AppNS,
		Image:         mod.EngineImage,
		Command:       m.engineCommand(r, mod, node),
		HostPort:      r.hostPort,
		ContainerPort: mod.ContainerPort,
		MemoryMB:      mod.MemoryMB,
		VGPUs:         mod.VGPUs,
		Cluster:       r.Cluster,
		Node:          r.Node,
		Volumes: []oakestra.Volume{{
			// Unique per deployment and never "pvc-..." (see store.NewID),
			// which the modelpack driver would treat as a dynamic volume.
			VolumeID:  r.ID,
			CSIDriver: m.cfg.ModelCSIDriver,
			MountPath: m.cfg.ModelMountPath,
			Config:    volConfig,
		}},
	}
}

// application returns the id of the Oakestra application that owns every
// engine service, creating the application on first use.
func (m *Manager) application(ctx context.Context) (string, error) {
	if id, err := m.knownApplication(ctx); err != nil || id != "" {
		return id, err
	}
	app, err := oakestra.NewApplication(m.cfg.AppName, m.cfg.AppNS, "LLM engines of the openai-api addon")
	if err != nil {
		return "", err
	}
	info, err := oakestra.EnsureApplication(ctx, m.oak, app)
	if err != nil {
		return "", err
	}
	if err := store.PutSetting(ctx, m.db, store.SettingOakestraAppID, info.ApplicationID); err != nil {
		return "", err
	}
	m.appID = info.ApplicationID
	return m.appID, nil
}

// knownApplication returns the application id from memory or the
// settings, or "" when no application was ensured yet.
func (m *Manager) knownApplication(ctx context.Context) (string, error) {
	if m.appID != "" {
		return m.appID, nil
	}
	id, _, err := store.GetSettingAs[string](ctx, m.db, store.SettingOakestraAppID)
	if err != nil {
		return "", err
	}
	m.appID = id
	return id, nil
}

func (m *Manager) forgetApplication(ctx context.Context) {
	m.appID = ""
	if err := store.DeleteSetting(ctx, m.db, store.SettingOakestraAppID); err != nil {
		m.log.Error("deploy: forget application id", "err", err)
	}
}

// setServiceID is not guarded by state: a Delete that raced CreateService
// still needs the id to remove the service.
func (m *Manager) setServiceID(ctx context.Context, id, serviceID string) error {
	_, err := m.db.ExecContext(ctx, `UPDATE deployments SET service_id = ?, updated_at = ? WHERE id = ?`,
		serviceID, store.Millis(m.now()), id)
	if err != nil {
		return fmt.Errorf("deploy: store service id: %w", err)
	}
	return nil
}

// transition moves r to state to. The update is conditional on the state
// the step started from, so an admin Delete or Retry that happened during
// the step wins.
func (m *Manager) transition(ctx context.Context, r row, to State, errText string) {
	now := store.Millis(m.now())
	args := append([]any{to, errText, now, now}, phaseArgs(phaseFor(to, ""), now)...)
	res, err := m.db.ExecContext(ctx,
		`UPDATE deployments SET state = ?, error = ?, state_since = ?, updated_at = ?, `+phaseSet+` WHERE id = ? AND state = ?`,
		append(args, r.ID, r.State)...)
	if err != nil {
		m.log.Error("deploy: update deployment state", "deployment", r.ID, "to", to, "err", err)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return
	}
	level := slog.LevelInfo
	if to == StateFailed || to == StateUnhealthy {
		level = slog.LevelWarn
	}
	m.log.Log(ctx, level, "deploy: deployment state changed", "deployment", r.ID, "model", r.ModelName,
		"from", r.State, "to", to, "error", errText)
}

// setPhase records phase p for r, guarded by state like note.
func (m *Manager) setPhase(ctx context.Context, r *row, p Phase) {
	if r.Phase == p {
		return
	}
	now := store.Millis(m.now())
	args := append(phaseArgs(p, now), now, r.ID, r.State)
	if _, err := m.db.ExecContext(ctx,
		`UPDATE deployments SET `+phaseSet+`, updated_at = ? WHERE id = ? AND state = ?`, args...); err != nil {
		m.log.Error("deploy: record deployment phase", "deployment", r.ID, "err", err)
		return
	}
	r.Phase = p
}

// setMaxModelLen records the context length a probe saw, guarded by state
// like note. It writes only when the value changed, so a steady engine
// costs no write per tick; the tick's publish then carries a new value to
// the gateway.
func (m *Manager) setMaxModelLen(ctx context.Context, r *row, n int) {
	if n == unknownLen || r.MaxModelLen == n {
		return
	}
	if _, err := m.db.ExecContext(ctx, `UPDATE deployments SET max_model_len = ?, updated_at = ? WHERE id = ? AND state = ?`,
		n, store.Millis(m.now()), r.ID, r.State); err != nil {
		m.log.Error("deploy: record context length", "deployment", r.ID, "err", err)
		return
	}
	r.MaxModelLen = n
}

// note records the outcome of a step that did not change the state: the
// error text of a transient problem, or "" once things go fine again.
func (m *Manager) note(ctx context.Context, r row, errText string) {
	if r.Error == errText {
		return
	}
	_, err := m.db.ExecContext(ctx, `UPDATE deployments SET error = ?, updated_at = ? WHERE id = ? AND state = ?`,
		errText, store.Millis(m.now()), r.ID, r.State)
	if err != nil {
		m.log.Error("deploy: record deployment error", "deployment", r.ID, "err", err)
		return
	}
	if errText != "" {
		m.log.Debug("deploy: step did not complete", "deployment", r.ID, "state", r.State, "error", errText)
	}
}

// probeConcurrency bounds how many engines are probed at once. A probe
// that hangs costs up to probeTimeout per path, so probing in turn would
// let a few black-holed engines stall the whole tick.
const probeConcurrency = 8

// probeResult is what one probe found: err is nil for a healthy engine,
// whose maxModelLen is 0 when its /v1/models did not report one and
// unknownLen when the answer could not be read at all.
type probeResult struct {
	err         error
	maxModelLen int
}

// probeAll probes rs concurrently; the result for rs[i] is at index i.
func (m *Manager) probeAll(ctx context.Context, rs []row) []probeResult {
	res := make([]probeResult, len(rs))
	sem := make(chan struct{}, probeConcurrency)
	var wg sync.WaitGroup
	for i, r := range rs {
		wg.Go(func() {
			sem <- struct{}{}
			defer func() { <-sem }()
			res[i] = m.probeEngine(ctx, r)
		})
	}
	wg.Wait()
	return res
}

// probeEngine checks /health and /v1/models with the engine key. vLLM
// answers /health before the model is registered, and /v1/models also
// proves the key is accepted. The context length is read from the
// /v1/models answer on the way.
func (m *Manager) probeEngine(ctx context.Context, r row) probeResult {
	base := r.baseURL()
	if _, err := m.probeGet(ctx, base+"/health", r.engineKey); err != nil {
		return probeResult{err: err}
	}
	body, err := m.probeGet(ctx, base+"/v1/models", r.engineKey)
	if err != nil {
		return probeResult{err: err}
	}
	return probeResult{maxModelLen: parseMaxModelLen(body, r.ModelName)}
}

// probeBodyLimit caps what a probe reads. A /v1/models answer that does not
// fit is still healthy; its context length counts as unknown.
const probeBodyLimit = 64 << 10

func (m *Manager) probeGet(ctx context.Context, url, key string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, http.NoBody)
	if err != nil {
		return nil, fmt.Errorf("probe %s: %w", url, err)
	}
	req.Header.Set("Authorization", "Bearer "+key)
	resp, err := m.probe.Do(req)
	if err != nil {
		return nil, fmt.Errorf("probe %s: %w", url, err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, probeBodyLimit))
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return nil, fmt.Errorf("probe %s: status %d", url, resp.StatusCode)
	}
	// A failed read only loses the context length; the status decides.
	// The nil body makes parseMaxModelLen answer unknownLen.
	if readErr != nil {
		return nil, nil
	}
	return body, nil
}

// unknownLen marks a /v1/models answer that could not be read or decoded
// (cut off, over probeBodyLimit, not JSON). The stored value is kept then:
// writing 0 would drop this replica from the gateway's minimum, and a
// larger replica's window would be advertised until the next good probe.
const unknownLen = -1

// parseMaxModelLen returns the max_model_len vLLM reports for the model
// served as name in a /v1/models answer, or of the only model listed when
// none has that name. A well-formed answer without a usable value gives 0:
// llama.cpp reports only the training context (meta.n_ctx_train), which
// can exceed the context it was started with, so it is deliberately not
// read. An unreadable answer gives unknownLen.
func parseMaxModelLen(body []byte, name string) int {
	type entry struct {
		ID          string          `json:"id"`
		MaxModelLen json.RawMessage `json:"max_model_len"`
	}
	var list struct {
		Data []entry `json:"data"`
	}
	if json.Unmarshal(body, &list) != nil {
		return unknownLen
	}
	i := slices.IndexFunc(list.Data, func(e entry) bool { return e.ID == name })
	if i < 0 {
		if len(list.Data) != 1 {
			return 0
		}
		i = 0
	}
	// Decoded on its own, so an odd value (a float, a string) costs only
	// the context length and not the probe.
	var n int
	if json.Unmarshal(list.Data[i].MaxModelLen, &n) != nil || n < 0 {
		return 0
	}
	return n
}

// failureReason returns why Oakestra gave up on the engine, or "".
func failureReason(s oakestra.Service) string {
	status, detail := s.CurrentStatus()
	if !isFailure(status) {
		return ""
	}
	if detail == "" {
		return status
	}
	return status + ": " + detail
}

func currentStatus(s oakestra.Service) string {
	status, _ := s.CurrentStatus()
	return status
}

// isFailure reports whether status means the engine will not come up
// without intervention. COMPLETED counts: an engine is never meant to exit.
func isFailure(status string) bool {
	switch status {
	case oakestra.StatusFailed, oakestra.StatusDead, oakestra.StatusCompleted, oakestra.StatusUndeployed,
		oakestra.StatusNoWorkerCapacity, oakestra.StatusNoQualifiedWorkerFound, oakestra.StatusNoNodeFound,
		oakestra.StatusTargetClusterNotFound, oakestra.StatusTargetClusterNotActive,
		oakestra.StatusTargetClusterNoCap, oakestra.StatusNoActiveClusterWithCap:
		return true
	}
	return false
}
