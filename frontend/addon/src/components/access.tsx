import { EmptyState, QueryErrorAlert, Skeleton } from '@oakestra/ui';
import { LockIcon } from 'lucide-react';

import { useMe } from '../api';
import { formatCount } from '../lib';
import type { Quota } from '../types';

/**
 * Renders its children only for users the backend lets in. The children stay unmounted otherwise
 * so their queries do not fire and fail with 403.
 */
export function AccessGate({ children }: { children: React.ReactNode }) {
  const me = useMe();
  if (me.isError) {
    return (
      <QueryErrorAlert
        title="Could not check your access"
        error={me.error}
        onRetry={() => void me.refetch()}
      />
    );
  }
  if (!me.data) return <Skeleton className="oai:h-48 oai:w-full" />;
  if (!me.data.can_use) {
    return (
      <EmptyState
        icon={<LockIcon />}
        title="No access"
        description="You do not have access to this feature. Ask an administrator."
      />
    );
  }
  return <>{children}</>;
}

const WINDOW_NAMES: Record<string, string> = { '1d': 'day', '7d': '7 days', '30d': '30 days' };

/** "1.2K of 100K tokens per 30 days", or "1.2K tokens per 30 days, unlimited". */
export function quotaText(quota: Quota): string {
  const window = WINDOW_NAMES[quota.window] ?? quota.window;
  return quota.tokens === null
    ? `${formatCount(quota.used)} tokens used per ${window}, unlimited`
    : `${formatCount(quota.used)} of ${formatCount(quota.tokens)} tokens used per ${window}`;
}

/** Compact quota line for page headers; nothing until /me has answered. */
export function QuotaSummary() {
  const quota = useMe().data?.quota;
  if (!quota) return null;
  const exhausted = quota.tokens !== null && quota.used >= quota.tokens;
  return (
    <p
      data-testid="quota-summary"
      className={
        exhausted
          ? 'oai:text-sm oai:text-destructive'
          : 'oai:text-sm oai:text-muted-foreground'
      }
    >
      Quota: {quotaText(quota)}
    </p>
  );
}
