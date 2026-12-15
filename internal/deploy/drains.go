package deploy

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/httpx"
	"github.com/robertjndw/oakestra-openai-api/internal/store"
)

// Drain is a model reference that may still be downloading on a node
// although its deployment was removed. The Oakestra node engine cannot
// cancel a CSI mount in progress, so the node keeps fetching the weights
// until the mount ends; a second copy of the same reference placed there
// meanwhile would download alongside it, and the two have been seen to
// break each other. Until then, CreateDeployment refuses that reference on
// that node.
type Drain struct {
	Cluster   string `json:"cluster"`
	Node      string `json:"node"`
	Reference string `json:"reference"`
	// ModelName is the name of the model when its deployment was removed.
	ModelName string `json:"model_name"`
	// Until is when the node is assumed done with it, in unix ms.
	Until int64 `json:"until"`

	// nodeIP addresses the node's CSI driver, so the loop can see whether
	// the download is still running and end the drain when it is not. It
	// is not reported: the UI places a drain by cluster and node.
	nodeIP string
	// volumeID is the volume the removed deployment published, which is
	// what the driver keys its downloads by.
	volumeID string
}

// putDrain records d, or extends a drain already recorded for the same
// node and reference; it never shortens one, since the earlier download
// may still be running too.
func putDrain(ctx context.Context, tx *sql.Tx, d Drain, deploymentID string) error {
	_, err := tx.ExecContext(ctx,
		`INSERT INTO node_drains (cluster_name, node_name, reference, model_name, deployment_id, until, node_ip)
		 VALUES (?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT (cluster_name, node_name, reference) DO UPDATE SET
		   model_name = excluded.model_name, deployment_id = excluded.deployment_id,
		   until = max(until, excluded.until), node_ip = excluded.node_ip`,
		d.Cluster, d.Node, d.Reference, d.ModelName, deploymentID, d.Until, d.nodeIP)
	if err != nil {
		return fmt.Errorf("deploy: record drain: %w", err)
	}
	return nil
}

// checkDrain returns a 409 when mod's reference is still draining on node.
func (m *Manager) checkDrain(ctx context.Context, tx *sql.Tx, cluster, node string, mod Model, now time.Time) error {
	var until int64
	err := tx.QueryRowContext(ctx,
		`SELECT until FROM node_drains WHERE cluster_name = ? AND node_name = ? AND reference = ? AND until > ?`,
		cluster, node, mod.Reference, store.Millis(now)).Scan(&until)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("deploy: check drain: %w", err)
	}
	return httpx.Conflict("an earlier copy of %s is probably still downloading on node %s; "+
		"Oakestra cannot stop a download in progress, so place it there again after %s, or pick another node",
		mod.Name, node, untilText(store.FromMillis(until), now))
}

// untilText renders a drain's end as a wall clock time and how far off it
// is, e.g. "14:05 UTC (in 25 min)".
func untilText(until, now time.Time) string {
	mins := int((until.Sub(now) + time.Minute - 1) / time.Minute)
	left := fmt.Sprintf("%d min", mins)
	if mins >= 60 {
		left = fmt.Sprintf("%dh%02dm", mins/60, mins%60)
	}
	return fmt.Sprintf("%s UTC (in %s)", until.UTC().Format("15:04"), left)
}

// drains returns the drains that have not ended, soonest end first.
func (m *Manager) drains(ctx context.Context) ([]Drain, error) {
	rows, err := m.db.QueryContext(ctx,
		`SELECT cluster_name, node_name, reference, model_name, until, node_ip, deployment_id
		 FROM node_drains
		 WHERE until > ? ORDER BY until, cluster_name, node_name, reference`, store.Millis(m.now()))
	if err != nil {
		return nil, fmt.Errorf("deploy: list drains: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := []Drain{}
	for rows.Next() {
		var d Drain
		if err := rows.Scan(&d.Cluster, &d.Node, &d.Reference, &d.ModelName, &d.Until,
			&d.nodeIP, &d.volumeID); err != nil {
			return nil, fmt.Errorf("deploy: list drains: %w", err)
		}
		out = append(out, d)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("deploy: list drains: %w", err)
	}
	return out, nil
}

// drainsToCheck returns the drains whose node can be asked whether it is
// still fetching the model: one recorded before node_ip existed cannot be,
// and only ends on its timer.
func (m *Manager) drainsToCheck(ctx context.Context) []Drain {
	ds, err := m.drains(ctx)
	if err != nil {
		m.log.Error("deploy: list drains to check", "err", err)
		return nil
	}
	out := make([]Drain, 0, len(ds))
	for _, d := range ds {
		if d.nodeIP != "" && d.volumeID != "" {
			out = append(out, d)
		}
	}
	return out
}

// ClearDrain ends a drain by hand. The addon only ever assumes a download
// is still running: it cannot see one on a node whose CSI driver it cannot
// read, and Oakestra reports a node's own progress to nobody. An operator
// who knows the node is done with the model says so here, and placing that
// model there is allowed again at once.
func (m *Manager) ClearDrain(ctx context.Context, cluster, node, reference string) error {
	res, err := m.db.ExecContext(ctx,
		`DELETE FROM node_drains WHERE cluster_name = ? AND node_name = ? AND reference = ?`,
		cluster, node, reference)
	if err != nil {
		return fmt.Errorf("deploy: clear drain: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("deploy: clear drain: %w", err)
	}
	if n == 0 {
		return httpx.NotFound("no model is draining on %s/%s for %q", cluster, node, reference)
	}
	m.log.Info("deploy: drain cleared by hand", "cluster", cluster, "node", node, "reference", reference)
	return nil
}

// endDrain removes a drain the loop found to be over.
func (m *Manager) endDrain(ctx context.Context, d Drain) {
	if _, err := m.db.ExecContext(ctx,
		`DELETE FROM node_drains WHERE cluster_name = ? AND node_name = ? AND reference = ?`,
		d.Cluster, d.Node, d.Reference); err != nil {
		m.log.Error("deploy: end drain", "cluster", d.Cluster, "node", d.Node,
			"reference", d.Reference, "err", err)
		return
	}
	m.log.Info("deploy: the node is done with the model, drain ended early",
		"cluster", d.Cluster, "node", d.Node, "reference", d.Reference)
}

// pruneDrains deletes the drains that have ended.
func (m *Manager) pruneDrains(ctx context.Context) {
	if _, err := m.db.ExecContext(ctx, `DELETE FROM node_drains WHERE until <= ?`, store.Millis(m.now())); err != nil {
		m.log.Error("deploy: prune drains", "err", err)
	}
}
