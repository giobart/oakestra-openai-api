import { EmptyState, Page, QueryState } from '@oakestra/ui';
import { LockIcon } from 'lucide-react';

import { useMe } from '../api';
import { formatCount } from '../lib';
import { windowName } from '../tokens';
import type { Quota } from '../types';

/**
 * Renders its children only for users the backend lets in. The children stay unmounted otherwise
 * so their queries do not fire and fail with 403. Until then the page shows `title` with the
 * state below it, so the header does not jump when the page itself takes over.
 */
export function AccessGate({ title, children }: { title: string; children: React.ReactNode }) {
  const me = useMe();
  if (me.data?.can_use) return <>{children}</>;
  return (
    <Page title={title}>
      <QueryState query={me} errorTitle="Could not check your access">
        {() => (
          <EmptyState
            icon={<LockIcon />}
            title="No access"
            description="You do not have access to this feature. Ask an administrator."
          />
        )}
      </QueryState>
    </Page>
  );
}

/** "1.2K of 100K tokens per 30 days", or "1.2K tokens per 30 days, unlimited". */
export function quotaText(quota: Quota): string {
  const window = windowName(quota.window);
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
    <span
      data-testid="quota-summary"
      className={exhausted ? 'oai:text-destructive' : 'oai:text-muted-foreground'}
    >
      Quota: {quotaText(quota)}
    </span>
  );
}
