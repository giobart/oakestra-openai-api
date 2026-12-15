# Deployments

## States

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

## Download progress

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

## Retry and Remove

Retry is only offered for failed deployments. It clears the error and starts again from `pending`.
Remove deletes the Oakestra service and then the deployment, in any state. Nothing is ever removed
because a node vanished from a listing; if the node is gone, the deployment fails or turns unhealthy
and waits for you.

Removing a deployment while it is `sending` or `downloading` does not stop the download: the
Oakestra node engine cannot cancel a model mount in progress, so the node keeps downloading until
the mount finishes or fails. To avoid a second copy downloading alongside it, placing the same
model reference on that node again is refused (HTTP 409) until that node is done with it. Other
nodes and other models are not affected, and deleting and re-creating the model does not lift the
block. The placement page shows these nodes with the time the block ends. The same applies when you
remove a failed deployment whose node is still downloading in the background.

A block ends as soon as the addon can see that it should:

- A download the addon last saw finish leaves no block at all. The node has the model, so there is
  nothing for a second copy to collide with.
- While a block lasts, the node's CSI driver is asked on every tick whether it is still fetching
  that volume. Any answer but "pulling" ends the block early.
- Otherwise the block lasts `OOA_SCHEDULE_TIMEOUT` from the removal, which is as long as a download
  may take anyway.

The last case is the only one left when the addon cannot read the node (`OOA_MODEL_CSI_STATUS_PORT`
unset, the driver's `external_csi_endpoint` unreachable), and then the block is a guess: the node
may well have had the model all along. An admin who knows the node is done presses **Clear** on the
node in the placement page (`DELETE /admin/v1/drains`) and places the model again right away.
