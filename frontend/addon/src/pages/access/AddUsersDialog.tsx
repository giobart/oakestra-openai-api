import { cn, Field, FieldError, FieldLabel, plural, Skeleton } from '@oakestra/ui';
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '@oakestra/ui/command';
import { FormDialog, TextareaField, useSchemaForm } from '@oakestra/ui/form';
import { CheckIcon } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { useController, useFormContext, useWatch } from 'react-hook-form';
import { z } from 'zod';

import { type SavedUser, useSaveAccessUsers } from '../../api';
import type { AccessPolicy, AccessSettings, Directory } from '../../types';
import { draftOf, LimitFields, limitSchema, quotaOf } from './limit';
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


/** The picker lists directory users; without the directory names are typed instead. */
const schemaFor = (picker: boolean) =>
  z
    .object({ picked: z.array(z.string()), typed: z.string(), limit: limitSchema })
    .superRefine((value, ctx) => {
      if (picker) {
        if (value.picked.length === 0) {
          ctx.addIssue({ code: 'custom', path: ['picked'], message: 'Pick at least one user.' });
        }
        return;
      }
      const names = splitNames(value.typed);
      if (names.length === 0) {
        ctx.addIssue({ code: 'custom', path: ['typed'], message: 'Type at least one username.' });
      } else if (names.some((n) => n.length > MAX_NAME)) {
        ctx.addIssue({
          code: 'custom',
          path: ['typed'],
          message: `Names can be at most ${MAX_NAME} characters.`,
        });
      }
    });

/** The outcome of a submit that left failures, so the alert can say what was saved. */
class PartialSave extends Error {
  constructor(results: SavedUser[]) {
    const failed = results.filter((r) => r.error !== null);
    const saved = results.length - failed.length;
    super(
      [
        ...failed.map((f) => `${f.username}: ${f.error}`),
        saved > 0
          ? `${plural(saved, 'other user')} saved. Submit again to retry the rest.`
          : 'Nothing was saved. Submit again to retry.',
      ].join('\n'),
    );
    this.name = 'PartialSave';
  }
}

export function AddUsersDialog({
  open,
  onOpenChange,
  data,
  policy,
  directory,
  admins,
  directoryPending,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: AccessSettings;
  /** The policy on the page, which may be an unsaved draft. */
  policy: AccessPolicy;
  directory: Directory | undefined;
  admins: Set<string>;
  directoryPending: boolean;
}) {
  const save = useSaveAccessUsers();
  const picker = directory?.available === true;
  // Under "everyone" a row grants nothing new; it only carries a limit.
  const grants = policy !== 'everyone';
  const stored = useMemo(() => new Map(data.users.map((u) => [u.username, u])), [data.users]);
  const [failedNames, setFailedNames] = useState<string[]>([]);

  const form = useSchemaForm({
    schema: useMemo(() => schemaFor(picker), [picker]),
    defaultValues: {
      picked: [],
      typed: '',
      limit: draftOf(null, data.default_quota.tokens),
    },
    onSubmit: async (values) => {
      setFailedNames([]);
      const names = picker ? values.picked : splitNames(values.typed);
      const quota = quotaOf(values.limit);
      const results = await save.mutateAsync(
        names.map((username) => ({
          username,
          input: { granted: grants || (stored.get(username)?.granted ?? false), ...quota },
        })),
      );
      const left = results.filter((r) => r.error !== null).map((r) => r.username);
      if (left.length > 0) {
        // Keep only the failures selected, so a second submit retries just those.
        form.setValue('picked', left);
        form.setValue('typed', left.join('\n'));
        setFailedNames(left);
        throw new PartialSave(results);
      }
    },
    onSaved: () => onOpenChange(false),
  });

  const [picked, typed] = useWatch({ control: form.control, name: ['picked', 'typed'] });
  const count = picker ? picked.length : splitNames(typed).length;
  const title = grants ? 'Add users' : 'Set user limits';
  const submitLabel =
    count === 0
      ? title
      : grants
        ? `Add ${plural(count, 'user')}`
        : `Set limit for ${plural(count, 'user')}`;

  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setFailedNames([]);
        onOpenChange(next);
      }}
      form={form}
      title={title}
      description={
        policy === 'granted'
          ? 'The users you add can use the Playground and create API keys right away.'
          : policy === 'admins'
            ? 'Their access takes effect once the policy is Selected users. Their limit applies now.'
            : 'Everyone already has access. Pick users to give them a limit of their own.'
      }
      submitLabel={submitLabel}
      errorTitle={
        failedNames.length === 1
          ? `Could not save ${failedNames[0]}`
          : `Could not save ${plural(failedNames.length, 'user')}`
      }
    >
      {directoryPending ? (
        <Field>
          <FieldLabel>Users</FieldLabel>
          <Skeleton className="oai:h-56 oai:w-full" />
        </Field>
      ) : picker ? (
        <UserPicker
          users={directory.users}
          blocked={(name) => {
            if (grants && admins.has(name)) return 'Already has access';
            if (stored.has(name)) return 'Already listed';
            return null;
          }}
          admins={admins}
        />
      ) : (
        <TextareaField
          name="typed"
          label="Usernames"
          description="The user list is not available, so type dashboard usernames. Separate them with commas, spaces or new lines."
          placeholder={'alice, bob\ncarol'}
          rows={3}
          autoComplete="off"
          spellCheck={false}
        />
      )}
      <LimitFields
        defaultText={defaultLimitText(data.default_quota.tokens, data.default_quota.window, false)}
        window={data.default_quota.window}
      />
    </FormDialog>
  );
}

/** Several directory users, searchable, bound to `picked`. */
function UserPicker({
  users,
  blocked,
  admins,
}: {
  users: Directory['users'];
  /** Why a user cannot be picked, or null when they can. */
  blocked: (name: string) => string | null;
  admins: Set<string>;
}) {
  const id = useId();
  const { control } = useFormContext<{ picked: string[] }>();
  const { field, fieldState } = useController({ name: 'picked', control });
  const selected = field.value;
  const toggle = (name: string) =>
    field.onChange(
      selected.includes(name) ? selected.filter((n) => n !== name) : [...selected, name],
    );

  return (
    <Field data-invalid={fieldState.invalid || undefined}>
      <div className="oai:flex oai:items-baseline oai:justify-between oai:gap-2">
        <FieldLabel id={`${id}-users`}>Users</FieldLabel>
        <span aria-live="polite" className="oai:text-xs oai:tabular-nums oai:text-muted-foreground">
          {selected.length > 0 ? `${selected.length} selected` : null}
        </span>
      </div>
      <Command
        aria-labelledby={`${id}-users`}
        className={cn(
          'oai:rounded-md oai:border oai:bg-transparent',
          fieldState.invalid && 'oai:border-destructive',
        )}
      >
        <CommandInput placeholder="Search by name or role" />
        <CommandList className="oai:max-h-60" aria-multiselectable="true">
          <CommandEmpty>No dashboard user matches.</CommandEmpty>
          {[...users]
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
                      'oai:flex oai:size-4 oai:shrink-0 oai:items-center oai:justify-center oai:rounded-sm oai:border oai:border-input',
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
      {fieldState.error ? <FieldError>{fieldState.error.message}</FieldError> : null}
    </Field>
  );
}
