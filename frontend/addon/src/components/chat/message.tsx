import type * as React from 'react';
import { cn } from '@oakestra/ui';

function MessageGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="message-group"
      className={cn('oai:flex oai:min-w-0 oai:flex-col oai:gap-2', className)}
      {...props}
    />
  );
}

function Message({
  className,
  align = 'start',
  ...props
}: React.ComponentProps<'div'> & { align?: 'start' | 'end' }) {
  return (
    <div
      data-slot="message"
      data-align={align}
      className={cn(
        'oai:group/message oai:relative oai:flex oai:w-full oai:min-w-0 oai:gap-2 oai:text-sm oai:data-[align=end]:flex-row-reverse',
        className,
      )}
      {...props}
    />
  );
}

function MessageAvatar({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="message-avatar"
      className={cn(
        'oai:flex oai:w-fit oai:min-w-8 oai:shrink-0 oai:items-center oai:justify-center oai:self-end oai:overflow-hidden oai:rounded-full oai:bg-muted oai:group-has-data-[slot=message-footer]/message:-translate-y-8',
        className,
      )}
      {...props}
    />
  );
}

function MessageContent({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="message-content"
      className={cn(
        'oai:flex oai:w-full oai:min-w-0 oai:flex-col oai:gap-2.5 oai:wrap-break-word oai:group-data-[align=end]/message:*:data-slot:self-end',
        className,
      )}
      {...props}
    />
  );
}

function MessageHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="message-header"
      className={cn(
        'oai:flex oai:max-w-full oai:min-w-0 oai:items-center oai:px-3 oai:text-xs oai:font-medium oai:text-muted-foreground oai:group-has-data-[variant=ghost]/message:px-0',
        className,
      )}
      {...props}
    />
  );
}

function MessageFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="message-footer"
      className={cn(
        'oai:flex oai:max-w-full oai:min-w-0 oai:items-center oai:px-3 oai:text-xs oai:font-medium oai:text-muted-foreground oai:group-has-data-[variant=ghost]/message:px-0 oai:group-data-[align=end]/message:justify-end',
        className,
      )}
      {...props}
    />
  );
}

export { MessageGroup, Message, MessageAvatar, MessageContent, MessageFooter, MessageHeader };
