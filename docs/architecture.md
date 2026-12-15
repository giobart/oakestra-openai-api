# Architecture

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
