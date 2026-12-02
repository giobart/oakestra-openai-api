import { plural } from '@oakestra/ui';

import { formatCount } from '../../lib';
import { windowName } from '../../tokens';
import type {
  AccessPolicy,
  AccessSettings,
  AccessUser,
  Directory,
  QuotaWindow,
} from '../../types';

/** One line of the users table: a stored user, a key owner, or a directory user. */
export interface AccessRow {
  username: string;
  /** From GET /access; null for a directory user with no row and no keys. */
  user: AccessUser | null;
  /** Dashboard roles; null when the directory does not know the user or is unavailable. */
  roles: string[] | null;
  admin: boolean;
}

/** Same comparison as the backend's role check (internal/auth/introspect.go). */
export const isAdminRole = (roles: string[]) => roles.some((r) => r.toLowerCase() === 'admin');

export interface Viewer {
  name: string;
  admin: boolean;
}

/**
 * Users known to be administrators: by their directory roles, plus the viewer, whose own roles
 * the backend has checked even when the directory lists none.
 */
export function adminNames(directory: Directory | undefined, viewer: Viewer | undefined) {
  const names = new Set<string>();
  if (directory?.available) {
    for (const u of directory.users) if (isAdminRole(u.roles)) names.add(u.name);
  }
  if (viewer?.admin) names.add(viewer.name);
  return names;
}

/**
 * The table's rows. Under "everyone" every dashboard user can use the feature, so directory users
 * without a row are merged in; otherwise only users the backend knows about are listed.
 */
export function buildRows(
  data: AccessSettings,
  directory: Directory | undefined,
  admins: Set<string>,
): AccessRow[] {
  const dir = directory?.available ? directory.users : [];
  const roles = new Map(dir.map((u) => [u.name, u.roles]));
  const toRow = (username: string, user: AccessUser | null): AccessRow => ({
    username,
    user,
    roles: roles.get(username) ?? null,
    admin: admins.has(username),
  });
  const rows = data.users.map((u) => toRow(u.username, u));
  if (data.policy === 'everyone') {
    const known = new Set(rows.map((r) => r.username));
    for (const u of dir) if (!known.has(u.name)) rows.push(toRow(u.name, null));
  }
  return rows;
}

export type EffectiveAccess = 'admin' | 'granted' | 'everyone' | 'none';

export function effectiveAccess(row: AccessRow, policy: AccessPolicy): EffectiveAccess {
  if (row.admin) return 'admin';
  if (policy === 'everyone') return 'everyone';
  if (policy === 'granted' && row.user?.granted) return 'granted';
  return 'none';
}

const hasAccess = (row: AccessRow, policy: AccessPolicy) =>
  effectiveAccess(row, policy) !== 'none';

/** Mirrors the backend's order: an own limit wins, then admins are unlimited, then the default. */
export function effectiveLimit(row: AccessRow, defaultTokens: number | null): number | null {
  if (row.user?.quota_override) return row.user.token_quota;
  return row.admin ? null : defaultTokens;
}

export const hasOwnLimit = (row: AccessRow) => row.user?.quota_override === true;

const RANK: Record<AccessPolicy, number> = { admins: 0, granted: 1, everyone: 2 };

export const narrows = (from: AccessPolicy, to: AccessPolicy) => RANK[to] < RANK[from];

export interface Impact {
  users: number;
  /** Their names, for a short list in the confirmation. */
  names: string[];
  keys: number;
  /**
   * False when leaving "everyone" without the directory: dashboard users who own no key and have
   * no row are invisible to us, so the count is a lower bound.
   */
  exact: boolean;
}

/** Who loses access when the policy moves from `from` to `to`. Admins never do. */
export function accessImpact(
  rows: AccessRow[],
  from: AccessPolicy,
  to: AccessPolicy,
  directoryAvailable: boolean,
): Impact {
  const losing = rows.filter((r) => hasAccess(r, from) && !hasAccess(r, to));
  return {
    users: losing.length,
    names: losing.map((r) => r.username).sort((a, b) => a.localeCompare(b)),
    keys: losing.reduce((sum, r) => sum + (r.user?.keys ?? 0), 0),
    exact: from !== 'everyone' || directoryAvailable,
  };
}

const NAME_LIMIT = 4;
const listFormat = new Intl.ListFormat('en', { type: 'conjunction' });

export function impactText(impact: Impact): string {
  if (impact.users === 0) {
    return 'Dashboard users who are not listed here lose access. Administrators keep it.';
  }
  const named =
    impact.names.length > 0 && impact.names.length <= NAME_LIMIT
      ? `: ${listFormat.format(impact.names)}`
      : '';
  const who = `${impact.exact ? '' : 'At least '}${plural(impact.users, 'user')}`;
  const keys =
    impact.keys > 0
      ? ` Their ${plural(impact.keys, 'API key')} ${impact.keys === 1 ? 'stops' : 'stop'} working until access is restored.`
      : '';
  return `${who} will lose access${named}.${keys} Administrators keep access.`;
}

export type SortKey = 'user' | 'used';
export interface Sort {
  key: SortKey;
  dir: 'asc' | 'desc';
}

export function sortRows(rows: AccessRow[], sort: Sort): AccessRow[] {
  const sign = sort.dir === 'asc' ? 1 : -1;
  const byName = (a: AccessRow, b: AccessRow) => a.username.localeCompare(b.username);
  return [...rows].sort((a, b) => {
    if (sort.key === 'used') {
      const diff = (a.user?.used_tokens ?? 0) - (b.user?.used_tokens ?? 0);
      // Ties fall back to the name, always A to Z, so equal rows do not jump around.
      if (diff !== 0) return sign * diff;
      return byName(a, b);
    }
    return sign * byName(a, b);
  });
}

/** "Default (1M)", "Default (unlimited)", "2M", "Unlimited". */
export function limitLabel(row: AccessRow, defaultTokens: number | null): string {
  if (!hasOwnLimit(row)) {
    const value = row.admin || defaultTokens === null ? 'unlimited' : formatCount(defaultTokens);
    return `Default (${value})`;
  }
  return row.user?.token_quota == null ? 'Unlimited' : formatCount(row.user.token_quota);
}

/** What "Default" means for a user, for hints: "1M per 30 days", "unlimited for administrators". */
export function defaultLimitText(
  defaultTokens: number | null,
  window: QuotaWindow,
  admin: boolean,
): string {
  if (admin) return 'unlimited for administrators';
  return defaultTokens === null ? 'unlimited' : `${formatCount(defaultTokens)} per ${windowName(window)}`;
}
