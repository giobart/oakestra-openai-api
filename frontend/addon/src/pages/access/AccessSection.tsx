import { QueryErrorAlert, SectionCard, Skeleton, TooltipProvider } from '@oakestra/ui';

import { useAccess, useDirectory, useMe } from '../../api';
import { DefaultLimitCard } from './DefaultLimitCard';
import { adminNames, buildRows } from './model';
import { PolicyCard } from './PolicyCard';
import { UsersCard } from './UsersCard';

/** Placeholders shaped like the real cards, so the page does not jump when they arrive. */
function AccessSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading access settings" className="oai:space-y-6">
      <SectionCard title="Who can use Playground and API keys">
        <div className="oai:grid oai:gap-3 oai:md:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="oai:h-[4.5rem] oai:w-full" />
          ))}
        </div>
      </SectionCard>
      <SectionCard title="Default limit">
        <div className="oai:space-y-3">
          <Skeleton className="oai:h-9 oai:w-48" />
          <Skeleton className="oai:h-9 oai:w-80" />
        </div>
      </SectionCard>
      <SectionCard title="Users" flush>
        <div className="oai:space-y-3 oai:border-t oai:px-5 oai:py-4">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="oai:h-8 oai:w-full" />
          ))}
        </div>
      </SectionCard>
    </div>
  );
}

export function AccessSection() {
  const access = useAccess();
  const directory = useDirectory(true);
  const me = useMe().data;

  if (access.isError) {
    return (
      <QueryErrorAlert
        title="Could not load the access settings"
        error={access.error}
        onRetry={() => void access.refetch()}
      />
    );
  }
  if (!access.data) return <AccessSkeleton />;

  // A failed directory call behaves like an unavailable one: the UI falls back to typed names.
  const dir = directory.data;
  const admins = adminNames(dir, me);
  const rows = buildRows(access.data, dir, admins);
  return (
    <TooltipProvider delayDuration={0}>
      <PolicyCard data={access.data} rows={rows} directoryAvailable={dir?.available === true} />
      <DefaultLimitCard data={access.data} />
      <UsersCard
        data={access.data}
        rows={rows}
        directory={dir}
        admins={admins}
        directoryPending={directory.isPending}
      />
    </TooltipProvider>
  );
}
