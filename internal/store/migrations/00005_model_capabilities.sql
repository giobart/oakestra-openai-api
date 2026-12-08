-- +goose Up
-- models.capabilities is the JSON array of API families a model serves:
-- "chat" (chat, text completions, embeddings) and "decisions" (vLLM's
-- /v1/systemone and /v1/decisions). Models from before this migration only
-- ever served chat, hence the default. The gateway routes a request only to
-- models with the route's capability, and "decisions" changes the engine
-- argv, so the column is locked while a model is deployed.
-- Owner: deploy.
ALTER TABLE models ADD COLUMN capabilities TEXT NOT NULL DEFAULT '["chat"]';

-- +goose Down
ALTER TABLE models DROP COLUMN capabilities;
