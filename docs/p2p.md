# Running in a p2p network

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
- The same preparation of worker nodes applies (step 3 of [production.md](production.md)). All
  nodes of the network must run a node engine that supports pinning a service to a node (`direct` constraint) in p2p mode.

This path has run only against a fake node in tests, not on a real p2p network.
