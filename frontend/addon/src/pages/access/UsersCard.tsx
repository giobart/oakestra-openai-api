import {
  Button,
  ConfirmDialog,
  EmptyState,
  SectionCard,
  StatusBadge,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@oakestra/ui';
import {
  ArrowDownIcon,
  ArrowUpDownIcon,
  ArrowUpIcon,
  PlusIcon,
  ShieldIcon,
  Trash2Icon,
  UsersIcon,
} from 'lucide-react';
import { useState } from 'react';

import { useDeleteAccessUser, useSaveAccessUser } from '../../api';
import { windowSpan } from '../../tokens';
import type { AccessPolicy, AccessSettings, Directory } from '../../types';
import { AddUsersDialog } from './AddUsersDialog';
import { LimitPopover } from './LimitPopover';
import {
  type AccessRow,
  effectiveAccess,
  effectiveLimit,
  type Sort,
  type SortKey,
  sortRows,
} from './model';
import { UsageMeter } from './UsageMeter';

const DESCRIPTIONS: Record<AccessPolicy, string> = {
  admins:
    'Only administrators have access right now. Grants saved here take effect under Selected users.',
  granted: 'Switch access on for each user who needs it. Administrators always have access.',
  everyone: 'Everyone who can sign in has access. Give individual users their own limit here.',
};

function AccessCell({ row, policy }: { row: AccessRow; policy: AccessPolicy }) {
  const save = useSaveAccessUser();
  const access = effectiveAccess(row, policy);
  if (access === 'admin') {
    return (
      <StatusBadge tone="success" icon={<ShieldIcon aria-hidden />}>
        Admin
      </StatusBadge>
    );
  }
  if (policy === 'granted') {
    // Optimistic: the switch shows the requested state while the save runs.
    const granted = save.isPending ? save.variables.input.granted : (row.user?.granted ?? false);
    return (
      <div className="oai:flex oai:items-center oai:gap-2.5">
        <Switch
          aria-label={`Access for ${row.username}`}
          checked={granted}
          disabled={save.isPending}
          onCheckedChange={(next) =>
            save.mutate({
              username: row.username,
              input: {
                granted: next,
                quota_override: row.user?.quota_override ?? false,
                token_quota: row.user?.token_quota ?? null,
              },
            })
          }
        />
        <span aria-hidden className="oai:text-sm oai:text-muted-foreground">
          {granted ? 'Granted' : 'No access'}
        </span>
      </div>
    );
  }
  return access === 'everyone' ? (
    <StatusBadge tone="success">Everyone</StatusBadge>
  ) : (
    <StatusBadge tone="neutral">No access</StatusBadge>
  );
}

function RemoveButton({ row, onRemove }: { row: AccessRow; onRemove: () => void }) {
  // A user known only from their keys or from the directory has no row to delete.
  const removable = row.user !== null && row.user.updated_at !== 0;
  const reason = removable
    ? `Remove ${row.username}`
    : row.user && row.user.keys > 0
      ? `Nothing saved for ${row.username}. They are listed because they own API keys.`
      : `Nothing saved for ${row.username} yet.`;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Remove ${row.username}`}
          aria-disabled={!removable || undefined}
          className={
            removable
              ? 'oai:text-muted-foreground oai:hover:text-destructive'
              : 'oai:cursor-not-allowed oai:text-muted-foreground/40 oai:hover:bg-transparent'
          }
          onClick={() => removable && onRemove()}
        >
          <Trash2Icon aria-hidden />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="left">{reason}</TooltipContent>
    </Tooltip>
  );
}

function SortHeader({
  label,
  column,
  sort,
  onSort,
  align = 'left',
  className,
}: {
  label: string;
  column: SortKey;
  sort: Sort;
  onSort: (sort: Sort) => void;
  align?: 'left' | 'right';
  className?: string;
}) {
  const active = sort.key === column;
  const Icon = !active ? ArrowUpDownIcon : sort.dir === 'asc' ? ArrowUpIcon : ArrowDownIcon;
  return (
    <TableHead
      aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={className}
    >
      <button
        type="button"
        onClick={() =>
          onSort({
            key: column,
            // Names start A to Z, usage starts with the heaviest users.
            dir: active
              ? sort.dir === 'asc'
                ? 'desc'
                : 'asc'
              : column === 'used'
                ? 'desc'
                : 'asc',
          })
        }
        className={`oai:-mx-1.5 oai:inline-flex oai:items-center oai:gap-1 oai:rounded-sm oai:px-1.5 oai:py-0.5 oai:outline-none oai:hover:text-foreground oai:focus-visible:ring-2 oai:focus-visible:ring-ring/30 ${align === 'right' ? 'oai:flex-row-reverse' : ''} ${active ? 'oai:text-foreground' : ''}`}
      >
        {label}
        <Icon aria-hidden className={`oai:size-3 ${active ? '' : 'oai:opacity-50'}`} />
      </button>
    </TableHead>
  );
}

export function UsersCard({
  data,
  rows,
  directory,
  admins,
  directoryPending,
}: {
  data: AccessSettings;
  rows: AccessRow[];
  directory: Directory | undefined;
  admins: Set<string>;
  directoryPending: boolean;
}) {
  const remove = useDeleteAccessUser();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<AccessRow | null>(null);
  const [sort, setSort] = useState<Sort>({ key: 'user', dir: 'asc' });
  const sorted = sortRows(rows, sort);
  const addLabel = data.policy === 'everyone' ? 'Set user limits' : 'Add users';

  return (
    <SectionCard
      title="Users"
      description={DESCRIPTIONS[data.policy]}
      action={
        rows.length > 0 ? (
          <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
            <PlusIcon aria-hidden /> {addLabel}
          </Button>
        ) : null
      }
      flush
    >
      {rows.length === 0 ? (
        <EmptyState
          icon={<UsersIcon />}
          title="No users yet"
          description={
            data.policy === 'everyone'
              ? 'Users appear here once they create a key or get their own limit.'
              : data.policy === 'granted'
                ? 'Add the users who should be able to use the Playground and create API keys.'
                : 'Add users now so they are ready when you switch to Selected users.'
          }
          action={
            <Button onClick={() => setAdding(true)}>
              <PlusIcon aria-hidden /> {addLabel}
            </Button>
          }
          className="oai:border-t oai:py-10"
        />
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <SortHeader label="User" column="user" sort={sort} onSort={setSort} className="oai:pl-5" />
              <TableHead>Access</TableHead>
              <TableHead>Limit</TableHead>
              <SortHeader
                label={`Used (${windowSpan(data.default_quota.window)})`}
                column="used"
                sort={sort}
                onSort={setSort}
                align="right"
                className="oai:text-right"
              />
              <TableHead className="oai:text-right">Keys</TableHead>
              <TableHead className="oai:w-12 oai:pr-5">
                <span className="oai:sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sorted.map((row) => {
              const extraRoles = row.roles?.filter((r) => r.toLowerCase() !== 'admin') ?? [];
              return (
                <TableRow key={row.username} data-testid={`access-row-${row.username}`}>
                  <TableCell className="oai:pl-5">
                    <div className="oai:font-medium">{row.username}</div>
                    {extraRoles.length > 0 ? (
                      <div className="oai:max-w-56 oai:truncate oai:text-xs oai:text-muted-foreground">
                        {extraRoles.join(', ')}
                      </div>
                    ) : null}
                  </TableCell>
                  <TableCell>
                    <AccessCell row={row} policy={data.policy} />
                  </TableCell>
                  <TableCell>
                    <LimitPopover row={row} defaults={data.default_quota} />
                  </TableCell>
                  <TableCell className="oai:text-right">
                    {row.user ? (
                      <UsageMeter
                        used={row.user.used_tokens}
                        limit={effectiveLimit(row, data.default_quota.tokens)}
                        username={row.username}
                      />
                    ) : (
                      // The backend reports usage only for users with a row or a key.
                      <span className="oai:text-muted-foreground">
                        <span aria-hidden>-</span>
                        <span className="oai:sr-only">Not reported</span>
                      </span>
                    )}
                  </TableCell>
                  <TableCell
                    className={`oai:text-right oai:tabular-nums ${row.user?.keys ? '' : 'oai:text-muted-foreground'}`}
                  >
                    {row.user?.keys ?? 0}
                  </TableCell>
                  <TableCell className="oai:pr-5 oai:text-right">
                    <RemoveButton row={row} onRemove={() => setRemoving(row)} />
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}

      <AddUsersDialog
        open={adding}
        onOpenChange={setAdding}
        data={data}
        directory={directory}
        admins={admins}
        directoryPending={directoryPending}
      />
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={`Remove ${removing?.username ?? 'user'}?`}
        description={
          data.policy === 'granted' && removing?.user?.granted
            ? 'Their access and own limit are deleted. Their API keys stay but stop working until access is granted again.'
            : 'Their saved access and own limit are deleted. Their API keys stay, and access then follows the policy.'
        }
        confirmLabel="Remove"
        destructive
        pending={remove.isPending}
        onConfirm={() =>
          removing && remove.mutate(removing.username, { onSettled: () => setRemoving(null) })
        }
      />
    </SectionCard>
  );
}
