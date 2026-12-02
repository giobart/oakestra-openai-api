import { cn, Input } from '@oakestra/ui';
import { useLayoutEffect, useRef } from 'react';

import { formatTokensInput, groupTokens, parseTokens } from '../tokens';

const SEPARATOR = /[,\s  _']/;

/** How many characters that are not separators come before `index`. */
const significantBefore = (text: string, index: number) =>
  [...text.slice(0, index)].filter((c) => !SEPARATOR.test(c)).length;

/** The index just after the `count`th character that is not a separator. */
function indexAfter(text: string, count: number): number {
  if (count === 0) return 0;
  let seen = 0;
  for (let i = 0; i < text.length; i++) {
    if (!SEPARATOR.test(text.charAt(i)) && ++seen === count) return i + 1;
  }
  return text.length;
}

type TokenInputProps = Omit<
  React.ComponentProps<typeof Input>,
  'value' | 'onChange' | 'type' | 'ref'
> & {
  value: string;
  onValueChange: (value: string) => void;
  ref?: React.RefObject<HTMLInputElement | null>;
};

/**
 * A token amount field: groups digits as you type and accepts shorthand (500k, 1.5M). On blur a
 * valid shorthand is written out in full, so what gets saved is what the field shows.
 */
export function TokenInput({
  value,
  onValueChange,
  className,
  onBlur,
  ref: outerRef,
  ...props
}: TokenInputProps) {
  const ownRef = useRef<HTMLInputElement>(null);
  const ref = outerRef ?? ownRef;
  // Inserting a separator would otherwise throw the caret to the end of the field.
  const caret = useRef<number | null>(null);

  useLayoutEffect(() => {
    const input = ref.current;
    if (caret.current === null || !input || document.activeElement !== input) return;
    input.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  });

  const invalid = value.trim() !== '' && parseTokens(value) === null;

  return (
    <Input
      ref={ref}
      type="text"
      autoComplete="off"
      spellCheck={false}
      aria-invalid={invalid || undefined}
      className={cn('oai:text-right oai:tabular-nums', className)}
      value={value}
      onChange={(event) => {
        const raw = event.target.value;
        const next = formatTokensInput(raw);
        const at = event.target.selectionStart ?? raw.length;
        caret.current = indexAfter(next, significantBefore(raw, at));
        onValueChange(next);
      }}
      onBlur={(event) => {
        const parsed = parseTokens(value);
        if (parsed !== null) onValueChange(groupTokens(parsed));
        onBlur?.(event);
      }}
      {...props}
    />
  );
}
