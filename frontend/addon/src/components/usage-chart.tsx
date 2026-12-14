import {
  Area,
  AreaChart,
  CartesianGrid,
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  XAxis,
  YAxis,
  type ChartConfig,
} from '@oakestra/ui/chart';
import { cn } from '@oakestra/ui';
import { useMemo } from 'react';

import { formatCount } from '../lib';
import type { UsageGroupBy, UsageReport } from '../types';
import { useSeriesColors, type SeriesColor } from './usage-colors';

export type UsageMetric = 'tokens' | 'requests';

/** How a grouping reads inside a sentence ("stacked by API key"). */
export const GROUP_NAMES: Record<UsageGroupBy, string> = {
  source: 'source',
  api_key: 'API key',
  model: 'model',
  node: 'node',
  user: 'user',
  type: 'type',
};

const dayHour = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const dayOnly = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const hourOnly = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

interface UsageChartProps {
  report: UsageReport;
  metric: UsageMetric;
  /** From useSeriesColors, when the page colors other things to match; computed here otherwise. */
  colors?: SeriesColor[];
  className?: string;
  legend?: boolean;
}

/** Stacked areas, one per group, over the report's buckets. */
export function UsageChart({ report, metric, colors, className, legend = true }: UsageChartProps) {
  const own = useSeriesColors(report);
  const palette = colors ?? own;
  const config = useMemo(() => {
    const out: ChartConfig = {};
    report.series.forEach((series, i) => {
      const color = palette[i]!;
      out[`s${i}`] = { label: series.label, color };
    });
    return out;
  }, [report.series, palette]);
  const data = useMemo(
    () =>
      report.buckets.map((time, i) => {
        const row: Record<string, number> = { time };
        report.series.forEach((series, j) => (row[`s${j}`] = series[metric][i] ?? 0));
        return row;
      }),
    [report, metric],
  );
  const axisFormat = report.bucket_sec >= 86400 ? dayOnly : report.bucket_sec >= 21600 ? dayHour : hourOnly;
  const fullFormat = report.bucket_sec >= 86400 ? dayOnly : dayHour;

  return (
    <figure
      role="img"
      aria-label={`${metric === 'tokens' ? 'Tokens' : 'Requests'} per interval over the last ${report.range}, stacked by ${GROUP_NAMES[report.group_by]}`}
      // The height sits on the figure: the chart fills it, and a caller's h-full needs this
      // element to pass the card's height on.
      className={cn('oai:m-0 oai:h-72', className)}
    >
      <ChartContainer
        config={config}
        className="oai:aspect-auto oai:h-full oai:w-full"
        initialDimension={{ width: 800, height: 288 }}
      >
        <AreaChart data={data} margin={{ left: 4, right: 8, top: 8 }}>
          <CartesianGrid vertical={false} />
          <XAxis
            dataKey="time"
            tickLine={false}
            axisLine={false}
            tickMargin={8}
            minTickGap={32}
            tickFormatter={(value: number) => axisFormat.format(value)}
          />
          <YAxis
            width={44}
            tickLine={false}
            axisLine={false}
            tickMargin={4}
            allowDecimals={false}
            tickFormatter={(value: number) => formatCount(value)}
          />
          <ChartTooltip
            content={
              <ChartTooltipContent
                labelFormatter={(_label, payload) => {
                  const time: unknown = payload[0]?.payload?.time;
                  return typeof time === 'number' ? fullFormat.format(time) : '';
                }}
              />
            }
          />
          {legend ? <ChartLegend content={<ChartLegendContent />} /> : null}
          {report.series.map((_, i) => (
            <Area
              key={`s${i}`}
              dataKey={`s${i}`}
              type="monotone"
              stackId="usage"
              fill={`var(--color-s${i})`}
              fillOpacity={0.35}
              // Legend and tooltip swatches use the stroke color, so the stroke can't be a
              // background-colored separator.
              stroke={`var(--color-s${i})`}
              strokeWidth={1.5}
              isAnimationActive={false}
            />
          ))}
        </AreaChart>
      </ChartContainer>
    </figure>
  );
}
