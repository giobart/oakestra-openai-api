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
}

// putDrain records d, or extends a drain already recorded for the same
// node and reference; it never shortens one, since the earlier download
// may still be running too.
func putDrain(ctx context.Context, tx *sql.Tx, d Drain, deploymentID string) error {
	_, err := tx.ExecContext(ctx,
		`INSERT INTO node_drains (cluster_name, node_name, reference, model_name, deployment_id, until)
		 VALUES (?, ?, ?, ?, ?, ?)
		 ON CONFLICT (cluster_name, node_name, reference) DO UPDATE SET
		   model_name = excluded.model_name, deployment_id = excluded.deployment_id,
		   until = max(until, excluded.until)`,
		d.Cluster, d.Node, d.Reference, d.ModelName, deploymentID, d.Until)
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
		`SELECT cluster_name, node_name, reference, model_name, until FROM node_drains
		 WHERE until > ? ORDER BY until, cluster_name, node_name, reference`, store.Millis(m.now()))
	if err != nil {
		return nil, fmt.Errorf("deploy: list drains: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := []Drain{}
	for rows.Next() {
		var d Drain
		if err := rows.Scan(&d.Cluster, &d.Node, &d.Reference, &d.ModelName, &d.Until); err != nil {
			return nil, fmt.Errorf("deploy: list drains: %w", err)
		}
		out = append(out, d)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("deploy: list drains: %w", err)
	}
	return out, nil
}

// pruneDrains deletes the drains that have ended.
func (m *Manager) pruneDrains(ctx context.Context) {
	if _, err := m.db.ExecContext(ctx, `DELETE FROM node_drains WHERE until <= ?`, store.Millis(m.now())); err != nil {
		m.log.Error("deploy: prune drains", "err", err)
	}
}
