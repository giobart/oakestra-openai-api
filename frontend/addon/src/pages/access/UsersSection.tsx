import {
  Button,
  ConfirmDialog,
  DisabledReason,
  EmptyState,
  FormSection,
  Item,
  ItemActions,
  ItemContent,
  ItemTitle,
  MetaList,
  plural,
  StatusBadge,
  Switch,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@oakestra/ui';
import { DataList, type DataListSortOption } from '@oakestra/ui/data-table';
import { PlusIcon, ShieldIcon, Trash2Icon, UsersIcon } from 'lucide-react';
import { useState } from 'react';

import { useDeleteAccessUser, useSaveAccessUser } from '../../api';
import { windowSpan } from '../../tokens';
import type { AccessPolicy, AccessSettings, Directory } from '../../types';
import { AddUsersDialog } from './AddUsersDialog';
import { type AccessRow, effectiveAccess, effectiveLimit, limitLabel, hasOwnLimit } from './model';
import { UsageMeter } from './UsageMeter';
import { UserLimitDialog } from './UserLimitDialog';

const DESCRIPTIONS: Partial<Record<AccessPolicy, string>> = {
  granted: 'Switch access on for each user who needs it. Changes in this list save right away.',
  everyone: 'Everyone who can sign in has access. Give individual users their own limit here.',
};

const searchValue = (row: AccessRow) => [row.username, ...(row.roles ?? [])].join(' ');

/** Ties fall back to the name, so equal rows do not jump around. */
const SORT_OPTIONS: readonly DataListSortOption<AccessRow>[] = [
  { id: 'name', label: 'Name', value: (row) => row.username },
  { id: 'used', label: 'Most used', value: (row) => row.user?.used_tokens ?? 0, desc: true },
];

/**
 * A single user's access is switched on and off in the list, saved at once: it is one record, and
 * the switch is the whole edit.
 */
function AccessControl({ row, policy }: { row: AccessRow; policy: AccessPolicy }) {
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
      <div className="oai:flex oai:items-center oai:gap-2">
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
        <span aria-hidden className="oai:w-16 oai:text-sm oai:text-muted-foreground">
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
  if (!removable) {
    return (
      <DisabledReason
        reason={
          row.user && row.user.keys > 0
            ? `Nothing saved for ${row.username}. They are listed because they own API keys.`
            : `Nothing saved for ${row.username} yet.`
        }
      >
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={`Remove ${row.username}`}
          disabled
        >
          <Trash2Icon aria-hidden />
        </Button>
      </DisabledReason>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={`Remove ${row.username}`}
          className="oai:text-muted-foreground oai:hover:text-destructive"
          onClick={onRemove}
        >
          <Trash2Icon aria-hidden />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="left">Remove {row.username}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Lives inside the policy form, so nothing in here may submit it. Rows save on their own.
 * `policy` is the unsaved draft, so the list updates as soon as a radio is picked.
 */
export function UsersSection({
  data,
  policy,
  rows,
  directory,
  admins,
  directoryPending,
}: {
  data: AccessSettings;
  policy: AccessPolicy;
  rows: AccessRow[];
  directory: Directory | undefined;
  admins: Set<string>;
  directoryPending: boolean;
}) {
  const remove = useDeleteAccessUser();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<AccessRow | null>(null);
  const [removing, setRemoving] = useState<AccessRow | null>(null);
  const addLabel = policy === 'everyone' ? 'Set user limits' : 'Add users';
  const defaults = data.default_quota;
  const addButton = (
    <Button type="button" variant="outline" onClick={() => setAdding(true)}>
      <PlusIcon aria-hidden /> {addLabel}
    </Button>
  );

  return (
    <TooltipProvider delayDuration={0}>
      <FormSection
        id="users"
        title="Users"
        description={DESCRIPTIONS[policy]}
        actions={rows.length > 0 ? addButton : null}
        layout="stack"
      >
        <div
          role="presentation"
          onKeyDown={(event) => {
            // Otherwise Enter in the search box submits the policy form.
            if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
              event.preventDefault();
            }
          }}
        >
          <DataList
            label="Users"
            noun="user"
            data={rows}
            getRowId={(row) => row.username}
            searchValue={searchValue}
            searchPlaceholder="Search users"
            sortOptions={SORT_OPTIONS}
            emptyState={
              <EmptyState
                icon={<UsersIcon />}
                title="No users yet"
                description={
                  policy === 'everyone'
                    ? 'Users appear here once they create a key or get their own limit.'
                    : 'Add the users who should be able to use the Playground and create API keys.'
                }
                actions={addButton}
              />
            }
            renderItem={(row) => {
              const extraRoles = row.roles?.filter((r) => r.toLowerCase() !== 'admin') ?? [];
              const label = limitLabel(row, defaults.tokens);
              const keys = row.user?.keys ?? 0;
              return (
                <Item data-testid={`access-row-${row.username}`} className="oai:flex-wrap">
                  <ItemContent className="oai:min-w-40">
                    <ItemTitle>{row.username}</ItemTitle>
                    <MetaList size="xs">
                      {extraRoles.length > 0 ? <span>{extraRoles.join(', ')}</span> : null}
                      <span>{plural(keys, 'API key')}</span>
                    </MetaList>
                  </ItemContent>
                  <ItemActions className="oai:flex-wrap oai:gap-4">
                    <AccessControl row={row} policy={policy} />
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Limit for ${row.username}: ${label}`}
                      className={
                        hasOwnLimit(row)
                          ? 'oai:tabular-nums'
                          : 'oai:font-normal oai:text-muted-foreground oai:tabular-nums'
                      }
                      onClick={() => setEditing(row)}
                    >
                      {label}
                    </Button>
                    <div className="oai:w-36">
                      {row.user ? (
                        <UsageMeter
                          used={row.user.used_tokens}
                          limit={effectiveLimit(row, defaults.tokens)}
                          username={row.username}
                          span={windowSpan(defaults.window)}
                        />
                      ) : (
                        // The backend reports usage only for users with a row or a key.
                        <span className="oai:text-sm oai:text-muted-foreground">No usage reported</span>
                      )}
                    </div>
                    <RemoveButton row={row} onRemove={() => setRemoving(row)} />
                  </ItemActions>
                </Item>
              );
            }}
          />
        </div>
      </FormSection>

      <AddUsersDialog
        open={adding}
        onOpenChange={setAdding}
        data={data}
        policy={policy}
        directory={directory}
        admins={admins}
        directoryPending={directoryPending}
      />
      <UserLimitDialog row={editing} defaults={defaults} onClose={() => setEditing(null)} />
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={`Remove ${removing?.username ?? 'user'}?`}
        description={
          policy === 'granted' && removing?.user?.granted
            ? 'Their access and own limit are deleted. Their API keys stay but stop working until access is granted again.'
            : 'Their saved access and own limit are deleted. Their API keys stay, and access then follows the policy.'
        }
        confirmLabel="Remove user"
        pendingLabel="Removing..."
        destructive
        pending={remove.isPending}
        onConfirm={() =>
          removing && remove.mutate(removing.username, { onSettled: () => setRemoving(null) })
        }
      />
    </TooltipProvider>
  );
}
