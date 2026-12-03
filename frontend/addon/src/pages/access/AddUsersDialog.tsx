import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  plural,
  Skeleton,
  Textarea,
} from '@oakestra/ui';
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from '@oakestra/ui/command';
import { AlertCircleIcon, CheckIcon } from 'lucide-react';
import { useId, useState } from 'react';

import { type SavedUser, useSaveAccessUsers } from '../../api';
import type { AccessSettings, Directory } from '../../types';
import { LimitChoice, type LimitDraft, quotaOf } from './LimitChoice';
import { defaultLimitText } from './model';

const MAX_NAME = 128;

/** Names typed or pasted in any common list shape: commas, spaces, semicolons or new lines. */
const splitNames = (text: string): string[] => [
  ...new Set(
    text
      .split(/[\s,;]+/)
      .map((n) => n.trim())
      .filter(Boolean),
  ),
];

const EMPTY_DRAFT: LimitDraft = { mode: 'default', tokens: '' };

export function AddUsersDialog({
  open,
  onOpenChange,
  data,
  directory,
  admins,
  directoryPending,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: AccessSettings;
  directory: Directory | undefined;
  admins: Set<string>;
  directoryPending: boolean;
}) {
  const id = useId();
  const save = useSaveAccessUsers();
  const [selected, setSelected] = useState<string[]>([]);
  const [typed, setTyped] = useState('');
  const [draft, setDraft] = useState<LimitDraft>(EMPTY_DRAFT);
  // The outcome of the last submit that left failures; empty otherwise.
  const [outcome, setOutcome] = useState<SavedUser[]>([]);
  const failed = outcome.filter((r) => r.error !== null);
  const savedCount = outcome.length - failed.length;

  // Under "everyone" a row grants nothing new; it only carries a limit.
  const grants = data.policy !== 'everyone';
  const picker = directory?.available === true;
  const stored = new Map(data.users.map((u) => [u.username, u]));
  const names = picker ? selected : splitNames(typed);
  const tooLong = names.filter((n) => n.length > MAX_NAME);
  const quota = quotaOf(draft);
  const ready = names.length > 0 && tooLong.length === 0 && quota !== null && !save.isPending;

  function close(next: boolean) {
    if (save.isPending) return;
    onOpenChange(next);
    if (!next) {
      setSelected([]);
      setTyped('');
      setDraft(EMPTY_DRAFT);
      setOutcome([]);
    }
  }

  function toggle(name: string) {
    setSelected((current) =>
      current.includes(name) ? current.filter((n) => n !== name) : [...current, name],
    );
  }

  /** Why a directory user cannot be picked, or null when they can. */
  function blocked(name: string): string | null {
    if (grants && admins.has(name)) return 'Already has access';
    if (stored.has(name)) return 'Already listed';
    return null;
  }

  const title = grants ? 'Add users' : 'Set user limits';
  const description =
    data.policy === 'granted'
      ? 'The users you add can use the Playground and create API keys right away.'
      : data.policy === 'admins'
        ? 'Their access takes effect once the policy is Selected users. Their limit applies now.'
        : 'Everyone already has access. Pick users to give them a limit of their own.';
  const submitLabel =
    names.length === 0
      ? title
      : grants
        ? `Add ${plural(names.length, 'user')}`
        : `Set limit for ${plural(names.length, 'user')}`;

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="oai:sm:max-w-lg">
        <form
          className="oai:space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!ready || !quota) return;
            save.mutate(
              names.map((username) => ({
                username,
                input: { granted: grants || (stored.get(username)?.granted ?? false), ...quota },
              })),
              {
                onSuccess: (results) => {
                  const failures = results.filter((r) => r.error !== null);
                  if (failures.length === 0) {
                    close(false);
                    return;
                  }
                  // Keep only the failures selected, so a second submit retries just those.
                  const left = failures.map((f) => f.username);
                  setOutcome(results);
                  setSelected(left);
                  setTyped(left.join('\n'));
                },
              },
            );
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>

          <div className="oai:space-y-2">
            {directoryPending ? (
              <>
                <Label>Users</Label>
                <Skeleton className="oai:h-56 oai:w-full" />
              </>
            ) : picker ? (
              <>
                <div className="oai:flex oai:items-baseline oai:justify-between oai:gap-2">
                  <Label id={`${id}-users`}>Users</Label>
                  <span
                    aria-live="polite"
                    className="oai:text-xs oai:tabular-nums oai:text-muted-foreground"
                  >
                    {selected.length > 0 ? `${selected.length} selected` : null}
                  </span>
                </div>
                <Command
                  aria-labelledby={`${id}-users`}
                  className="oai:rounded-md oai:border oai:bg-transparent"
                >
                  <CommandInput placeholder="Search by name or role" />
                  <CommandList className="oai:max-h-60" aria-multiselectable="true">
                    <CommandEmpty>No dashboard user matches.</CommandEmpty>
                    {[...directory.users]
                      .sort((a, b) => a.name.localeCompare(b.name))
                      .map((u) => {
                        const reason = blocked(u.name);
                        const checked = selected.includes(u.name);
                        return (
                          <CommandItem
                            key={u.name}
                            value={u.name}
                            keywords={u.roles}
                            disabled={reason !== null}
                            aria-checked={reason === null ? checked : undefined}
                            onSelect={() => toggle(u.name)}
                            className="oai:mx-1 oai:my-0.5 oai:gap-3 oai:py-2 oai:first:mt-1 oai:last:mb-1"
                          >
                            <span
                              aria-hidden
                              className={cn(
                                'oai:flex oai:size-4 oai:shrink-0 oai:items-center oai:justify-center oai:rounded-[4px] oai:border oai:border-input',
                                checked && 'oai:border-primary oai:bg-primary oai:text-primary-foreground',
                              )}
                            >
                              {checked ? <CheckIcon className="oai:size-3.5 oai:text-current" /> : null}
                            </span>
                            <span className="oai:min-w-0 oai:flex-1">
                              <span className="oai:block oai:truncate">{u.name}</span>
                              {u.roles.length > 0 ? (
                                <span className="oai:block oai:truncate oai:text-xs oai:text-muted-foreground">
                                  {u.roles.join(', ')}
                                </span>
                              ) : null}
                            </span>
                            {reason || admins.has(u.name) ? (
                              <span className="oai:shrink-0 oai:text-xs oai:text-muted-foreground">
                                {reason ?? 'Administrator'}
                              </span>
                            ) : null}
                          </CommandItem>
                        );
                      })}
                  </CommandList>
                </Command>
              </>
            ) : (
              <>
                <Label htmlFor={`${id}-names`}>Usernames</Label>
                <Textarea
                  id={`${id}-names`}
                  value={typed}
                  onChange={(event) => setTyped(event.target.value)}
                  placeholder={'alice, bob\ncarol'}
                  rows={3}
                  autoComplete="off"
                  spellCheck={false}
                  aria-describedby={`${id}-names-hint`}
                  aria-invalid={tooLong.length > 0 || undefined}
                  autoFocus
                />
                <p
                  id={`${id}-names-hint`}
                  className={cn(
                    'oai:text-xs',
                    tooLong.length > 0 ? 'oai:text-destructive' : 'oai:text-muted-foreground',
                  )}
                >
                  {tooLong.length > 0
                    ? `Names can be at most ${MAX_NAME} characters.`
                    : names.length > 0
                      ? `${plural(names.length, 'user')}: ${names.join(', ')}`
                      : 'The user list is not available, so type dashboard usernames. Separate them with commas, spaces or new lines.'}
                </p>
              </>
            )}
          </div>

          <div className="oai:space-y-2">
            <Label id={`${id}-limit`}>Limit</Label>
            <LimitChoice
              label="Limit for the new users"
              draft={draft}
              onChange={setDraft}
              defaultText={defaultLimitText(
                data.default_quota.tokens,
                data.default_quota.window,
                false,
              )}
              window={data.default_quota.window}
              disabled={save.isPending}
            />
          </div>

          {failed.length > 0 ? (
            <Alert variant="destructive">
              <AlertCircleIcon aria-hidden />
              <AlertTitle>
                {failed.length === 1
                  ? `Could not save ${failed[0]?.username}`
                  : `Could not save ${failed.length} users`}
              </AlertTitle>
              <AlertDescription>
                <ul className="oai:space-y-0.5">
                  {failed.map((f) => (
                    <li key={f.username}>
                      <span className="oai:font-medium">{f.username}</span>: {f.error}
                    </li>
                  ))}
                </ul>
                <p className="oai:mt-1">
                  {savedCount > 0
                    ? `${plural(savedCount, 'other user')} saved. Submit again to retry the rest.`
                    : 'Nothing was saved. Submit again to retry.'}
                </p>
              </AlertDescription>
            </Alert>
          ) : null}

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => close(false)} disabled={save.isPending}>
              Cancel
            </Button>
            <Button type="submit" disabled={!ready}>
              {save.isPending ? 'Saving...' : submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
