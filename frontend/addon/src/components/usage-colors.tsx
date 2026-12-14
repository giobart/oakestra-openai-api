import { cn } from '@oakestra/ui';
import { CHART_COLOR_COUNT, seriesColor } from '@oakestra/ui/chart';
import { useMemo, useState } from 'react';

import type { UsageReport } from '../types';

/** A CSS color: one of the dashboard's chart tokens, so it follows the theme by itself. */
export type SeriesColor = string;

// A ninth hue is never invented: the backend folds the rest into "Other", which stays neutral so
// it never reads as a series of its own.
const OTHER_COLOR: SeriesColor = 'var(--muted-foreground)';

/**
 * One color per series, in the report's order (also the order of its groups). A group keeps its
 * slot across refetches and filters, so colors don't jump around; `assignSeriesColors` would
 * reassign them whenever the set of groups changes. Kept out of usage-chart so the list can use it
 * without pulling in recharts.
 */
export function useSeriesColors(report: UsageReport): SeriesColor[] {
  // A cache that lives as long as the component, mutated while rendering on purpose: a ref would be
  // the usual home, but refs may not be read during render.
  const [slots] = useState(() => new Map<string, number>());
  return useMemo(
    () =>
      report.series.map((series, i) => {
        if (series.other) return OTHER_COLOR;
        const id = `${report.group_by}:${series.key}`;
        if (!slots.has(id)) {
          const used = new Set(slots.values());
          const free = Array.from({ length: CHART_COLOR_COUNT }, (_, slot) => slot).find(
            (slot) => !used.has(slot),
          );
          slots.set(id, free ?? i % CHART_COLOR_COUNT);
        }
        return seriesColor(slots.get(id)!);
      }),
    [report.group_by, report.series, slots],
  );
}

export function Swatch({ color, className }: { color: SeriesColor; className?: string }) {
  return (
    <span
      aria-hidden
      style={{ backgroundColor: color }}
      className={cn('oai:inline-block oai:size-2.5 oai:shrink-0 oai:rounded-sm', className)}
    />
  );
}
