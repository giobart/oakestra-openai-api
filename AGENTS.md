# AGENTS.md

Oakestra OpenAI API addon: define LLM models, place them on nodes by hand, serve them behind one
OpenAI-compatible endpoint. Go 1.26 module `github.com/robertjndw/oakestra-openai-api`,
`CGO_ENABLED=0`, env prefix `OOA_`, addon name `openai-api`, Tailwind prefix `oai`.
README.md is the user documentation; keep its configuration table in sync with
`internal/config/config.go`.

## Commands

```sh
make check      # tidy-check, fmt-check, lint, test-race: must pass before you are done
make fmt        # gofmt + goimports
make test       # go test -shuffle=on ./...
make build      # every cmd/* into bin/
make vuln       # govulncheck
make up / down  # compose demo stack (needs ../dashboard-v2 running via compose.dev.yml and
                # NODE_AUTH_TOKEN set for the UI build)
make smoke      # deploy/smoke.sh against the running demo stack
```

Frontend, in `frontend/addon`. `@oakestra/dashboard-sdk`, `@oakestra/ui` and
`@oakestra/eslint-config` come from GitHub Packages. The registry needs a token even for public
packages and pnpm ignores credentials in the repo's `.npmrc`, so set it once with
`pnpm config set --global //npm.pkg.github.com/:_authToken "$(gh auth token)"`. Docker builds take
it as the build secret `NODE_AUTH_TOKEN`, which compose reads from the environment variable of that
name. To build against unreleased dashboard changes, run `pnpm pack:local` in dashboard-v2 and then
`pnpm deps:local` here (set `DASHBOARD_DIR` if the dashboard isn't next to this repository's main
checkout); `pnpm deps:published` switches back. Never commit `overrides` or local paths in
`pnpm-workspace.yaml` or `pnpm-lock.yaml`.

```sh
pnpm install && pnpm typecheck && pnpm lint && pnpm test && pnpm build
```

`pnpm build` must finish without `oakestra-addon:classes` warnings. The UI is written against the
dashboard's addon guides (`docs/addons/` in dashboard-v2): pages are `Page` + `QueryState`,
collections `DataList`, settings one routed sub-page per topic (`pages/settings/`, tabs from
`SettingsFrame`), each a `SettingsForm` with "Save changes", dialogs `FormDialog`,
data through `useAddonClient`/`useAddonMutation` in `src/api.ts` (no raw `fetch`), tests with
`renderInHost` and `createFakeBackend` from `@oakestra/dashboard-sdk/testing`. Every class starts
with the `oai:` prefix, variants after it (`oai:md:flex`).

Tools (golangci-lint, govulncheck) are pinned in `tools/go.mod` and run via
`go tool -modfile=tools/go.mod`; never add them to the root `go.mod`.

