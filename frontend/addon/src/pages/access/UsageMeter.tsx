import { cn, Progress } from '@oakestra/ui';

import { formatCount } from '../../lib';

const WARN_AT = 80;

/** Tokens used against the effective limit; a bare number when the user is unlimited. */
export function UsageMeter({
  used,
  limit,
  username,
}: {
  used: number;
  limit: number | null;
  username: string;
}) {
  if (limit === null) {
    return <span className="oai:tabular-nums">{formatCount(used)}</span>;
  }
  // A limit of 0 is reached by any use at all, and also before it.
  const percent = limit === 0 ? 100 : (used / limit) * 100;
  const level = percent >= 100 ? 'over' : percent >= WARN_AT ? 'warn' : 'ok';
  // Floor, so 99.6% does not read as a reached 100%.
  const whole = Math.floor(percent);
  const shown = percent > 0 && whole === 0 ? '<1' : String(whole);
  return (
    <div className="oai:ml-auto oai:flex oai:w-36 oai:flex-col oai:gap-1.5">
      <div className="oai:flex oai:items-baseline oai:justify-between oai:gap-2 oai:text-sm oai:tabular-nums">
        <span>
          {formatCount(used)}
          <span className="oai:text-muted-foreground"> / {formatCount(limit)}</span>
        </span>
        <span
          className={cn(
            'oai:text-xs',
            level === 'over'
              ? 'oai:font-medium oai:text-destructive'
              : level === 'warn'
                ? 'oai:font-medium oai:text-warning'
                : 'oai:text-muted-foreground',
          )}
        >
          {shown}%
        </span>
      </div>
      <Progress
        value={Math.min(100, percent)}
        aria-label={`${username} used ${shown}% of their limit`}
        className={cn(
          'oai:h-1',
          level === 'over' && 'oai:*:bg-destructive',
          level === 'warn' && 'oai:*:bg-warning',
        )}
      />
    </div>
  );
}
