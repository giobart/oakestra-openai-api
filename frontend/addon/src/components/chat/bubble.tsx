import type * as React from 'react';
import { cn } from '@oakestra/ui';
import { cva, type VariantProps } from 'class-variance-authority';

function BubbleGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="bubble-group"
      className={cn('oai:flex oai:min-w-0 oai:flex-col oai:gap-2', className)}
      {...props}
    />
  );
}

const bubbleVariants = cva(
  'oai:group/bubble oai:relative oai:flex oai:w-fit oai:max-w-[80%] oai:min-w-0 oai:flex-col oai:gap-1 oai:group-data-[align=end]/message:self-end oai:data-[align=end]:self-end oai:data-[variant=ghost]:max-w-full',
  {
    variants: {
      variant: {
        // The person's own messages: a neutral surface, because primary is kept for controls.
        muted: 'oai:*:data-[slot=bubble-content]:bg-muted oai:*:data-[slot=bubble-content]:text-foreground',
        ghost:
          'oai:border-none oai:*:data-[slot=bubble-content]:rounded-none oai:*:data-[slot=bubble-content]:bg-transparent oai:*:data-[slot=bubble-content]:p-0',
        destructive:
          'oai:*:data-[slot=bubble-content]:bg-destructive/10 oai:*:data-[slot=bubble-content]:text-destructive oai:dark:*:data-[slot=bubble-content]:bg-destructive/20',
      },
    },
    defaultVariants: {
      variant: 'muted',
    },
  },
);

function Bubble({
  variant = 'muted',
  align = 'start',
  className,
  ...props
}: React.ComponentProps<'div'> &
  VariantProps<typeof bubbleVariants> & {
    align?: 'start' | 'end';
  }) {
  return (
    <div
      data-slot="bubble"
      data-variant={variant}
      data-align={align}
      className={cn(bubbleVariants({ variant }), className)}
      {...props}
    />
  );
}

function BubbleContent({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="bubble-content"
      className={cn(
        'oai:w-fit oai:max-w-full oai:min-w-0 oai:overflow-hidden oai:rounded-lg oai:border oai:border-transparent oai:px-3 oai:py-2 oai:text-sm oai:leading-relaxed oai:wrap-break-word oai:group-data-[align=end]/bubble:self-end oai:[button]:text-left oai:[button,a]:transition-colors oai:[button,a]:outline-none oai:[button,a]:focus-visible:border-ring oai:[button,a]:focus-visible:ring-2 oai:[button,a]:focus-visible:ring-ring/50',
        className,
      )}
      {...props}
    />
  );
}

const bubbleReactionsVariants = cva(
  'oai:absolute oai:z-10 oai:flex oai:w-fit oai:shrink-0 oai:items-center oai:justify-center oai:gap-1 oai:rounded-full oai:bg-muted oai:px-1.5 oai:py-0.5 oai:text-sm oai:ring-3 oai:ring-card oai:has-[button]:p-0',
  {
    variants: {
      side: {
        top: 'oai:top-0 oai:-translate-y-3/4',
        bottom: 'oai:bottom-0 oai:translate-y-3/4',
      },
      align: {
        start: 'oai:left-3',
        end: 'oai:right-3',
      },
    },
    defaultVariants: {
      side: 'bottom',
      align: 'end',
    },
  },
);

function BubbleReactions({
  side = 'bottom',
  align = 'end',
  className,
  ...props
}: React.ComponentProps<'div'> & {
  align?: 'start' | 'end';
  side?: 'top' | 'bottom';
}) {
  return (
    <div
      data-slot="bubble-reactions"
      data-align={align}
      data-side={side}
      className={cn(bubbleReactionsVariants({ side, align }), className)}
      {...props}
    />
  );
}

export { BubbleGroup, Bubble, BubbleContent, BubbleReactions };