Demo: in `../dashboard-v2` run `docker compose -f compose.dev.yml up -d --build` (at the commit in
`DASHBOARD_REF`, which CI's smoke job uses), then here
`NODE_AUTH_TOKEN=$(gh auth token) docker compose up -d --build`. Dashboard at http://localhost:8080 (Admin / Admin), public API at
:8095. The fake Oakestra has simulated nodes and engines that echo canned text.

## Layout and ownership

```
cmd/ooa-server        wiring only
cmd/ooa-fakeoak       fake Oakestra with simulated nodes and fake engines
internal/config       env parsing and validation
internal/store        SQLite, migrations, settings (keys listed in settings.go)
internal/httpx        JSON helpers, error envelope, middleware, Serve
internal/oakestra     Oakestra clients (system manager, p2p node socket), SLA builder, oakestratest fakes
internal/modelpack    reads ModelPack artifacts from their OCI registry; registry facts in doc.go
internal/modelcsi     ModelPack CSI driver: async-mount and status keys, pull progress over gRPC; facts in doc.go
internal/catalog      ready-made models, read live from the oakestra-modelpack-models repo; facts in doc.go
internal/deploy       owns tables models, deployments and node_drains; lifecycle loop, port allocation
internal/scheduler    Strategy, registry, least-inflight; stdlib only
internal/gateway      owns table usage; /v1 proxy; endpoint table fed by SetEndpoints
internal/auth         owns tables api_keys and user_access; access policy, quotas, token introspection
internal/api          admin REST handlers (/admin/v1)
frontend/addon        UI addon
```

Import direction: `cmd -> api -> {deploy, gateway, auth, scheduler, catalog} -> {oakestra, modelpack,
modelcsi, store, httpx, config}`. Rules that follow from it:

- Only `internal/oakestra` builds requests to Oakestra.
- `gateway` never imports `deploy`; `cmd` wires `deploy.Manager.OnChange` to
  `gateway.SetEndpoints` and `gateway.OnUpstreamFailure` to the loop's kick.
- `scheduler` imports only the standard library.
- Only `internal/modelcsi` talks to the CSI driver's status endpoint; `deploy` uses it through the
  `deploy.PullStatus` interface, which `cmd` wires. `modelcsi` imports no other internal package.
- A table is written only by its owner package; the `settings` table goes through `store`.

## Conventions

- Every package has a `doc.go`; update it when behaviour changes.
- Errors for HTTP go through the `httpx` helpers and the error envelope. The `/v1` gateway renders
  OpenAI-shaped errors itself (`internal/gateway/errors.go`).
- Timestamps are unix milliseconds (`store.Millis`, `store.FromMillis`).
- Tests use the standard library only and run against `oakestratest`, not a real Oakestra.
- No em dashes or en dashes anywhere (code, docs, commits); use plain hyphens or rephrase.
- Comments explain why, not what, and never announce that something was changed.
- Conventional Commits: `type: subject`, lowercase, no trailing period (`feat`, `fix`, `refactor`,
  `docs`, `chore`, `test`, `build`).
- Never stage or commit unless asked.
- If `CLAUDE.md` is a symlink to this file, edit `AGENTS.md`.

## Oakestra wire traps

Recorded in `internal/oakestra/doc.go`; read it before touching the client. In short: login and
refresh shapes, `POST /api/application/` returns all applications and 409 means it exists, service
creation answers 200 even when a service failed (`failed_services`), nodes come from each cluster's
resource abstractor and not the system manager, deleting a missing service answers 500, direct
constraints match cluster and node names, SLA `cmd` replaces ENTRYPOINT and CMD, SLA `code` goes
to containerd unnormalized so images must carry their registry (`QualifyImage`), a volume's
`config` reaches the CSI driver as VolumeContext, and the scheduler only places a service on a node
that advertises every CSI driver its volumes name. The node engine gives a CSI publish one hour
(older ones 2 minutes) and never unpublishes a failed one; with `<driver>/async-mount` the driver keeps pulling, which
`internal/modelcsi/doc.go` spells out.

In a p2p network (`ORCHESTRATION_PLANE=p2p`) the addon uses `oakestra.P2PClient` over the node's
Unix socket instead; its wire facts are in the same `doc.go`. The rest of the code only sees
`oakestra.Client` and must not branch on the plane, except `cmd` (which client) and `config`
(which variables are required, default admin auth).

In a p2p network (`ORCHESTRATION_PLANE=p2p`) the addon uses `oakestra.P2PClient` over the node's
Unix socket instead; its wire facts are in the same `doc.go`. The rest of the code only sees
`oakestra.Client` and must not branch on the plane, except `cmd` (which client) and `config`
(which variables are required, default admin auth).

## Invariants

- Nothing is deleted because a node vanished from a listing. Only the user removes deployments.
- The Oakestra service id is persisted before an instance is deployed, so a crash in between
  never leaks a service.
- `volume_id` is unique per deployment and never starts with `pvc-`.
- Nothing from `/admin` is served on the public listener, and the two listeners must differ.
- `/v1` responses carry no node or deployment details unless `OOA_DEBUG_HEADERS` is set.
- Engine host ports are unique per node IP (`UNIQUE(node_ip, host_port)` is the allocator).
- A failed deployment is never retried automatically; Retry is the user's decision. That holds when
  the node keeps downloading in the background too. A schedule timeout only stops waiting: the
  service stays, and the row resumes if the engine comes up late.
- Model pull progress lives in memory only and never appears on `/v1`.
