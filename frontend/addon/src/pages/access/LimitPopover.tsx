import { Button, cn, Popover, PopoverContent, PopoverTrigger } from '@oakestra/ui';
import { ChevronDownIcon } from 'lucide-react';
import { useState } from 'react';

import { useSaveAccessUser } from '../../api';
import { windowName } from '../../tokens';
import type { DefaultQuota } from '../../types';
import { draftOf, LimitChoice, type LimitDraft, quotaOf } from './LimitChoice';
import { type AccessRow, defaultLimitText, hasOwnLimit, limitLabel } from './model';

/** The Limit cell: shows the effective limit and edits it in place. */
export function LimitPopover({ row, defaults }: { row: AccessRow; defaults: DefaultQuota }) {
  const save = useSaveAccessUser();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<LimitDraft>(() => draftOf(row.user));
  const own = hasOwnLimit(row);
  const label = limitLabel(row, defaults.tokens);
  const quota = quotaOf(draft);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        // Every opening starts from the saved value, not from an abandoned edit.
        if (next) setDraft(draftOf(row.user));
        if (!save.isPending) setOpen(next);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Limit for ${row.username}: ${label}`}
          className={cn(
            'oai:-ml-2 oai:h-7 oai:gap-1 oai:px-2 oai:tabular-nums',
            own ? 'oai:font-medium oai:text-foreground' : 'oai:font-normal oai:text-muted-foreground',
          )}
        >
          {label}
          <ChevronDownIcon aria-hidden className="oai:size-3.5 oai:opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="oai:w-80">
        <form
          className="oai:space-y-3"
          aria-label={`Limit for ${row.username}`}
          onSubmit={(event) => {
            event.preventDefault();
            if (!quota) return;
            save.mutate(
              { username: row.username, input: { granted: row.user?.granted ?? false, ...quota } },
              { onSuccess: () => setOpen(false) },
            );
          }}
        >
          <div className="oai:space-y-0.5">
            <p className="oai:text-sm oai:font-medium">Limit for {row.username}</p>
            <p className="oai:text-xs oai:text-muted-foreground">
              Tokens per {windowName(defaults.window)}, the window everyone shares.
            </p>
          </div>
          <LimitChoice
            draft={draft}
            onChange={setDraft}
            defaultText={defaultLimitText(defaults.tokens, defaults.window, row.admin)}
            window={defaults.window}
            disabled={save.isPending}
          />
          <div className="oai:flex oai:justify-end oai:gap-2 oai:pt-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setOpen(false)}
              disabled={save.isPending}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!quota || save.isPending}>
              {save.isPending ? 'Saving...' : 'Save limit'}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
