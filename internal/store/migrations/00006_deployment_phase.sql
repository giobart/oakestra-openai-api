-- +goose Up
-- deployments gain a display phase that splits the long scheduling state
-- by what Oakestra reports (placing, sending, downloading) and names the
-- step of the other states. It is for people only: the lifecycle runs on
-- state. phase_since is when the phase last changed, 0 while phase is ''.
-- Owner: deploy.
ALTER TABLE deployments ADD COLUMN phase TEXT NOT NULL DEFAULT '';
ALTER TABLE deployments ADD COLUMN phase_since INTEGER NOT NULL DEFAULT 0;
UPDATE deployments SET phase = CASE state
        WHEN 'pending' THEN 'creating'
        WHEN 'scheduling' THEN 'placing'
        WHEN 'starting' THEN 'loading'
        WHEN 'deleting' THEN 'stopping'
        ELSE '' END;
UPDATE deployments SET phase_since = state_since WHERE phase != '';

-- node_drains: a model reference that may still be downloading on a node
-- after its deployment was removed. The node engine cannot cancel a CSI
-- mount in progress, so the download goes on until it ends or times out,
-- and a second copy placed there meanwhile would download alongside it.
-- Keyed by reference and not by model id, because a model deleted and
-- created again under the same reference is the same download.
--   model_name     the model's name when the drain began, for messages
--   deployment_id  the removed deployment, for logs; nothing refers to it
--   until          unix ms after which the node is assumed done with it
-- Owner: deploy.
CREATE TABLE node_drains (
    cluster_name  TEXT NOT NULL,
    node_name     TEXT NOT NULL,
    reference     TEXT NOT NULL,
    model_name    TEXT NOT NULL,
    deployment_id TEXT NOT NULL,
    until         INTEGER NOT NULL,
    PRIMARY KEY (cluster_name, node_name, reference)
);

-- +goose Down
DROP TABLE node_drains;
ALTER TABLE deployments DROP COLUMN phase_since;
ALTER TABLE deployments DROP COLUMN phase;
