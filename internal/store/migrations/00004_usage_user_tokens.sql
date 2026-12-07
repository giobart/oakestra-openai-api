-- +goose Up
-- The quota sum runs before every proxied request whose cache entry has
-- expired. Carrying the token columns in the index lets SQLite answer it from
-- the index alone instead of reading each matching row from the table.
-- Owner: gateway.
DROP INDEX usage_user_time;
CREATE INDEX usage_user_time ON usage (username, time, prompt_tokens, completion_tokens);

-- +goose Down
DROP INDEX usage_user_time;
CREATE INDEX usage_user_time ON usage (username, time);
