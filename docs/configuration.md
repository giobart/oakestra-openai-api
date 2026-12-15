# Configuration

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
