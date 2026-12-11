// Package oakestra talks to an Oakestra deployment: the root system
// manager (login, clusters, applications, services, instances) and each
// cluster's resource abstractor (nodes). Nothing outside this package
// builds HTTP requests to Oakestra.
//
// The Go types mirror the real JSON, checked against the Oakestra sources:
//   - SLA v2: root_orchestrator/system-manager-python/sla/schema.py
//   - node report: go_node_engine/model/Node.go (+ config.CSIDriverType)
//   - cluster list: system-manager blueprints/clusters_blueprints.py
//   - resources: resource-abstractor/api/v1/resources_blueprint.py
//
// Wire facts the client implementation must honour:
//   - Login is POST /api/auth/login with {"username","password",
//     "organization_name"} (organization_name omitted for root) and returns
//     {"token","refresh_token"}. Refresh is POST /api/auth/refresh with the
//     refresh token as bearer and returns {"token"}.
//   - POST /api/application/ takes a full SLA and returns the user's
//     applications (not just the new one); find the new one by name and
//     namespace. 409 means it exists already (see EnsureApplication).
//   - POST /api/service/ takes an SLA whose single application carries
//     applicationID and the microservices to add; the response has
//     {"job_id", "deployed_services", "failed_services"} and is a 200 even
//     when a service failed.
//   - The system manager does not list worker nodes. The resource
//     abstractor's GET /api/v1/resources/ does, but projects only a
//     canonical field set; pass ?resources=NodeResourceFields to get the
//     rest, including the computed "active" flag.
//   - Listing all applications needs the ADMIN role; a service account
//     lists its own with GET /api/user/{name} (for its _id) and then
//     GET /api/applications/{_id}.
//   - Deleting a missing service answers 500, not 404; DeleteService
//     confirms with a GET and reports success.
//   - Direct placement constraints match candidate_name: "cluster" is the
//     cluster's name, "node" the node's name (hostname), not their ids.
//   - The SLA "virtualization" value is "container"; Oakestra stores it as
//     "docker".
//   - SLA "cmd" replaces the image's ENTRYPOINT and CMD; "args" is ignored
//     by the node engine.
//   - SLA "code" reaches containerd unchanged, and containerd does not
//     normalize references the way Docker does: "vllm/vllm-openai" is read
//     as registry host "vllm". BuildMicroservice qualifies it (QualifyImage).
//   - A volume's "config" map reaches the CSI driver as VolumeContext, and
//     the scheduler only places a service on a node that advertises every
//     csi_driver its volumes name.
//   - The node engine gives each CSI stage and publish call one hour
//     (node_engine/csi/csi_manager.go; two minutes before publishTimeout
//     was introduced), does not retry, and reports the
//     error as the instance's status_detail with a failed status, as
//     "volume <id> (<driver>): NodePublishVolume: <grpc error>". It never
//     unpublishes a volume whose publish failed. What that means for the
//     ModelPack driver's async mount is in package modelcsi.
//
// A p2p network has no system manager. There P2PClient (p2pclient.go)
// implements Client against the node the addon runs on, over the Unix
// socket Oakestra mounts into the addon's containers. Wire facts of that
// API:
//   - No login. The socket identifies the addon, and the node lets it
//     change only services it created.
//   - GET /api/clusters returns one cluster, "p2p", with its members in
//     "nodes"; there is no resource abstractor.
//   - A direct constraint's "node" is the node id (a UUID) and "cluster"
//     must be "p2p" or empty. A pinned service runs on that node or waits.
//   - An application exists only through its services. Its id is
//     "<name>.<namespace>", a service's id is its full name, and neither
//     has a document id.
//   - POST /api/service places the first instance right away and returns
//     the applications touched. A service no node can take is listed with
//     status PENDING and no instance, and the network retries by itself.
//   - Errors are plain text, not JSON.
//   - Deleting a missing service answers 404.
//
// A p2p network has no system manager. There P2PClient (p2pclient.go)
// implements Client against the node the addon runs on, over the Unix
// socket Oakestra mounts into the addon's containers. Wire facts of that
// API:
//   - No login. The socket identifies the addon, and the node lets it
//     change only services it created.
//   - GET /api/clusters returns one cluster, "p2p", with its members in
//     "nodes"; there is no resource abstractor.
//   - A direct constraint's "node" is the node id (a UUID) and "cluster"
//     must be "p2p" or empty. A pinned service runs on that node or waits.
//   - An application exists only through its services. Its id is
//     "<name>.<namespace>", a service's id is its full name, and neither
//     has a document id.
//   - POST /api/service places the first instance right away and returns
//     the applications touched. A service no node can take is listed with
//     status PENDING and no instance, and the network retries by itself.
//   - Errors are plain text, not JSON.
//   - Deleting a missing service answers 404.
//
// HTTPClient (httpclient.go, auth.go) implements Client; the oakestratest
// fake serves the same wire format, and its P2PNode the p2p node's. Access tokens live 10 minutes: the
// client reads their exp claim, refreshes a minute early, lets concurrent
// callers share one login, and retries a request once after a 401.
// BuildMicroservice and the *SLA helpers (slabuild.go) produce the SLA
// documents.
package oakestra
