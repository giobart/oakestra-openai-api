# Development

## Demo stack

The demo in the [README](../README.md#quick-start) runs against a fake Oakestra (`ooa-fakeoak`) with
three simulated nodes, one of them without the modelpack CSI driver, and fake engines that echo
canned text. Besides the public API on port 8095 it publishes the admin API on `127.0.0.1:8096` and
the fake Oakestra on `127.0.0.1:10020` (`OOA_PORT`, `OOA_ADMIN_PORT` and `OOA_FAKEOAK_PORT` change
them). The fake's own flags are in `cmd/ooa-fakeoak/doc.go`. The dashboard mock also knows the users
`alice`, `bob`, `carol` and `dave`, password equal to the user name (see `docs/demo.md` in
dashboard-v2).

## Commands

```sh
make help       # list targets
make check      # tidy-check, fmt-check, lint, test-race: what CI runs
make test       # go test -shuffle=on ./...
make build      # every cmd/* into bin/
make vuln       # govulncheck
make fmt        # gofmt + goimports
make smoke      # end-to-end against the running demo stack
make up / make down   # start / stop the demo stack (down also drops its data volume)
```

Frontend (`frontend/addon`). The dashboard packages come from GitHub Packages, which needs a token
with `read:packages` even for public packages. pnpm ignores credentials in the repo's `.npmrc`, so
set it once in your user config:

```sh
pnpm config set --global //npm.pkg.github.com/:_authToken "$(gh auth token)"
cd frontend/addon
pnpm install
pnpm typecheck && pnpm lint && pnpm test && pnpm build
pnpm dev        # Vite dev server on port 5182
```

The dev server proxies `/api` to `OPENAI_API_DEV_API`, which defaults to `http://127.0.0.1:8080`.
Point it at the backend's admin listener; with the demo stack running that is
`OPENAI_API_DEV_API=http://127.0.0.1:8096 pnpm dev`.

To build against unreleased dashboard changes, run `pnpm pack:local` in dashboard-v2, then
`pnpm deps:local` here. It installs the packed tarballs without touching `pnpm-workspace.yaml` or
the lockfile; `pnpm deps:published` switches back. Set `DASHBOARD_DIR` if the dashboard isn't next
to this repository's main checkout.

See [AGENTS.md](../AGENTS.md) for the code layout, conventions and invariants.
