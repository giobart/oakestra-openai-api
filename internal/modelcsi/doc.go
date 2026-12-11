// Package modelcsi reads model pull progress from the ModelPack CSI driver
// (github.com/modelpack/model-csi-driver) on each node, and names the
// volume attributes and messages of that driver the addon relies on. It sits
// next to oakestra and modelpack in the import direction and imports no
// other internal package.
//
// Wire facts, checked against the driver sources (pkg/config, pkg/status,
// pkg/service, pkg/server):
//   - Every key the driver reads or writes is prefixed with its name (its
//     service_name, OOA_MODEL_CSI_DRIVER here): "<driver>/reference",
//     "<driver>/async-mount", "<driver>/status/state" and
//     "<driver>/status/progress" (AsyncMountKey, StateKey, ProgressKey).
//   - "<driver>/async-mount" in a volume's VolumeContext (strconv.ParseBool)
//     makes NodePublishVolume of an inline volume pull detached from the
//     request. If the caller's context ends first, the driver answers
//     Aborted with "model pull still in progress: <ref>: <ctx err>"
//     (PullInProgressMarker) and keeps pulling; a later publish of the same
//     volume id and reference joins the running pull or reuses the finished
//     one. Without the key the deadline cancels the pull and deletes it.
//   - The Oakestra node engine gives a publish one hour (older ones two minutes), does not retry,
//     and reports the error as the instance's status_detail with a failed
//     status, wrapped as "volume <id> (<driver>): NodePublishVolume: <grpc
//     error>". Its own deadline fires before the driver's answer arrives (the
//     driver's deadline is the propagated one, later by the transit time), so
//     the detail usually reads "code = DeadlineExceeded desc = context
//     deadline exceeded" and carries the marker only when the driver's answer
//     won the race. PullContinues recognises both. The node engine never
//     unpublishes a volume whose publish failed, so the detached pull runs on.
//   - Progress is only readable remotely through the driver's optional
//     second gRPC listener ("external_csi_endpoint: tcp://0.0.0.0:<port>" in
//     its config.yaml). It is plaintext and serves the standard CSI
//     csi.v1.Controller service. An interceptor rejects a call without
//     incoming metadata, and when "external_csi_authorization" is set it
//     compares the first "authorization" metadata value, trimmed, with it.
//   - ListVolumes takes an empty request, has no pagination and lists one
//     entry per volume directory on that node: volume_id is the volume id
//     the publish carried (a deployment id here), and volume_context holds
//     the reference, the state and the progress. State is PULLING,
//     PULL_SUCCEEDED, PULL_FAILED, PULL_TIMEOUT, PULL_CANCELED, MOUNTED or
//     UMOUNTED. Progress is JSON: {"total": <layers>, "finished": <layers>,
//     "total_bytes": <0 until the manifest is known>, "downloaded_bytes":
//     <sampled from disk while running>, "items": [...]}; items are ignored.
//     A failed pull is cleaned up, so its volume drops out of the list.
//   - The driver's server kills clients that ping more often than every
//     five seconds, so Client sets no keepalive.
//
// Client keeps one gRPC connection per node address, sends metadata on every
// call, bounds each call with a short timeout, closes connections that went
// unused for a while, and closes the rest in Close. One volume whose progress
// does not parse keeps its state and loses only its numbers.
package modelcsi
