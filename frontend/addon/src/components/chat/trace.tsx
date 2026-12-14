import type * as React from 'react';
import { ChevronRightIcon } from 'lucide-react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger, cn } from '@oakestra/ui';

function Trace({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="trace"
      className={cn(
        'oai:flex oai:w-full oai:min-w-0 oai:flex-col oai:gap-2 oai:*:has-[>[data-slot=trace-line]]:flex oai:*:has-[>[data-slot=trace-line]]:w-fit oai:*:has-[>[data-slot=trace-line]]:max-w-full oai:*:has-[>[data-slot=trace-line]]:min-w-0 oai:*:has-[>[data-slot=trace-line]]:rounded-md oai:*:has-[>[data-slot=trace-line]]:text-left oai:*:has-[>[data-slot=trace-line]]:outline-none oai:*:has-[>[data-slot=trace-line]]:focus-visible:ring-2 oai:*:has-[>[data-slot=trace-line]]:focus-visible:ring-ring/50',
        className,
      )}
      {...props}
    />
  );
}

function TraceLine({
  className,
  status,
  ...props
}: React.ComponentProps<'span'> & {
  status?: 'running' | 'error' | 'pending';
}) {
  return (
    <span
      data-slot="trace-line"
      data-status={status}
      className={cn(
        'oai:flex oai:w-fit oai:max-w-full oai:min-w-0 oai:items-center oai:gap-2 oai:text-sm oai:text-muted-foreground oai:transition-colors oai:in-[a,button]:cursor-pointer oai:in-[a:hover,button:hover]:text-foreground oai:data-[status=error]:text-destructive oai:data-[status=error]:in-[a:hover,button:hover]:text-destructive oai:data-[status=pending]:opacity-60 oai:data-[status=running]:*:data-[slot=trace-title]:motion-safe:animate-pulse',
        className,
      )}
      {...props}
    />
  );
}

function TraceIcon({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="trace-icon"
      aria-hidden="true"
      className={cn(
        "oai:flex oai:size-4 oai:shrink-0 oai:items-center oai:justify-center oai:[&_svg]:pointer-events-none oai:[&_svg:not([class*='size-'])]:size-4 oai:[[data-slot=trace-title]~&]:-ml-1",
        className,
      )}
      {...props}
    />
  );
}

function TraceTitle({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span data-slot="trace-title" className={cn('oai:min-w-0 oai:truncate', className)} {...props} />
  );
}

function TraceDescription({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="trace-description"
      className={cn('oai:shrink-0 oai:text-muted-foreground oai:tabular-nums', className)}
      {...props}
    />
  );
}

function TraceCollapsible({
  className,
  ...props
}: Omit<React.ComponentProps<typeof Collapsible>, 'asChild' | 'open'> &
  (
    | { open?: undefined }
    | {
        open: boolean;
        onOpenChange: NonNullable<React.ComponentProps<typeof Collapsible>['onOpenChange']>;
      }
  )) {
  return (
    <Collapsible
      data-slot="trace-collapsible"
      className={cn('oai:flex oai:w-full oai:min-w-0 oai:flex-col', className)}
      {...props}
    />
  );
}

function TraceCollapsibleTrigger({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof CollapsibleTrigger>, 'asChild'>) {
  return (
    <CollapsibleTrigger
      data-slot="trace-collapsible-trigger"
      className={cn(
        'oai:group/trace-collapsible-trigger oai:flex oai:w-fit oai:max-w-full oai:min-w-0 oai:cursor-pointer oai:items-center oai:gap-1 oai:rounded-md oai:text-left oai:text-muted-foreground oai:transition-colors oai:outline-none oai:hover:text-foreground oai:focus-visible:ring-2 oai:focus-visible:ring-ring/50 oai:has-[[data-status=error]]:text-destructive',
        className,
      )}
      {...props}
    >
      {children}
      <TraceIcon className="oai:transition-transform oai:group-aria-expanded/trace-collapsible-trigger:rotate-90">
        <ChevronRightIcon />
      </TraceIcon>
    </CollapsibleTrigger>
  );
}

function TraceCollapsibleContent({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof CollapsibleContent>, 'asChild'>) {
  return (
    <CollapsibleContent
      data-slot="trace-collapsible-content"
      className="oai:min-w-0 oai:overflow-hidden"
      {...props}
    >
      <div
        data-slot="trace-collapsible-content-inner"
        className={cn(
          'oai:mt-2 oai:mb-1 oai:ml-[calc(--spacing(2)-1px)] oai:min-w-0 oai:border-l oai:pr-1 oai:pl-4 oai:leading-relaxed oai:wrap-break-word oai:text-muted-foreground',
          className,
        )}
      >
        {children}
      </div>
    </CollapsibleContent>
  );
}

export {
  Trace,
  TraceLine,
  TraceIcon,
  TraceTitle,
  TraceDescription,
  TraceCollapsible,
  TraceCollapsibleTrigger,
  TraceCollapsibleContent,
};
