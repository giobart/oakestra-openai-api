import {
  formatDateTime,
  formatMegabytes,
  formatRelativeTime,
  StatusBadge,
  type StatusTone,
} from '@oakestra/ui';

import { useEffect, useState } from 'react';

import type { Deployment, DeploymentPhase, DeploymentState, PullProgress } from './types';

/** One decimal below 10 GB, whole gigabytes above. */
export function formatMb(mb: number): string {
  return formatMegabytes(mb, mb >= 10 * 1024 ? 0 : 1);
}

export function formatTime(ms: number | null): string {
  return ms === null ? 'never' : formatDateTime(new Date(ms));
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

/** Whole percent downloaded, or null while the total is unknown. Floored so 99.9% never reads as done. */
export function pullPercent(pull: PullProgress): number | null {
  if (!(pull.total_bytes > 0)) return null;
  return Math.min(Math.max(Math.floor((pull.downloaded_bytes / pull.total_bytes) * 100), 0), 100);
}

const MB = 1024 * 1024;

/** "4.2 GB of 10 GB, 3 of 7 layers"; either half is left out while its total is unknown. */
export function formatPull(pull: PullProgress): string {
  const parts: string[] = [];
  if (pull.total_bytes > 0) {
    parts.push(`${formatMb(pull.downloaded_bytes / MB)} of ${formatMb(pull.total_bytes / MB)}`);
  }
  if (pull.layers_total > 0) parts.push(`${pull.layers_done} of ${pull.layers_total} layers`);
  return parts.join(', ');
}

/**
 * The progress a badge shows: only while the node is actually downloading. A failed deployment's
 * background pull counts while it is still running; a finished one has nothing left to count.
 */
export function pullBadgePercent(deployment: Deployment): number | null {
  const { pull, state } = deployment;
  if (!pull) return null;
  if (state === 'failed' && pull.state !== 'pulling') return null;
  return pullPercent(pull);
}

/** Download progress in words for a tooltip, or '' when the deployment has none to report. */
export function pullHint(deployment: Deployment): string {
  const { pull, state } = deployment;
  if (!pull) return '';
  if (state !== 'failed') return formatPull(pull);
  if (pull.state === 'done') return 'Model downloaded, press Retry to start it';
  const percent = pullPercent(pull);
  const detail = formatPull(pull);
  const head = percent === null ? 'Still downloading on the node' : `Still downloading on the node: ${percent}%`;
  return detail ? `${head} (${detail})` : head;
}

/** True while a failed deployment's node keeps downloading, so the list should poll quickly. */
export const isBackgroundPulling = (d: Deployment): boolean => d.state === 'failed' && d.pull?.state === 'pulling';

/** A state the lifecycle loop is still moving: the badge pulses and the list polls faster. */
export const isTransient = (state: DeploymentState): boolean => DEPLOYMENT_TONES[state] === 'info';

export const PHASE_LABELS: Record<Exclude<DeploymentPhase, ''>, string> = {
  creating: 'Creating service',
  placing: 'Choosing node',
  sending: 'Sending to node',
  downloading: 'Downloading image and model',
  loading: 'Loading model',
  stopping: 'Stopping',
};

/** One word each, for badges in a fixed-width slot; PHASE_LABELS goes in their tooltip. */
export const SHORT_PHASE_LABELS: Record<Exclude<DeploymentPhase, ''>, string> = {
  creating: 'Creating',
  placing: 'Placing',
  sending: 'Sending',
  downloading: 'Downloading',
  loading: 'Loading',
  stopping: 'Stopping',
};

/** "45 s", "12 min", "2 h 5 min": coarse on purpose, a model download takes minutes. */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(Math.floor(ms / 1000), 0);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return rest === 0 ? `${Math.floor(minutes / 60)} h` : `${Math.floor(minutes / 60)} h ${rest} min`;
}

/**
 * The current time, refreshed every second while `active`. The deployments query hands back the
 * same data while a phase lasts, so the badge would not re-render, and its elapsed time would
 * freeze, without a clock of its own.
 */
function useTicker(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

/**
 * The phase label while the loop is moving a deployment, else the state. The elapsed time is only
 * worth showing while the badge is pulsing; a settled state would just keep counting.
 */
export function DeploymentStateBadge({
  state,
  phase = '',
  phaseSince = 0,
  now,
  short = false,
  percent = null,
}: {
  state: DeploymentState;
  phase?: DeploymentPhase;
  phaseSince?: number;
  now?: number;
  /** One-word phase labels (SHORT_PHASE_LABELS). */
  short?: boolean;
  /** Download progress, shown in place of the elapsed time; null leaves the badge as it was. */
  percent?: number | null;
}) {
  const transient = isTransient(state);
  const label = phase ? (short ? SHORT_PHASE_LABELS : PHASE_LABELS)[phase] : state;
  const timed = transient && !!phase && phaseSince > 0;
  const clock = useTicker(timed && now === undefined);
  // A canvas slot has no room for both numbers, and the percentage says more than the clock.
  const detail =
    percent !== null ? `${percent}%` : timed ? formatElapsed((now ?? clock) - phaseSince) : '';
  return (
    <StatusBadge tone={DEPLOYMENT_TONES[state]} pulse={transient}>
      {detail ? `${label} · ${detail}` : label}
    </StatusBadge>
  );
}

/** The badge for a deployment row, so every caller passes the phase along. */
export const DeploymentBadge = ({ deployment, short }: { deployment: Deployment; short?: boolean }) => (
  <DeploymentStateBadge
    state={deployment.state}
    phase={deployment.phase}
    phaseSince={deployment.phase_since}
    short={short}
    percent={pullBadgePercent(deployment)}
  />
);

/** What an OpenAI client takes as its base URL: the public URL plus the gateway's /v1 root. */
export const baseUrl = (publicUrl: string): string => `${publicUrl.replace(/\/$/, '')}/v1`;

/** A POST to `route` below the public /v1 root, with `body` sent as written. */
export function curlCommand(publicUrl: string, body: string, route = 'chat/completions'): string {
  return `curl ${baseUrl(publicUrl)}/${route} \\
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
