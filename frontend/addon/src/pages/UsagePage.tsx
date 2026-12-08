import { useAddonPath, useSearchParam } from '@oakestra/dashboard-sdk';
import {
  Badge,
  Button,
  cn,
  EmptyState,
  formatPercent,
  PageHeader,
  QueryErrorAlert,
  SectionCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StatCard,
  StatGroup,
  ToggleGroup,
  ToggleGroupItem,
} from '@oakestra/ui';
import { createDataTableColumnHelper, DataTable } from '@oakestra/ui/data-table';
import { ActivityIcon, XIcon } from 'lucide-react';
import { useMemo } from 'react';
import { Link, useSearchParams } from 'react-router';

import { useCanUse, useIsAdmin, useKeys, useUsage } from '../api';
import { GROUP_NAMES, UsageChart, type UsageMetric } from '../components/usage-chart';
import {
  seriesBg,
  seriesStyle,
  Swatch,
  useSeriesColors,
  type SeriesColor,
} from '../components/usage-colors';
import { formatCount, formatMs, formatTps } from '../lib';
import type { UsageGroup, UsageGroupBy, UsageRange, UsageReport } from '../types';

const RANGES: readonly UsageRange[] = ['24h', '7d', '30d'];
const GROUPS: readonly { value: UsageGroupBy; label: string }[] = [
  { value: 'source', label: 'Source' },
  { value: 'api_key', label: 'API key' },
  { value: 'model', label: 'Model' },
  { value: 'node', label: 'Node' },
  { value: 'user', label: 'User' },
  { value: 'type', label: 'Type' },
];
const METRICS: readonly { value: UsageMetric; label: string }[] = [
  { value: 'tokens', label: 'Tokens' },
  { value: 'requests', label: 'Requests' },
];

const isRange = (v: string): v is UsageRange => (RANGES as readonly string[]).includes(v);
const isGroupBy = (v: string): v is UsageGroupBy => GROUPS.some((g) => g.value === v);
const isMetric = (v: string): v is UsageMetric => METRICS.some((m) => m.value === v);

