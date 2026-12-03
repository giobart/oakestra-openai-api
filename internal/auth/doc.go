// Package auth holds the two credentials the addon checks: API keys for the
// public /v1 gateway, stored as hashes in SQLite, and dashboard tokens for
// the admin API, which are validated by asking the Oakestra system manager.
// In a p2p network there is no system manager: the node that passes a request
// to the addon UI has verified the user's token already and names the user in
// the X-Oakestra-User and X-Oakestra-Roles headers, which Require reads in
// headers mode.
//
// It also decides who may use the addon as a non-admin (Access). The
// access_policy setting says whether only admins ("admins"), admins plus
// users with a grant ("granted") or every dashboard user ("everyone") may use
// the playground and own API keys; admins always may. The user_access table
// holds the grants and per-user token quota overrides, and quota_default the
// limit everyone else gets over a global rolling window. Access only answers
// what the limit is; the gateway counts the tokens.
//
// Every key has an owner, the user who created it ("" for keys from before
// ownership, which stay admin-managed and always valid). A key authenticates
// only while its owner still has access, so withdrawing access disables a
// user's keys without revoking them, and granting it again restores them.
// Keys caches authenticated keys briefly; any change through Access clears
// that cache in this process.
//
// Introspector.Directory lists dashboard users from the system manager with
// the caller's token, so an admin can pick users to grant access to. A p2p
// network has no user list, so there the admin types the name.
package auth
