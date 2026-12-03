import { formatCount } from './lib';
import type { QuotaWindow } from './types';

const SUFFIX: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9 };

// Group separators people paste or type: commas, spaces (including the narrow no-break space
// some locales print), underscores and apostrophes.
const SEPARATORS = /[,\s  _']/g;

/**
 * Reads a token amount the way people write one: "1000000", "1,000,000", "500k", "1.5M", "2m".
 * Returns null for anything that is not a whole, non-negative amount.
 */
export function parseTokens(text: string): number | null {
  const match = /^(\d+(?:\.\d*)?|\.\d+)([kmb])?$/i.exec(text.replace(SEPARATORS, ''));
  if (!match) return null;
  const value = Number(match[1]) * (match[2] ? (SUFFIX[match[2].toLowerCase()] ?? 1) : 1);
  // "1.5" without a unit is not a whole number of tokens; "1.5k" is.
  if (!Number.isSafeInteger(Math.round(value)) || Math.abs(value - Math.round(value)) > 1e-6) {
    return null;
  }
  return Math.round(value);
}

// Fixed to en-US so the separators the input adds are always ones parseTokens strips.
const grouped = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

/** 1000000 as "1,000,000". */
export const groupTokens = (n: number): string => grouped.format(n);

/**
 * The text an input should show while someone types: plain digits get thousands separators,
 * anything else (a shorthand in progress such as "1.5") is left exactly as typed.
 */
export function formatTokensInput(text: string): string {
  const digits = text.replace(SEPARATORS, '');
  if (!/^\d+$/.test(digits)) return text;
  return groupTokens(Number(digits));
}

const PER: Record<QuotaWindow, string> = { '1d': 'day', '7d': '7 days', '30d': '30 days' };
const DAYS: Record<QuotaWindow, number> = { '1d': 1, '7d': 7, '30d': 30 };

/** "day", "7 days", "30 days", for "tokens per ...". */
export const windowName = (window: QuotaWindow): string => PER[window] ?? window;

/** "24 hours", "7 days", "30 days", for a "Used (...)" column. */
export const windowSpan = (window: QuotaWindow): string =>
  window === '1d' ? '24 hours' : windowName(window);

/** "1M tokens, about 33.3K per day": what a limit means for someone budgeting by the day. */
export function limitHint(tokens: number, window: QuotaWindow): string {
  if (tokens === 0) return 'No tokens: every request is refused.';
  const days = DAYS[window] ?? 1;
  if (days === 1) return `${formatCount(tokens)} tokens a day`;
  return `${formatCount(tokens)} tokens, about ${formatCount(tokens / days)} per day`;
}

/** The hint under a token input: what the amount means, or how to fix what was typed. */
export function tokensHint(text: string, window: QuotaWindow): string {
  const tokens = parseTokens(text);
  if (tokens !== null) return limitHint(tokens, window);
  return text.trim() === ''
    ? 'Type an amount such as 500k or 1.5M.'
    : 'Use a whole number, or a shorthand such as 500k or 1.5M.';
}