export function UsagePage() {
  const path = useAddonPath();
  const admin = useIsAdmin();
  const canUse = useCanUse();
  const [rangeParam, setRange] = useSearchParam('range', '24h');
  const [groupParam, setGroupBy] = useSearchParam('group_by', 'source');
  const [metricParam, setMetric] = useSearchParam('metric', 'tokens');
  const [apiKeyId, setApiKeyId] = useSearchParam('api_key_id');
  const range = isRange(rangeParam) ? rangeParam : '24h';
  // Per-user grouping is an admin view; the backend scopes everyone else to their own rows.
  const groupBy = isGroupBy(groupParam) && (admin || groupParam !== 'user') ? groupParam : 'source';
  const metric = isMetric(metricParam) ? metricParam : 'tokens';

  const usage = useUsage({ range, groupBy, apiKeyId });
  const keys = useKeys();
  // Usage outlives revoked keys, which the key list no longer returns.
  const keyName = keys.data ? (keys.data.find((k) => k.id === apiKeyId)?.name ?? 'revoked key') : '...';

  return (
    <div className="oai:space-y-6">
      <PageHeader
        title="Usage"
        description={
          admin
            ? 'Requests and tokens served by the endpoint, per key, model, node, user or type.'
            : 'Your requests and tokens, per key, model or type.'
        }
        actions={
          <div className="oai:flex oai:flex-wrap oai:items-center oai:gap-2">
            <ToggleGroup
              type="single"
              variant="outline"
              aria-label="Time range"
              value={range}
              // Radix reports "" when the active item is clicked again; keep the range instead.
              onValueChange={(value) => value && setRange(value)}
            >
              {RANGES.map((value) => (
                <ToggleGroupItem key={value} value={value} aria-label={`Last ${value}`} className="oai:px-3">
                  {value}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <Select value={groupBy} onValueChange={setGroupBy}>
              <SelectTrigger aria-label="Group by" className="oai:w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {GROUPS.filter((group) => admin || group.value !== 'user').map((group) => (
                  <SelectItem key={group.value} value={group.value}>
                    Group by {GROUP_NAMES[group.value]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        }
      />
      {apiKeyId ? (
        <div className="oai:flex oai:flex-wrap oai:items-center oai:gap-2" aria-label="Active filters">
          <Badge variant="secondary" className="oai:gap-1 oai:pr-1">
            API key: {keyName}
            <button
              type="button"
              aria-label="Show every API key"
              className="oai:rounded-full oai:p-0.5 oai:hover:bg-muted"
              onClick={() => setApiKeyId('')}
            >
              <XIcon aria-hidden className="oai:size-3" />
            </button>
          </Badge>
        </div>
      ) : null}

      {usage.isError ? (
        <QueryErrorAlert
          title="Could not load the usage"
          error={usage.error}
          onRetry={() => void usage.refetch()}
        />
      ) : usage.isPending ? (
        <UsageSkeleton />
      ) : usage.data.total.requests === 0 ? (
        <EmptyState
          icon={<ActivityIcon />}
          title={apiKeyId ? 'No requests with this key' : 'No requests yet'}
          description={
            apiKeyId
              ? `This key sent nothing in the last ${range}.`
              : `${
                  admin
                    ? 'Requests show up here once a client calls the endpoint or someone uses the Playground.'
                    : 'Your requests show up here once a client calls the endpoint with one of your keys or you use the Playground.'
                } Nothing arrived in the last ${range}.`
          }
          action={
            canUse && !apiKeyId ? (
              <Button asChild variant="outline">
                <Link to={path('playground')}>Open the Playground</Link>
              </Button>
            ) : undefined
          }
        />
      ) : (
        // The previous report stays up while a new range or grouping loads, dimmed.
        <div
          aria-busy={usage.isPlaceholderData || undefined}
          className={cn(
            'oai:space-y-6 oai:transition-opacity',
            usage.isPlaceholderData && 'oai:opacity-60',
          )}
        >
          <UsageBody report={usage.data} metric={metric} onMetric={setMetric} />
        </div>
      )}
    </div>
  );
}

function UsageSkeleton() {
  return (
    <div className="oai:space-y-6" aria-busy>
      <StatGroup className="oai:lg:grid-cols-5">
        {['Requests', 'Tokens', 'Error rate', 'Avg time to first token', 'Output speed'].map((label) => (
          <StatCard key={label} label={label} value={undefined} hint="" loading />
        ))}
      </StatGroup>
      <Skeleton className="oai:h-[22rem] oai:w-full oai:rounded-xl" />
    </div>
  );
}

function UsageBody({
  report,
  metric,
  onMetric,
}: {
  report: UsageReport;
  metric: UsageMetric;
  onMetric: (metric: string) => void;
}) {
  const { total } = report;
  const errorRate = total.requests > 0 ? (total.errors / total.requests) * 100 : 0;
  const colors = useSeriesColors(report);
  return (
    <>
      <StatGroup className="oai:lg:grid-cols-5">
        <StatCard label="Requests" value={formatCount(total.requests)} hint={`last ${report.range}`} />
        <StatCard
          label="Tokens"
          value={formatCount(total.prompt_tokens + total.completion_tokens)}
          hint={`${formatCount(total.prompt_tokens)} in / ${formatCount(total.completion_tokens)} out`}
        />
        <StatCard
          label="Error rate"
          value={formatPercent(errorRate, errorRate > 0 && errorRate < 10 ? 1 : 0)}
          hint={`${formatCount(total.errors)} failed`}
          tone={errorRate >= 5 ? 'destructive' : errorRate > 0 ? 'warning' : 'default'}
        />
        <StatCard label="Avg time to first token" value={formatMs(total.avg_ttft_ms)} hint="from the gateway" />
        <StatCard label="Output speed" value={formatTps(total.output_tps)} hint="output tokens, end to end" />
      </StatGroup>
      <SectionCard
        title={metric === 'tokens' ? 'Tokens over time' : 'Requests over time'}
        description={`Per ${bucketName(report.bucket_sec)}, stacked by ${GROUP_NAMES[report.group_by]}.`}
        action={
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            aria-label="Chart metric"
            value={metric}
            onValueChange={(value) => value && onMetric(value)}
          >
            {METRICS.map((m) => (
              <ToggleGroupItem key={m.value} value={m.value} className="oai:px-3">
                {m.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        }
      >
        <UsageChart report={report} metric={metric} colors={colors} />
      </SectionCard>
      <GroupTable report={report} colors={colors} />
    </>
  );
}

function bucketName(sec: number): string {
  if (sec === 3600) return 'hour';
  if (sec === 86400) return 'day';
  return `${sec / 3600} hours`;
}

const col = createDataTableColumnHelper<UsageGroup>();

function GroupTable({ report, colors }: { report: UsageReport; colors: SeriesColor[] }) {
  const [, setParams] = useSearchParams();
  // Groups and series share their order, so a row's color is its series' color.
  const colorOf = useMemo(() => {
    const byRow = new Map(report.groups.map((g, i) => [g, colors[i]!]));
    return (g: UsageGroup) => byRow.get(g)!;
  }, [report.groups, colors]);
  const grand = report.total.prompt_tokens + report.total.completion_tokens;
  const groupBy = report.group_by;
  const columns = useMemo(() => {
    // Two setters in a row would each start from the same URL and the second would undo the
    // first, so both params go in one update.
    const focusKey = (id: string) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('api_key_id', id);
          next.set('group_by', 'model');
          return next;
        },
        { replace: true },
      );
    return [
      col.accessor('label', {
        header: GROUPS.find((g) => g.value === groupBy)?.label ?? 'Group',
        cell: ({ row }) => {
          const g = row.original;
          let name: React.ReactNode = g.label;
          if (groupBy === 'api_key' && !g.other && g.key !== '') {
            name = (
              <button
                type="button"
                className="oai:font-medium oai:underline-offset-4 oai:hover:underline"
                title="Show only this key"
                onClick={() => focusKey(g.key)}
              >
                {g.label}
              </button>
            );
          } else if (groupBy === 'node' && !g.other && g.key !== '') {
            name = <span className="oai:font-mono oai:text-xs">{g.label}</span>;
          }
          return (
            <span
              className={cn(
                'oai:flex oai:items-center oai:gap-2 oai:font-medium',
                g.other && 'oai:text-muted-foreground',
              )}
            >
              <Swatch color={colorOf(g)} />
              {name}
            </span>
          );
        },
      }),
      col.accessor('requests', {
        header: 'Requests',
        cell: (info) => formatCount(info.getValue()),
        meta: { numeric: true },
      }),
      col.accessor('prompt_tokens', {
        header: 'Tokens in',
        cell: (info) => formatCount(info.getValue()),
        meta: { numeric: true },
      }),
      col.accessor('completion_tokens', {
        header: 'Tokens out',
        cell: (info) => formatCount(info.getValue()),
        meta: { numeric: true },
      }),
      col.accessor((g) => g.prompt_tokens + g.completion_tokens, {
        id: 'share',
        header: 'Share of tokens',
        cell: (info) => {
          const pct = grand > 0 ? (info.getValue<number>() / grand) * 100 : 0;
          return (
            <div className="oai:flex oai:items-center oai:gap-2" title={`${formatPercent(pct)} of tokens`}>
              <div className="oai:h-1.5 oai:w-24 oai:overflow-hidden oai:rounded-full oai:bg-muted">
                <div
                  className={cn('oai:h-full oai:rounded-full', seriesBg)}
                  style={{ ...seriesStyle(colorOf(info.row.original)), width: `${pct}%` }}
                />
              </div>
              <span className="oai:w-9 oai:text-right oai:text-xs oai:text-muted-foreground oai:tabular-nums">
                {formatPercent(pct, 0)}
              </span>
            </div>
          );
        },
      }),
      col.accessor('errors', {
        header: 'Errors',
        cell: (info) => {
          const n = info.getValue();
          return <span className={n > 0 ? 'oai:text-destructive' : undefined}>{formatCount(n)}</span>;
        },
        meta: { numeric: true },
      }),
      col.accessor('avg_ttft_ms', {
        header: 'Avg TTFT',
        cell: (info) => formatMs(info.getValue()),
        meta: { numeric: true },
      }),
      col.accessor('output_tps', {
        header: 'Tokens/s',
        cell: (info) => formatTps(info.getValue()),
        meta: { numeric: true },
      }),
    ];
  }, [groupBy, grand, setParams, colorOf]);

  return (
    <DataTable
      label={`Usage by ${GROUP_NAMES[groupBy]}`}
      columns={columns}
      data={report.groups}
      getRowId={(g) => (g.other ? '__other' : `k:${g.key}`)}
      initialSorting={[{ id: 'share', desc: true }]}
      hideSearch
    />
  );
}
