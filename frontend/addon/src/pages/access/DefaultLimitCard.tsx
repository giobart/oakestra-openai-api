import {
  Button,
  SectionCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  ToggleGroup,
  ToggleGroupItem,
} from '@oakestra/ui';
import { useId, useRef, useState } from 'react';

import { useSaveAccess } from '../../api';
import { TokenInput } from '../../components/token-input';
import { formatCount } from '../../lib';
import { groupTokens, limitHint, parseTokens, windowName } from '../../tokens';
import type { AccessSettings, QuotaWindow } from '../../types';
import { SaveStatus } from './SaveStatus';

type Mode = 'unlimited' | 'limited';

const PRESETS = [100_000, 1_000_000, 10_000_000];

export function DefaultLimitCard({ data }: { data: AccessSettings }) {
  const save = useSaveAccess();
  const id = useId();
  const tokensRef = useRef<HTMLInputElement>(null);
  const server = data.default_quota;
  // Null until edited, so the form follows the server value until then.
  const [mode, setMode] = useState<Mode | null>(null);
  const [tokens, setTokens] = useState<string | null>(null);
  const [window, setWindow] = useState<QuotaWindow | null>(null);
  const [saved, setSaved] = useState(false);

  const currentMode = mode ?? (server.tokens === null ? 'unlimited' : 'limited');
  const currentTokens = tokens ?? (server.tokens === null ? '' : groupTokens(server.tokens));
  const currentWindow = window ?? server.window;
  const parsed = parseTokens(currentTokens);
  const next = currentMode === 'limited' ? parsed : null;
  const invalid = currentMode === 'limited' && parsed === null;
  const dirty = currentWindow !== server.window || (!invalid && next !== server.tokens);
  const edited = <T,>(set: (value: T) => void) => (value: T) => {
    set(value);
    setSaved(false);
  };

  const windowSelect = (
    <Select
      value={currentWindow}
      onValueChange={edited((v: string) => setWindow(v as QuotaWindow))}
      disabled={save.isPending}
    >
      <SelectTrigger id={`${id}-window`} aria-label="Window" className="oai:w-32">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {data.windows.map((w) => (
          <SelectItem key={w} value={w}>
            {windowName(w)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (invalid) return;
        save.mutate(
          // No policy: sending the cached one could undo a policy change made in another tab.
          { default_quota: { tokens: next, window: currentWindow } },
          {
            onSuccess: () => {
              setMode(null);
              setTokens(null);
              setWindow(null);
              setSaved(true);
            },
          },
        );
      }}
    >
      <SectionCard
        title="Default limit"
        description="How many tokens each user may use, counting prompt and completion."
        footer={
          <>
            <Button type="submit" disabled={!dirty || invalid || save.isPending}>
              {save.isPending ? 'Saving...' : 'Save default limit'}
            </Button>
            <SaveStatus pending={false} saved={saved && !dirty && !save.isPending} />
          </>
        }
      >
        <div className="oai:space-y-4">
          <ToggleGroup
            type="single"
            variant="outline"
            aria-label="Default limit"
            value={currentMode}
            // Radix reports '' when the active item is clicked again; keep the mode.
            onValueChange={(v) => {
              if (!v) return;
              edited(setMode)(v as Mode);
              if (v === 'limited') requestAnimationFrame(() => tokensRef.current?.focus());
            }}
            disabled={save.isPending}
          >
            <ToggleGroupItem value="unlimited" className="oai:px-4">
              Unlimited
            </ToggleGroupItem>
            <ToggleGroupItem value="limited" className="oai:px-4">
              Limited
            </ToggleGroupItem>
          </ToggleGroup>

          {currentMode === 'limited' ? (
            <div className="oai:space-y-3">
              <div className="oai:flex oai:flex-wrap oai:items-center oai:gap-x-2 oai:gap-y-2 oai:text-sm">
                <TokenInput
                  ref={tokensRef}
                  id={`${id}-tokens`}
                  aria-label="Tokens per user"
                  aria-describedby={`${id}-hint`}
                  placeholder="1,000,000"
                  className="oai:w-36"
                  value={currentTokens}
                  onValueChange={edited(setTokens)}
                  disabled={save.isPending}
                />
                <span className="oai:text-muted-foreground">tokens per</span>
                {windowSelect}
              </div>
              <div className="oai:flex oai:flex-wrap oai:items-center oai:gap-x-3 oai:gap-y-2">
                <div className="oai:flex oai:gap-1.5" role="group" aria-label="Quick picks">
                  {PRESETS.map((n) => (
                    <Button
                      key={n}
                      type="button"
                      variant="outline"
                      size="xs"
                      aria-pressed={parsed === n}
                      aria-label={`${groupTokens(n)} tokens`}
                      className="oai:tabular-nums oai:aria-pressed:border-primary oai:aria-pressed:bg-accent/40"
                      onClick={() => edited(setTokens)(groupTokens(n))}
                      disabled={save.isPending}
                    >
                      {formatCount(n)}
                    </Button>
                  ))}
                </div>
                <p
                  id={`${id}-hint`}
                  aria-live="polite"
                  className={
                    invalid && currentTokens.trim() !== ''
                      ? 'oai:text-sm oai:text-destructive'
                      : 'oai:text-sm oai:text-muted-foreground'
                  }
                >
                  {parsed !== null
                    ? limitHint(parsed, currentWindow)
                    : currentTokens.trim() === ''
                      ? 'Type an amount such as 500k or 1.5M.'
                      : 'Use a whole number, or a shorthand such as 500k or 1.5M.'}
                </p>
              </div>
            </div>
          ) : (
            <div className="oai:flex oai:flex-wrap oai:items-center oai:gap-2 oai:text-sm">
              <span className="oai:text-muted-foreground">
                Users without their own limit are unlimited. Own limits apply per
              </span>
              {windowSelect}
            </div>
          )}

          <ul className="oai:space-y-1 oai:text-xs oai:text-muted-foreground">
            <li>Administrators are unlimited unless you give them their own limit.</li>
            <li>
              The window is the same for everyone, including users with their own limit. Limits
              are soft: the request that crosses one still finishes.
            </li>
          </ul>
        </div>
      </SectionCard>
    </form>
  );
}
