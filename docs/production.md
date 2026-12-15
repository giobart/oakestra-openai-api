# Running on a real Oakestra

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

For a p2p (clusterless) network, see [p2p.md](p2p.md).

## Known limitations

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
  again on Retry. A deployment that failed on this timeout keeps its service and recovers on its
  own if the engine starts later, without a Retry or a second download.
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
