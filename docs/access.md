# Access and quotas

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
