# oakestra-openai-api

An [Oakestra](https://oakestra.io) addon that serves LLMs behind one OpenAI-compatible endpoint, plus
vLLM's structured decision endpoints.

It is the manual sibling of the AI coordinator: nothing is planned or placed for you. You define
models (a ModelPack OCI reference plus an engine image, vLLM by default), pick in the dashboard
which node each one runs on, and the addon deploys the engine there through Oakestra and waits
until it answers. Clients call `/v1/chat/completions` with an API key. `model` is a model name, or
`auto` to let a scheduler strategy pick among the models you marked as eligible. Models that serve
decisions are called through `/v1/systemone` and `/v1/decisions` the same way.

![Placement page: models on worker nodes, routed from the OpenAI API gateway](docs/images/placement.png)

## Architecture

```
 Browser -> dashboard nginx -> addonui-openai-api (nginx, /api -> /admin) --+
                                                                            v (admin listener :8081)
 External clients -- :8095 /v1 (API key) --------------------------->  root_ooa  (Go binary, SQLite in /data)
                                                                        deploy loop -> Oakestra client -> system manager
                                                                        gateway + scheduler -> engines
 ===================== engines are reached at http://<node ip>:<host port> =====================
 WORKERS    Oakestra service "<model><hash>" per deployment, pinned to the chosen node, port 18000-18999
            model weights mounted by the modelpack CSI driver at /model
```

The backend has two listeners. The public one (container port 8080) serves `/v1/*`, `/healthz` and
`/readyz`. The admin one (container port 8081) serves `/admin/v1` and `/healthz` for the dashboard
UI, which reaches it as `root_ooa:8081`; clients never should.

A loop runs every `OOA_POLL_INTERVAL` and moves each deployment one step: create the Oakestra
service, wait for the instance, probe the engine. Nothing is retried automatically. Addon
containers are not on the Oakestra overlay, so each engine is published on a host port of its node
and the gateway calls `http://<node ip>:<host port>` with that engine's own key; without the key
the open port would bypass your API keys. Clients never see nodes, deployments or engine keys
unless `OOA_DEBUG_HEADERS=true`.

## Quick start (demo on a laptop)

The demo runs against a fake Oakestra (`ooa-fakeoak`) with three simulated nodes, one of them
without the modelpack CSI driver, and fake engines that echo canned text. Nothing real is deployed
and no model is downloaded.

Prerequisites: Docker with Compose, a checkout of
[dashboard-v2](https://github.com/oakestra/dashboard-v2) for its dev stack, and a GitHub token
with `read:packages` (the UI build installs `@oakestra/*` from GitHub Packages; `gh auth token`
works).

```sh
# 1. The dashboard with its mock system manager and mock addons manager
cd ../dashboard-v2
docker compose -f compose.dev.yml up -d --build

# 2. This addon: fake Oakestra, backend, UI container, and a one-shot that registers the addon
cd ../oakestra-openai-api
NODE_AUTH_TOKEN=$(gh auth token) docker compose up -d --build
```

Then open <http://localhost:8080> and log in as `Admin` with the password `Admin` (the dashboard
mock also knows `alice`, `bob`, `carol` and `dave`, password equal to the user name; see
`docs/demo.md` in dashboard-v2).

The addon's **Overview** page shows what is deployed, the traffic of the last 24 hours, the
endpoint URL and snippets to try it, and says what to do next until something is set up.

![Overview page of the addon](docs/images/overview.png)

1. Open **OpenAI API** in the sidebar, then **Models**, and create a model: a name such as
   `demo-small`, any reference such as `registry.example.com/models/demo:1b`, memory 4096 MB.
2. Open **Placement**, drag the model onto a node (or use + on the node) and press **Apply**. A
   node that cannot take the model says why. Lines from the gateway at the top show which nodes
   serve traffic: solid once a deployment is ready, dashed while it starts.
3. Open **API keys**, create a key and copy it. It is shown once.
4. Call the endpoint (port 8095 is the public listener):

```sh
export OOA_KEY=sk-ooa-...

curl http://localhost:8095/v1/chat/completions \
  -H "Authorization: Bearer $OOA_KEY" -H "Content-Type: application/json" \
  -d '{"model":"demo-small","messages":[{"role":"user","content":"Hello"}]}'

# "auto" lets the scheduler pick; "stream":true (with curl -N) streams the answer
curl -N http://localhost:8095/v1/chat/completions \
  -H "Authorization: Bearer $OOA_KEY" -H "Content-Type: application/json" \
  -d '{"model":"auto","stream":true,"messages":[{"role":"user","content":"Hello"}]}'
```

Stop everything with `docker compose down -v` here and in `../dashboard-v2`. `make smoke` runs the
same flow without a browser. The demo also publishes the admin API on `127.0.0.1:8096` and the fake
Oakestra on `127.0.0.1:10020` (`OOA_PORT`, `OOA_ADMIN_PORT` and `OOA_FAKEOAK_PORT` change them).

Only admins create and edit models, change the placement and open Settings. Playground and API keys
are open to the users the access policy allows (see [Access and quotas](#access-and-quotas)).

## Using the API

Base URL: `http://<host>:8095/v1` (or your `OOA_PUBLIC_URL`). Every `/v1` call needs
`Authorization: Bearer sk-ooa-...`.

| Route | Notes |
|---|---|
| `POST /v1/chat/completions` | streaming (SSE) supported |
| `POST /v1/completions` | streaming supported |
| `POST /v1/embeddings` | model must serve embeddings (an explicitly named chat model is still passed to the engine) |
| `POST /v1/systemone` | structured decisions, needs vLLM 0.32 or newer; plain JSON, no streaming; model must serve decisions |
| `POST /v1/decisions` | structured decisions on a plain input, needs vLLM 0.33 or newer; same rules |
| `GET /v1/models` | models with at least one ready deployment, plus `auto` when some eligible model is ready; each carries a `capabilities` list (`chat`, `embeddings`, `decisions`), a `features` list (`tools`, `reasoning`) and, when the engines report one, `max_model_len` |
| `GET /v1/models/{id}` | one of the above, else 404 `model_not_found` |
| `GET /healthz`, `GET /readyz` | no key needed |

`model` is a model name or `auto`. A name routes to that model's ready deployments, least busy
first. `auto` routes among the ready deployments of models with "eligible for auto" set, ranked by
the configured strategy; if the strategy fails or takes longer than 2 seconds the gateway falls back
to `least-inflight`. If connecting to an engine fails before any response, the next candidate is
tried, up to `OOA_MAX_ATTEMPTS`, and the failed engine goes to the back of the line for 15 seconds.

A model serves the API families listed in its capabilities. Naming a model on a route it does not
serve answers 400 `model_not_supported`, and `auto` only considers models that serve the route.
See [Decision models](docs/models.md#decision-models).

Errors use the OpenAI shape `{"error":{"message","type","param","code"}}`:

| Status | `code` | Meaning |
|---|---|---|
| 401 | `invalid_api_key` | missing, wrong or revoked key, or its owner no longer has access |
| 429 | `insufficient_quota` | the key owner's token quota for the window is used up |
| 400 | `invalid_json` | body is not a JSON object |
| 400 | `missing_required_parameter` | no `model` |
| 413 | `request_too_large` | body over `OOA_MAX_BODY_BYTES` |
| 404 | `model_not_found` | no such model |
| 400 | `model_not_supported` | the model does not serve this route (for example a chat-only model on `/v1/systemone`) |
| 404 | `not_found` | unknown `/v1` route (the key is checked first, so without one it is 401) |
| 503 | `no_deployment_available` | the model exists (or you asked for `auto`) but nothing is ready |
| 502 | `upstream_unreachable` | every tried engine failed to connect |
| 500 | `internal_error` | unexpected gateway error |

### Playground

Users with access (see below) can chat with any ready model or `auto` on the Playground page,
without an API key. A Chat | Decision switch (`?mode=decision`) sends decision requests to models
that serve decisions instead. Each mode routes like its public endpoint (`/v1/chat/completions` or
`/v1/systemone`) and counts against the user's limit.
Each reply shows its time, time to first token and tokens per second, and "Copy as curl" turns the
conversation into a request for the public endpoint.

A model's thinking shows above its answer and folds away once the answer starts. It comes from the
`reasoning` (or `reasoning_content`) field of an engine with a reasoning parser, or from a
`<think>...</think>` block in the reply, and is never sent back to the model. Switching off "Think
before answering" sends `chat_template_kwargs: {"enable_thinking": false}`, which Qwen3 and other
models with a thinking mode honor.

### Usage

The Usage page shows requests, tokens, error rate, time to first token and output speed for the
last 24 hours, 7 days or 30 days, per source (API keys or Playground), API key, model, node or
(admins only) user. Output speed is completion tokens over total request time, so it includes
prompt processing. Users who are not admins only see their own requests.

The gateway records every request that named a known model and keeps it for 31 days. Token counts
come from the engine's `usage` object (decision requests report `input_tokens` and `output_tokens`,
counted as prompt and completion tokens); for streamed completions the gateway asks for it with
`stream_options.include_usage` and drops that extra chunk unless the client asked for it too.

### Access and quotas

Admins can always use the Playground and create API keys. For everyone else, the policy on the
Settings page decides:

| Policy | UI label | Who has access |
|---|---|---|
| `admins` (default) | Administrators only | admins |
| `granted` | Selected users | admins and the users switched on in the Users table |
| `everyone` | All dashboard users | every dashboard user |

A key belongs to the user who created it. Users see and revoke their own keys, admins see all of
them. Keys without an owner (created before access control existed) count as admin-managed and are
never limited. A user who loses access gets 401 on their keys, but the keys are not revoked and
work again once access is back.

Limits count prompt plus completion tokens over a rolling window of 1, 7 or 30 days, the same for
everyone. The default limit applies to every user who is not an admin; any user, admins included,
can get their own limit or none. Over the limit, keys and the Playground get 429
`insufficient_quota` until older usage drops out of the window. The check runs before a request
starts, so the request that crosses the limit still finishes.

If the admin's token may read the system manager's user list, users are picked from it; otherwise
you type their names.

## Models page

"Add model" first shows the catalog: the chat and decision models of
[oakestra-modelpack-models](https://github.com/robertjndw/oakestra-modelpack-models) (set by
`OOA_CATALOG_REPO`), each with its use cases, download size, the memory and GPU a node needs, its
context length and license. A decision model is added with Serves set to Decisions. The list is read from GitHub and the model registry and cached for an
hour; a model whose build has not been published yet is left out. "Add" opens the dialog filled in
for that model, and "Add your own" opens it empty.

| Field | Meaning |
|---|---|
| Name | The value clients pass as `model`. Unique; `auto` is reserved. Also the name the engine serves. |
| ModelPack reference | OCI reference of the model, passed to the CSI driver. Saving checks the registry: a reference that does not exist or is not a ModelPack model is refused. A private repository or an unreachable registry only logs a warning, since the node may hold credentials the addon lacks. |
| Engine image | Container image of the engine. Empty means `OOA_DEFAULT_ENGINE_IMAGE` (vLLM). A short Docker Hub name such as `vllm/vllm-openai` is sent to Oakestra as `docker.io/vllm/vllm-openai`, because the node engine's containerd does not add the registry itself. |
| Extra engine arguments | One per line, appended to the engine command. |
| Command override | Optional argv, one element per line, for engines other than vLLM. |
| Memory, GPUs | Resources requested in the SLA. Memory is entered in GB or MB. A new model asks for 1 GPU, which the default vLLM image needs. |
| Serves | What the model answers: Chat (chat, completions), Embeddings (`/v1/embeddings`) and/or Decisions (`/v1/systemone`, `/v1/decisions`). Defaults to Chat. Locked while the model has deployments. |
| Eligible for auto | Whether `auto` may route to this model. |

The dialog reads the model's size, context length and chat template from its registry and suggests
memory, GPUs and engine arguments. [docs/models.md](docs/models.md) covers how those are worked
out, the engine command and its override, memory on GPUs that share it with the host, context
length, decision models, and the labels and container port that only the admin API sets.

While a model has deployments only "eligible for auto" and labels can be edited. A model can be
deleted once its deployments are removed.

## Deployment states

| State | Phase | Meaning |
|---|---|---|
| `pending` | `creating` | Row created. The addon creates (or adopts) the Oakestra service and deploys an instance. |
| `scheduling` | `placing` | Oakestra is choosing the cluster and node (`REQUESTED`, `CLUSTER_SCHEDULED`). |
| | `sending` | The instance was handed to the node (`NODE_SCHEDULED`). |
| | `downloading` | The node pulls the engine image, downloads the model and creates the container (`INSTANTIATION`). It is usually the longest step. Oakestra reports no progress for it; with `OOA_MODEL_CSI_STATUS_PORT` set the addon asks the CSI driver on the node and shows how much of the model has arrived (see below). The whole `scheduling` state times out after `OOA_SCHEDULE_TIMEOUT`. |
| `starting` | `loading` | The container runs and the engine loads the model; waiting for `/health` and `/v1/models`. Times out after `OOA_STARTUP_TIMEOUT`. |
| `ready` | | Serving. Probed every tick; three failures in a row make it `unhealthy`. |
| `unhealthy` | | Not routed. Becomes `ready` again on the first successful probe. |
| `failed` | | Stays until you act. The error is shown. |
| `deleting` | `stopping` | The Oakestra service is being deleted, then the row. |

The UI shows the phase and how long it has lasted, or the download percentage once it is known. The admin API returns it as `phase` and
`phase_since` (unix ms) on each deployment.

While a model downloads, and the driver's status endpoint is configured, the admin API also returns
`pull`: `{"state": "pulling" | "done", "downloaded_bytes", "total_bytes", "layers_done",
"layers_total"}`. `total_bytes` is 0 until the driver knows the size. `pull` is left out when
nothing is known: polling is off, the node's driver did not answer, or it does not list the volume.
It is read from the nodes on every tick, kept in memory only, and never appears on `/v1`.

The node engine gives a model mount one hour (older node engines: 2 minutes). A model that takes
longer fails the deployment, but with `OOA_MODEL_CSI_ASYNC_MOUNT` (the default) the driver keeps downloading in the background. The
error then says so, and the addon keeps showing the download's progress on the failed deployment
until it ends. Nothing is retried on its own: press Retry, during the download or after it, and the
new attempt picks up the same download (the deployment id is the volume id, and Retry keeps it), so
nothing is fetched twice. A deployment that failed on `OOA_SCHEDULE_TIMEOUT` while downloading
keeps showing the progress the same way, because the node engine cannot cancel a mount in progress.

Retry is only offered for failed deployments. It clears the error and starts again from `pending`.
Remove deletes the Oakestra service and then the deployment, in any state. Nothing is ever removed
because a node vanished from a listing; if the node is gone, the deployment fails or turns unhealthy
and waits for you.

Removing a deployment while it is `sending` or `downloading` does not stop the download: the
Oakestra node engine cannot cancel a model mount in progress, so the node keeps downloading until
the mount finishes or fails. To avoid a second copy downloading alongside it, placing the same
model reference on that node again is refused (HTTP 409) for `OOA_SCHEDULE_TIMEOUT` after the
removal. Other nodes and other models are not affected, and deleting and re-creating the model does
not lift the block. The placement page shows these nodes with the time the block ends. The same
applies when you remove a failed deployment whose node is still downloading in the background,
unless the addon already saw that download end.

## Configuration

All variables are optional except the service account, and in a p2p network that one is not used
either. Durations use Go syntax (`5s`, `15m`).

| Variable | Default | Meaning |
|---|---|---|
| `OOA_LISTEN` | `:8080` | Public listener (`/v1`, `/healthz`). |
| `OOA_ADMIN_LISTEN` | `:8081` | Admin listener (`/admin/v1`). Must differ from `OOA_LISTEN`. Only the UI container should reach it. |
| `OOA_PUBLIC_URL` | empty | Base URL clients use for `/v1`, shown in the UI. The UI falls back to its own origin. |
| `OOA_DATA_DIR` | `/data` | Directory of the SQLite database. |
| `OOA_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |
| `ORCHESTRATION_PLANE` | empty | Set by Oakestra on every addon container: `root`, `cluster` or `p2p`. `p2p` switches the addon to the node API socket; anything else means the system manager. |
| `OAKESTRA_API_SOCKET` | empty | Set by Oakestra in a p2p network: the Unix socket of the local node's API. Required when the plane is `p2p`. |
| `OOA_OAKESTRA_API` | `http://system_manager:10000` | System manager base URL. Not used in a p2p network. |
| `OOA_OAKESTRA_USER` | none, required | Service account user. Not used in a p2p network. |
| `OOA_OAKESTRA_PASSWORD` | none, required | Service account password. Not used in a p2p network. |
| `OOA_OAKESTRA_ORG` | empty | Organization name at login; empty means root. |
| `OOA_CLUSTER_ABSTRACTOR_PORT` | `11012` | Port of each cluster's resource abstractor, reached at the cluster IP. |
| `OOA_CLUSTER_ABSTRACTOR_OVERRIDES` | empty | Abstractor base URL per cluster name or id, as `name=url,name2=url2`, for clusters whose advertised IP is not reachable. |
| `OOA_APP_NAME` | `openaiapi` | Name of the one Oakestra application that owns every engine service. `^[a-zA-Z0-9]{1,32}$`. |
| `OOA_APP_NS` | `ooa` | Namespace of that application. Same pattern. |
| `OOA_ENGINE_PORT_RANGE` | `18000-18999` | Host ports engines are published on, per node IP. |
| `OOA_DEFAULT_ENGINE_IMAGE` | `docker.io/vllm/vllm-openai:v0.34.0` | Prefilled engine image. Pinned because the default argv is written against that vLLM. |
| `OOA_CATALOG_REPO` | `robertjndw/oakestra-modelpack-models` | GitHub repository (`owner/name`) whose `models/*.yaml` the Models page offers as ready-made models. Empty turns the catalog off. |
| `OOA_CATALOG_REF` | `main` | Branch, tag or commit of that repository. |
| `OOA_MODEL_CSI_DRIVER` | `model.csi.modelpack.org` | CSI driver name. Must equal the name the driver reports on the nodes. |
| `OOA_MODEL_CSI_REF_KEY` | `model.csi.modelpack.org/reference` | Volume attribute that carries the OCI reference. |
| `OOA_MODEL_CSI_ASYNC_MOUNT` | `true` | Adds `<driver>/async-mount: "true"` to the model volume, so the driver keeps downloading when the node engine gives up on a mount, and Retry resumes the download. |
| `OOA_MODEL_CSI_STATUS_PORT` | `0` | Port of the driver's `external_csi_endpoint` on every node, polled at each node's IP for download progress. `0` turns polling off. |
| `OOA_MODEL_CSI_STATUS_TOKEN` | empty | The driver's `external_csi_authorization`, sent with every progress request. Travels in plaintext. |
| `OOA_MODEL_MOUNT_PATH` | `/model` | Where the model appears inside the engine. Absolute path. |
| `OOA_POLL_INTERVAL` | `5s` | Period of the deployment loop (minimum 100ms). |
| `OOA_SCHEDULE_TIMEOUT` | `15m` | Wait for Oakestra to report RUNNING, including the model pull. |
| `OOA_STARTUP_TIMEOUT` | `30m` | Wait for the engine to answer its health probe. |
| `OOA_SCHEDULER` | `least-inflight` | Strategy for `auto`, used to seed the setting on first start. The Settings page changes it afterwards. |
| `OOA_MAX_ATTEMPTS` | `3` | Candidates tried per request when connecting fails before any response. |
| `OOA_MAX_BODY_BYTES` | `16MiB` | Cap for `/v1` request bodies. Plain bytes or a `KiB`/`MiB`/`GiB` suffix. |
| `OOA_DEBUG_HEADERS` | `false` | Adds deployment and node headers to `/v1` responses. Reveals topology. |
| `OOA_AUTH_URL` | `http://system_manager:10000/api` | API base used to validate dashboard tokens (`GET <url>/user/<sub>`). Not used in a p2p network. |
| `OOA_ADMIN_AUTH` | `introspect`, or `headers` in a p2p network | `introspect` validates the dashboard token with the system manager. `headers` takes the user from `X-Oakestra-User` and `X-Oakestra-Roles`, which a p2p node sets; it is refused outside a p2p network. `none` treats every admin request as Admin. Tests only. |

The server logs a warning at start for `OOA_ADMIN_AUTH=none`, for Admin/Admin as service account,
for `OOA_DEBUG_HEADERS=true` and for a status token without a status port. `deploy/env.example` lists the same variables.

The demo's fake Oakestra has its own flags; see `cmd/ooa-fakeoak/doc.go`.

## Custom scheduler strategies

`auto` is routed by a strategy, `least-inflight` by default. To write your own, see
[docs/scheduler.md](docs/scheduler.md).

## Running on a real Oakestra

1. Create a dedicated Oakestra user for the addon. The deploy loop runs
   without a logged-in user and dashboard tokens expire after 10 minutes, so the addon logs in with
   its own credentials (`OOA_OAKESTRA_USER`, `OOA_OAKESTRA_PASSWORD`, `OOA_OAKESTRA_ORG`).
2. Edit the placeholders in `oakestra-addon.json` (`CHANGE_ME`), then
   submit it to the marketplace and install it:

   ```sh
   MARKETPLACE_URL=http://<root>:11102 ADDONS_MANAGER_URL=http://<root>:11101 \
     deploy/register-addon.py oakestra-addon.json
   ```

   The script uses only the Python standard library, is safe to run again and waits for the addon
   to become active. It publishes the `ooa` service (public `/v1` on host port 8095, data volume
   `ooa_data`) and the `ooa_ui` service. Images are published to
   `ghcr.io/robertjndw/oakestra-openai-api` (server), `...-addon-ui` and `...-fakeoak`.
3. Prepare each worker node that should run models:
   - Run the upstream CNCF modelpack CSI driver (`model.csi.modelpack.org`) on the worker, with
     `rshared` mount propagation for `/var/lib/oakestra/csi` so the mounts reach the engine
     container.
   - Register it with the node engine using exactly the name the driver reports, because the node
     engine mounts volumes by that name:
     `NodeEngine config csi add model.csi.modelpack.org unix://<driver socket>`.
   - Give the driver credentials for the registry that holds your models. Registry mirrors are
     driver configuration too (`pull_config.mirrors`, or `pull_config.registry_config_path` for a
     containerd-style hosts directory); the addon sends nothing for them.
   - Optional, for download progress in the UI: enable the driver's second gRPC listener with
     `external_csi_endpoint: tcp://0.0.0.0:<port>` in its `config.yaml`, and set
     `OOA_MODEL_CSI_STATUS_PORT` to that port. The addon must reach that port on each node's IP.
     `external_csi_authorization: <token>` makes the driver require a token; give the same value to
     `OOA_MODEL_CSI_STATUS_TOKEN`. The listener is plaintext, so the token travels in the clear like
     the engine keys do: firewall the port from everyone but the addon. A node without the listener
     shows no progress.
   - GPU nodes need the NVIDIA container toolkit.
   - Engines are published on host ports `18000-18999` (`OOA_ENGINE_PORT_RANGE`). Make them reachable
     from the root host and firewalled from everyone else.
4. In the placement page, only nodes that advertise the modelpack driver can be chosen.

### Running in a p2p network

The same `oakestra-addon.json` installs in a p2p (clusterless) network: its `scope` lists `p2p`.
On any node of the network:

```sh
sudo NodeEngine addons install oakestra-addon.json
```

What differs from a root orchestrator:

- No service account. Oakestra sets `ORCHESTRATION_PLANE=p2p` and mounts a Unix socket of the
  local node's API into the addon's containers (`OAKESTRA_API_SOCKET`). The addon deploys and
  removes engines through it, and the node lets it change only the services it created. The
  `OOA_OAKESTRA_*` and `OOA_AUTH_URL` values of the definition are ignored, so their placeholders
  can stay.
- The network is listed as one cluster named `p2p`. Nodes are named by their node id, because that
  is what pins a service to a node there and host names need not be unique.
- No token validation by the addon. The node that passes a request to the addon UI has verified the
  user's token and names the user in `X-Oakestra-User` and `X-Oakestra-Roles`. The user list for
  granting access is not available, so the admin types the user name.
- An engine whose node is away is not failed by Oakestra: the service waits as `PENDING` and starts
  when the node is back. The deployment fails here after `OOA_SCHEDULE_TIMEOUT` like any other
  engine that does not come up; press Retry once the node is back.
- The addon's own data volume lives on the node that hosts the `ooa` service. If that node is lost
  the network starts the addon elsewhere with an empty database.
- `OOA_PUBLIC_URL` and the client's base URL are the address of the node that hosts the `ooa`
  service, port 8095. The dashboard UI and the admin API are relayed through the network and work
  from a remote portal; the public `/v1` endpoint is not relayed, so clients must reach that node.
- The same preparation of worker nodes applies (step 3 above). All nodes of the network must run a
  node engine that supports pinning a service to a node (`direct` constraint) in p2p mode.

This path has run only against a fake node in tests, not on a real p2p network.

### Known limitations

- The modelpack CSI path has not been tried on a real Oakestra node yet. It rests on reading the
  Oakestra sources: the SLA volume `config` map reaches the driver as VolumeContext. Everything else
  has run only against the fake Oakestra.
- The node engine gives a CSI publish one hour (older node engines: 2 minutes) and does not retry.
  With async mount (the default) a deployment whose model takes longer still fails at that limit,
  but the driver keeps downloading, and one Retry during or after the download picks it up. Without
  async mount the driver discards what it has when it is cut off, so such a model can not be
  deployed.
- Removing a deployment that failed this way does not cancel the background download: the node
  engine never unpublishes a volume whose publish failed, so the driver finishes it regardless.
- `OOA_SCHEDULE_TIMEOUT` (15 minutes) has to cover the model download as well. Raise it for large
  models or slow links. Without async mount a deployment that failed on it starts the download
  again on Retry. A deployment that failed on this timeout keeps its service, so it also recovers
  by itself if the engine starts later: no Retry, and no second download.
- The model volume is mounted read-write.
- The SLA has no field for shared memory size, so engines that need a large `/dev/shm` cannot set it.
- The dashboard UI part needs the addons-v2 work in Oakestra and the dashboard (addon `ui` block
  support), which is not merged yet. The backend, the admin API and the `/v1` endpoint do not depend
  on it and work without it.
- Remove and Retry reuse the host port (and Retry the volume id) right away. Oakestra tears
  instances down asynchronously, so on a real node the new container can race the old one for the
  port or the volume and fail; press Retry again once the old instance is gone.
- Each engine's key is visible in the service's SLA `cmd` to anyone who can read the service in
  Oakestra.

## Development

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

See [AGENTS.md](AGENTS.md) for the code layout, conventions and invariants.
