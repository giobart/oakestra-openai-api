import { ToggleGroup, ToggleGroupItem } from '@oakestra/ui';
import { useId, useRef } from 'react';

import { TokenInput } from '../../components/token-input';
import { groupTokens, limitHint, parseTokens } from '../../tokens';
import type { AccessUserInput, QuotaWindow } from '../../types';

export type LimitMode = 'default' | 'custom' | 'unlimited';

export interface LimitDraft {
  mode: LimitMode;
  tokens: string;
}

export const draftOf = (input: { quota_override: boolean; token_quota: number | null } | null): LimitDraft => {
  if (!input?.quota_override) return { mode: 'default', tokens: '' };
  return input.token_quota === null
    ? { mode: 'unlimited', tokens: '' }
    : { mode: 'custom', tokens: groupTokens(input.token_quota) };
};

/** The quota half of a user save, or null while a custom amount does not parse. */
export function quotaOf(draft: LimitDraft): Omit<AccessUserInput, 'granted'> | null {
  if (draft.mode === 'default') return { quota_override: false, token_quota: null };
  if (draft.mode === 'unlimited') return { quota_override: true, token_quota: null };
  const tokens = parseTokens(draft.tokens);
  return tokens === null ? null : { quota_override: true, token_quota: tokens };
}

/** Default / Custom / Unlimited, with the amount field under Custom. */
export function LimitChoice({
  draft,
  onChange,
  defaultText,
  window,
  disabled,
  label = 'Limit',
}: {
  draft: LimitDraft;
  onChange: (draft: LimitDraft) => void;
  /** What Default means for this user: "1M per 30 days", "unlimited". */
  defaultText: string;
  window: QuotaWindow;
  disabled?: boolean;
  label?: string;
}) {
  const id = useId();
  const tokensRef = useRef<HTMLInputElement>(null);
  const parsed = parseTokens(draft.tokens);
  const typed = draft.tokens.trim() !== '';

  const hint =
    draft.mode === 'default'
      ? `Follows the default: ${defaultText}.`
      : draft.mode === 'unlimited'
        ? 'No limit, whatever the default says.'
        : parsed !== null
          ? limitHint(parsed, window)
          : typed
            ? 'Use a whole number, or a shorthand such as 500k or 1.5M.'
            : 'Type an amount such as 500k or 1.5M.';

  return (
    <div className="oai:space-y-2.5">
      <ToggleGroup
        type="single"
        variant="outline"
        size="sm"
        aria-label={label}
        value={draft.mode}
        onValueChange={(v) => {
          if (!v) return;
          onChange({ ...draft, mode: v as LimitMode });
          if (v === 'custom') requestAnimationFrame(() => tokensRef.current?.focus());
        }}
        disabled={disabled}
        className="oai:w-full"
      >
        <ToggleGroupItem value="default">Default</ToggleGroupItem>
        <ToggleGroupItem value="custom">Custom</ToggleGroupItem>
        <ToggleGroupItem value="unlimited">Unlimited</ToggleGroupItem>
      </ToggleGroup>
      {draft.mode === 'custom' ? (
        <div className="oai:flex oai:items-center oai:gap-2 oai:text-sm">
          <TokenInput
            ref={tokensRef}
            aria-label="Tokens"
            aria-describedby={`${id}-hint`}
            placeholder="1,000,000"
            className="oai:h-8 oai:flex-1"
            value={draft.tokens}
            onValueChange={(tokens) => onChange({ ...draft, tokens })}
            disabled={disabled}
          />
          <span className="oai:shrink-0 oai:text-muted-foreground">tokens</span>
        </div>
      ) : null}
      <p
        id={`${id}-hint`}
        aria-live="polite"
        className={
          draft.mode === 'custom' && typed && parsed === null
            ? 'oai:text-xs oai:text-destructive'
            : 'oai:text-xs oai:text-muted-foreground'
        }
      >
        {hint}
      </p>
    </div>
  );
}
