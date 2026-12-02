import { describe, expect, it } from 'vitest';

import { formatTokensInput, limitHint, parseTokens } from './tokens';

describe('parseTokens', () => {
  it.each([
    ['1000000', 1_000_000],
    ['1,000,000', 1_000_000],
    ['1 000 000', 1_000_000],
    ['500k', 500_000],
    ['500 K', 500_000],
    ['1.5M', 1_500_000],
    ['2m', 2_000_000],
    ['1b', 1_000_000_000],
    ['.5k', 500],
    ['0', 0],
    [' 42 ', 42],
  ])('reads %j as %d', (text, want) => {
    expect(parseTokens(text)).toBe(want);
  });

  it.each(['', 'abc', '-5', '1.5', '1.2345k', '5x', 'k', '1e6', '99999999999999999b'])(
    'refuses %j',
    (text) => {
      expect(parseTokens(text)).toBeNull();
    },
  );
});

describe('formatTokensInput', () => {
  it('groups plain digits and leaves shorthand alone', () => {
    expect(formatTokensInput('1000000')).toBe('1,000,000');
    expect(formatTokensInput('1,0000')).toBe('10,000');
    expect(formatTokensInput('1.5')).toBe('1.5');
    expect(formatTokensInput('500k')).toBe('500k');
    expect(formatTokensInput('')).toBe('');
  });
});

describe('limitHint', () => {
  it('spreads the limit over the window', () => {
    expect(limitHint(1_000_000, '30d')).toBe('1M tokens, about 33.3K per day');
    expect(limitHint(1_000_000, '1d')).toBe('1M tokens a day');
    expect(limitHint(0, '7d')).toMatch(/refused/);
  });
});
