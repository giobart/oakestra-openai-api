import type * as React from 'react';
import { Button, cn } from '@oakestra/ui';
import {
  MessageScroller as MessageScrollerPrimitive,
  useMessageScroller,
  useMessageScrollerScrollable,
  useMessageScrollerVisibility,
} from '@shadcn/react/message-scroller';
import { ArrowDownIcon } from 'lucide-react';

function MessageScrollerProvider(
  props: React.ComponentProps<typeof MessageScrollerPrimitive.Provider>,
) {
  return <MessageScrollerPrimitive.Provider {...props} />;
}

function MessageScroller({
  className,
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Root>) {
  return (
    <MessageScrollerPrimitive.Root
      data-slot="message-scroller"
      className={cn(
        'oai:group/message-scroller oai:relative oai:flex oai:size-full oai:min-h-0 oai:flex-col oai:overflow-hidden',
        className,
      )}
      {...props}
    />
  );
}

function MessageScrollerViewport({
  className,
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Viewport>) {
  return (
    <MessageScrollerPrimitive.Viewport
      data-slot="message-scroller-viewport"
      className={cn(
        'oai:size-full oai:min-h-0 oai:min-w-0 oai:scroll-fade-b oai:scrollbar-thin oai:scrollbar-gutter-stable oai:overflow-y-auto oai:overscroll-contain oai:contain-content oai:data-autoscrolling:scrollbar-none oai:data-pending-scroll:invisible',
        className,
      )}
      {...props}
    />
  );
}

function MessageScrollerContent({
  className,
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Content>) {
  return (
    <MessageScrollerPrimitive.Content
      data-slot="message-scroller-content"
      className={cn('oai:flex oai:h-max oai:min-h-full oai:flex-col oai:gap-8', className)}
      {...props}
    />
  );
}

function MessageScrollerItem({
  className,
  scrollAnchor = false,
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Item>) {
  return (
    <MessageScrollerPrimitive.Item
      data-slot="message-scroller-item"
      scrollAnchor={scrollAnchor}
      className={cn(
        'oai:min-w-0 oai:shrink-0 oai:[contain-intrinsic-size:auto_10rem] oai:[content-visibility:auto]',
        className,
      )}
      {...props}
    />
  );
}

function MessageScrollerButton({
  direction = 'end',
  className,
  children,
  render,
  variant = 'secondary',
  size = 'icon-sm',
  ...props
}: React.ComponentProps<typeof MessageScrollerPrimitive.Button> &
  Pick<React.ComponentProps<typeof Button>, 'variant' | 'size'>) {
  return (
    <MessageScrollerPrimitive.Button
      data-slot="message-scroller-button"
      data-direction={direction}
      data-variant={variant}
      data-size={size}
      direction={direction}
      className={cn(
        'oai:absolute oai:inset-s-1/2 oai:-translate-x-1/2 oai:border-border oai:bg-background oai:text-foreground oai:transition-[translate,scale,opacity] oai:duration-200 oai:hover:bg-muted oai:hover:text-foreground oai:data-[active=false]:pointer-events-none oai:data-[active=false]:scale-95 oai:data-[active=false]:opacity-0 oai:data-[active=false]:duration-400 oai:data-[active=false]:ease-[cubic-bezier(0.7,0,0.84,0)] oai:data-[active=true]:translate-y-0 oai:data-[active=true]:scale-100 oai:data-[active=true]:opacity-100 oai:data-[active=true]:ease-[cubic-bezier(0.23,1,0.32,1)] oai:data-[direction=end]:bottom-4 oai:data-[direction=end]:data-[active=false]:translate-y-full oai:data-[direction=start]:top-4 oai:data-[direction=start]:data-[active=false]:-translate-y-full oai:rtl:translate-x-1/2 oai:data-[direction=start]:[&_svg]:rotate-180',
        className,
      )}
      render={render ?? <Button variant={variant} size={size} />}
      {...props}
    >
      {children ?? (
        <>
          <ArrowDownIcon />
          <span className="oai:sr-only">
            {direction === 'end' ? 'Scroll to end' : 'Scroll to start'}
          </span>
        </>
      )}
    </MessageScrollerPrimitive.Button>
  );
}

export {
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerButton,
  useMessageScroller,
  useMessageScrollerScrollable,
  useMessageScrollerVisibility,
};
