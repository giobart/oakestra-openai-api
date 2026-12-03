import { formatRelativeTime, StatusBadge, type StatusTone } from '@oakestra/ui';

import type { DeploymentState } from './types';

export function formatMb(mb: number): string {
  if (mb < 1024) return `${mb} MB`;
  // One decimal below 10 GB, but 2048 reads as "2 GB", not "2.0 GB".
  return `${(mb / 1024).toFixed(mb >= 10 * 1024 ? 0 : 1).replace(/\.0$/, '')} GB`;
}

export function formatTime(ms: number | null): string {
  return ms === null ? 'never' : new Date(ms).toLocaleString();
}

const DEPLOYMENT_TONES: Record<DeploymentState, StatusTone> = {
  pending: 'info',
  scheduling: 'info',
  starting: 'info',
  deleting: 'info',
  ready: 'success',
  unhealthy: 'warning',
  failed: 'destructive',
};

/** A state the lifecycle loop is still moving: the badge pulses and the list polls faster. */
export const isTransient = (state: DeploymentState): boolean => DEPLOYMENT_TONES[state] === 'info';

export function DeploymentStateBadge({ state }: { state: DeploymentState }) {
  return (
    <StatusBadge tone={DEPLOYMENT_TONES[state]} pulse={isTransient(state)}>
      {state}
    </StatusBadge>
  );
}

/** What an OpenAI client takes as its base URL: the public URL plus the gateway's /v1 root. */
export const baseUrl = (publicUrl: string): string => `${publicUrl.replace(/\/$/, '')}/v1`;

/** A chat completion against the public endpoint, with `body` sent as written. */
export function curlCommand(publicUrl: string, body: string): string {
  return `curl ${baseUrl(publicUrl)}/chat/completions \\
  -H "Authorization: Bearer <YOUR_API_KEY>" \\
  -H "Content-Type: application/json" \\
  -d '${body.replaceAll("'", "'\\''")}'`;
}

/** One argument per line, the way people paste them; blank lines are dropped. */
export const splitLines = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

/** Compact "5 minutes ago" for tables; pair it with `formatTime` in a title for the exact moment. */
export function formatRelative(ms: number | null): string {
  return ms === null ? 'never' : formatRelativeTime(ms);
}

const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });

/** Counts as people read them: 950, 12.3K, 4.1M. */
export function formatCount(n: number): string {
  return n < 1000 ? String(Math.round(n)) : compact.format(n);
}

/** Tokens per second: "-" when nothing was measured, one decimal below 100. */
export function formatTps(tps: number): string {
  if (tps <= 0) return '-';
  return `${tps < 100 ? tps.toFixed(1) : Math.round(tps)} tok/s`;
}

/** A latency: "-" when nothing was measured, ms below a second, seconds above. */
export function formatMs(ms: number): string {
  if (ms <= 0) return '-';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}
