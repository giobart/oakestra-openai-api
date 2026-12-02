import { cn } from '@oakestra/ui';
import { useMemo, useRef, type CSSProperties } from 'react';

import type { UsageReport } from '../types';

export interface SeriesColor {
  light: string;
  dark: string;
}

// The eight categorical slots of the dataviz palette in fixed order, stepped separately for the
// dark surface. A ninth hue is never invented: the backend folds the rest into "Other", which
// stays neutral so it never reads as a series of its own.
const SLOTS: readonly SeriesColor[] = [
  { light: '#2a78d6', dark: '#3987e5' },
  { light: '#eb6834', dark: '#d95926' },
  { light: '#1baf7a', dark: '#199e70' },
  { light: '#eda100', dark: '#c98500' },
  { light: '#e87ba4', dark: '#d55181' },
  { light: '#008300', dark: '#008300' },
  { light: '#6250d6', dark: '#9085e9' },
  { light: '#e34948', dark: '#e66767' },
];
const OTHER_COLOR: SeriesColor = { light: '#8a8984', dark: '#7a7973' };

/**
 * One color per series, in the report's order (also the order of its groups). A group keeps its
 * slot across refetches and filters, so colors don't jump around. Kept out of usage-chart so the
 * table can use it without pulling in recharts.
 */
export function useSeriesColors(report: UsageReport): SeriesColor[] {
  const slots = useRef(new Map<string, number>());
  return useMemo(
    () =>
      report.series.map((series, i) => {
        if (series.other) return OTHER_COLOR;
        const id = `${report.group_by}:${series.key}`;
        if (!slots.current.has(id)) {
          const used = new Set(slots.current.values());
          const free = SLOTS.findIndex((_, slot) => !used.has(slot));
          slots.current.set(id, free >= 0 ? free : i % SLOTS.length);
        }
        return SLOTS[slots.current.get(id)!]!;
      }),
    [report.group_by, report.series],
  );
}

/** Inline style that hands a series color to `oai:bg-(--series)` in both themes. */
export function seriesStyle(color: SeriesColor): CSSProperties {
  return { '--series-light': color.light, '--series-dark': color.dark } as CSSProperties;
}

export const seriesBg = 'oai:bg-(--series-light) oai:dark:bg-(--series-dark)';

export function Swatch({ color, className }: { color: SeriesColor; className?: string }) {
  return (
    <span
      aria-hidden
      style={seriesStyle(color)}
      className={cn('oai:inline-block oai:size-2.5 oai:shrink-0 oai:rounded-[3px]', seriesBg, className)}
    />
  );
}
