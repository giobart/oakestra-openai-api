-- +goose Up
-- deployments.max_model_len is the context length the engine reported in
-- the max_model_len of its /v1/models answer, or 0 while unknown (not
-- probed yet, or an engine such as llama.cpp that does not report it).
-- vLLM settles it at startup (--max-model-len=auto), so it can differ
-- between deployments of one model. Retry resets it, since the next engine
-- may settle on another value.
-- Owner: deploy.
ALTER TABLE deployments ADD COLUMN max_model_len INTEGER NOT NULL DEFAULT 0;

-- +goose Down
ALTER TABLE deployments DROP COLUMN max_model_len;
