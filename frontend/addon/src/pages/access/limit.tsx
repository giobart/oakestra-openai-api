import { PresetField, type PresetFieldProps, SegmentedField } from '@oakestra/ui/form';
import { useWatch } from 'react-hook-form';
import { z } from 'zod';

import { groupTokens, parseTokens, tokensHint, windowName } from '../../tokens';
import type { AccessUserInput, QuotaWindow } from '../../types';

const TOKEN_PRESETS = [
  { value: null, label: 'Unlimited' },
  { value: 100_000, label: '100K' },
  { value: 1_000_000, label: '1M' },
  { value: 10_000_000, label: '10M' },
];

/**
 * A token limit, `null` for unlimited. A custom amount that is empty or no amount arrives as
 * `NaN`, which `z.number()` refuses with this message.
 */
export const tokenLimit = z
  .number({ error: 'Enter an amount such as 500k or 1.5M.' })
  .nullable();

/** A token limit with the usual amounts as one click each and shorthand (1.5M) under Custom. */
export function TokenLimitField(
  props: Omit<PresetFieldProps, 'presets' | 'unit' | 'parse' | 'format' | 'placeholder'>,
) {
  return (
    <PresetField
      presets={TOKEN_PRESETS}
      unit="tokens"
      parse={parseTokens}
      format={groupTokens}
      placeholder="1,500,000"
      {...props}
    />
  );
}

/**
 * One user's limit as a form edits it. `tokens` is kept while Default is chosen, so going back to
 * Own limit restores what was there; only an own limit has to be a valid amount.
 */
export const limitSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('default'), tokens: z.number().or(z.nan()).nullable() }),
  z.object({ mode: z.literal('own'), tokens: tokenLimit }),
]);

export type LimitDraft = z.infer<typeof limitSchema>;

/**
 * `startTokens` is where Own limit starts for a user who follows the default, normally the
 * default's amount, so choosing Own limit alone changes nothing about what they may use.
 */
export const draftOf = (
  input: { quota_override: boolean; token_quota: number | null } | null,
  startTokens: number | null,
): LimitDraft =>
  input?.quota_override
    ? { mode: 'own', tokens: input.token_quota }
    : { mode: 'default', tokens: startTokens };

/** The quota half of a user save. The schema has made sure an own limit is a number or null. */
export const quotaOf = (draft: LimitDraft): Omit<AccessUserInput, 'granted'> =>
  draft.mode === 'default'
    ? { quota_override: false, token_quota: null }
    : { quota_override: true, token_quota: draft.tokens };

/**
 * Default or Own limit, with the amount under Own limit. Inheriting the default is not a number,
 * so it cannot be a preset next to Unlimited: it is its own choice, and the payload says the same
 * (`quota_override`, then `token_quota`). For a `limit` object in the form.
 */
export function LimitFields({
  defaultText,
  window,
  disabled,
}: {
  /** What Default means for these users: "1M per 30 days", "unlimited". */
  defaultText: string;
  window: QuotaWindow;
  disabled?: boolean;
}) {
  const [mode, tokens] = useWatch<{ limit: LimitDraft }, ['limit.mode', 'limit.tokens']>({
    name: ['limit.mode', 'limit.tokens'],
  });
  return (
    <>
      <SegmentedField
        name="limit.mode"
        label="Limit"
        layout="stack"
        options={[
          { value: 'default', label: 'Default' },
          { value: 'own', label: 'Own limit' },
        ]}
        disabled={disabled}
        description={mode === 'default' ? `Follows the default: ${defaultText}.` : undefined}
      />
      {mode === 'own' ? (
        <TokenLimitField
          name="limit.tokens"
          label={`Tokens per ${windowName(window)}`}
          layout="stack"
          disabled={disabled}
          description={
            tokens === null ? 'No limit, whatever the default says.' : tokensHint(tokens, window)
          }
        />
      ) : null}
    </>
  );
}
