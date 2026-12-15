-- +goose Up
-- node_drains.node_ip is the address of the node the drain is on, so the
-- loop can ask that node's CSI driver whether the download it waits for is
-- still running. The deployment is gone by then, so its address cannot be
-- looked up any more. Empty for drains recorded before this column, which
-- therefore only end on their timer.
-- Owner: deploy.
ALTER TABLE node_drains ADD COLUMN node_ip TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE node_drains DROP COLUMN node_ip;
