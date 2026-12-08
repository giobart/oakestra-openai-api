import {
  formatDateTime,
  formatMegabytes,
  formatRelativeTime,
  StatusBadge,
  type StatusTone,
} from '@oakestra/ui';

import { useEffect, useState } from 'react';

import type { Deployment, DeploymentPhase, DeploymentState } from './types';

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
}: {
  state: DeploymentState;
  phase?: DeploymentPhase;
  phaseSince?: number;
  now?: number;
  /** One-word phase labels (SHORT_PHASE_LABELS). */
  short?: boolean;
}) {
  const transient = isTransient(state);
  const label = phase ? (short ? SHORT_PHASE_LABELS : PHASE_LABELS)[phase] : state;
  const timed = transient && !!phase && phaseSince > 0;
  const clock = useTicker(timed && now === undefined);
  return (
    <StatusBadge tone={DEPLOYMENT_TONES[state]} pulse={transient}>
      {timed ? `${label} · ${formatElapsed((now ?? clock) - phaseSince)}` : label}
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
