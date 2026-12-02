-- +goose Up
-- user_access: per dashboard user grant and token quota override, keyed by
-- the user name the system manager vouches for (JWT sub). A row may exist
-- only for a quota override: whether granted matters depends on the
-- access_policy setting, which decides on its own under "everyone".
--   granted         1 lets the user in under the "granted" policy
--   quota_override  1 makes token_quota the user's limit instead of the
--                   default (quota_default setting) or an admin's unlimited
--   token_quota     tokens per quota window; read only when quota_override,
--                   and NULL there means unlimited
-- Owner: auth.
CREATE TABLE user_access (
    username       TEXT PRIMARY KEY,
    granted        INTEGER NOT NULL DEFAULT 0,
    quota_override INTEGER NOT NULL DEFAULT 0,
    token_quota    INTEGER,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL
);

-- api_keys gain an owner, the dashboard user who created the key. Keys from
-- before this migration keep owner '' and stay admin-managed: always valid
-- and never quota-limited. owner_admin records whether the owner was an
-- admin at creation, so such a key works under any policy.
-- Owner: auth.
ALTER TABLE api_keys ADD COLUMN owner TEXT NOT NULL DEFAULT '';
ALTER TABLE api_keys ADD COLUMN owner_admin INTEGER NOT NULL DEFAULT 0;
CREATE INDEX api_keys_owner ON api_keys (owner);

-- usage.username is the key owner or the playground user ('' for keys
-- without an owner). The (username, time) index serves the quota sum over
-- a rolling window and the per-user Usage filter.
-- Owner: gateway.
ALTER TABLE usage ADD COLUMN username TEXT NOT NULL DEFAULT '';
CREATE INDEX usage_user_time ON usage (username, time);

-- +goose Down
DROP INDEX usage_user_time;
ALTER TABLE usage DROP COLUMN username;
DROP INDEX api_keys_owner;
ALTER TABLE api_keys DROP COLUMN owner_admin;
ALTER TABLE api_keys DROP COLUMN owner;
DROP TABLE user_access;
