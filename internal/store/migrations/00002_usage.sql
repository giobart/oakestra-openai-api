-- +goose Up
-- usage: one row per /v1 request that named a model the gateway knows, and
-- per playground chat. Rows are append-only and pruned by age, so there is
-- no primary key beyond SQLite's rowid.
--   source         'api_key' or 'playground'
--   api_key_id     '' for the playground
--   model          the name the client asked for, "auto" included
--   served_model   the model that answered; '' when no engine answered
--   deployment_id, cluster_name, node_name   '' when no engine answered
--   status         HTTP status the client saw; 499 when it went away first
--   ttft_ms        time to the first response byte; 0 when none arrived
-- The (api_key_id, time) index serves the Usage page filter by key.
-- Owner: gateway.
CREATE TABLE usage (
    time              INTEGER NOT NULL,
    source            TEXT NOT NULL,
    api_key_id        TEXT NOT NULL DEFAULT '',
    endpoint          TEXT NOT NULL,
    model             TEXT NOT NULL,
    served_model      TEXT NOT NULL DEFAULT '',
    deployment_id     TEXT NOT NULL DEFAULT '',
    cluster_name      TEXT NOT NULL DEFAULT '',
    node_name         TEXT NOT NULL DEFAULT '',
    status            INTEGER NOT NULL,
    prompt_tokens     INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    ttft_ms           INTEGER NOT NULL DEFAULT 0,
    duration_ms       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX usage_time ON usage (time);
CREATE INDEX usage_key_time ON usage (api_key_id, time);

-- +goose Down
DROP INDEX usage_key_time;
DROP INDEX usage_time;
DROP TABLE usage;
