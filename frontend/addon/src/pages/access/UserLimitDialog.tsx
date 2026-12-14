import { FormDialog, useSchemaForm } from '@oakestra/ui/form';
import { useMemo } from 'react';
import { z } from 'zod';

import { useSaveAccessUser } from '../../api';
import type { DefaultQuota } from '../../types';
import { draftOf, LimitFields, limitSchema, quotaOf } from './limit';
import { type AccessRow, defaultLimitText } from './model';

const schema = z.object({ limit: limitSchema });

/** Edits one user's own limit. `row` null keeps it closed. */
export function UserLimitDialog({
  row,
  defaults,
  onClose,
}: {
  row: AccessRow | null;
  defaults: DefaultQuota;
  onClose: () => void;
}) {
  // The dialog shows the failure itself.
  const save = useSaveAccessUser(false);
  const values = useMemo(
    () => ({ limit: draftOf(row?.user ?? null, row?.admin ? null : defaults.tokens) }),
    [row, defaults.tokens],
  );
  const form = useSchemaForm({
    schema,
    values,
    onSubmit: (next) =>
      row &&
      save.mutateAsync({
        username: row.username,
        input: { granted: row.user?.granted ?? false, ...quotaOf(next.limit) },
      }),
    onSaved: onClose,
  });

  return (
    <FormDialog
      open={row !== null}
      onOpenChange={(open) => !open && onClose()}
      form={form}
      title={`Limit for ${row?.username ?? 'user'}`}
      submitLabel="Save limit"
      errorTitle="Could not save the limit"
      size="sm"
    >
      <LimitFields
        defaultText={defaultLimitText(defaults.tokens, defaults.window, row?.admin ?? false)}
        window={defaults.window}
      />
    </FormDialog>
  );
}
