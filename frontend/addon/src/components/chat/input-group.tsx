import type * as React from 'react';
import { Button, Input, Textarea, cn } from '@oakestra/ui';
import { cva, type VariantProps } from 'class-variance-authority';

function InputGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="input-group"
      role="group"
      className={cn(
        'oai:group/input-group oai:relative oai:flex oai:w-full oai:items-center oai:rounded-md oai:border oai:border-input oai:shadow-xs oai:transition-[color,box-shadow] oai:outline-none oai:dark:bg-input/30',
        'oai:h-9 oai:min-w-0 oai:has-[>textarea]:h-auto',
        'oai:has-[>[data-align=inline-start]]:[&>input]:pl-2',
        'oai:has-[>[data-align=inline-end]]:[&>input]:pr-2',
        'oai:has-[>[data-align=block-start]]:h-auto oai:has-[>[data-align=block-start]]:flex-col oai:has-[>[data-align=block-start]]:[&>input]:pb-3',
        'oai:has-[>[data-align=block-end]]:h-auto oai:has-[>[data-align=block-end]]:flex-col oai:has-[>[data-align=block-end]]:[&>input]:pt-3',
        'oai:has-[[data-slot=input-group-control]:focus-visible]:border-ring oai:has-[[data-slot=input-group-control]:focus-visible]:ring-2 oai:has-[[data-slot=input-group-control]:focus-visible]:ring-ring/30',
        'oai:has-[[data-slot][aria-invalid=true]]:border-destructive oai:has-[[data-slot][aria-invalid=true]]:ring-destructive/20 oai:dark:has-[[data-slot][aria-invalid=true]]:ring-destructive/40',
        className,
      )}
      {...props}
    />
  );
}

const inputGroupAddonVariants = cva(
  'oai:flex oai:h-auto oai:cursor-text oai:items-center oai:justify-center oai:gap-2 oai:py-1.5 oai:text-sm oai:font-medium oai:text-muted-foreground oai:select-none oai:group-data-[disabled=true]/input-group:opacity-50 oai:[&>kbd]:rounded-[calc(var(--radius)-5px)] oai:[&>svg:not([class*=size-])]:size-4',
  {
    variants: {
      align: {
        'inline-start':
          'oai:order-first oai:pl-3 oai:has-[>button]:ml-[-0.45rem] oai:has-[>kbd]:ml-[-0.35rem]',
        'inline-end':
          'oai:order-last oai:pr-3 oai:has-[>button]:mr-[-0.45rem] oai:has-[>kbd]:mr-[-0.35rem]',
        'block-start':
          'oai:order-first oai:w-full oai:justify-start oai:px-3 oai:pt-3 oai:group-has-[>input]/input-group:pt-2.5 oai:[.border-b]:pb-3',
        'block-end':
          'oai:order-last oai:w-full oai:justify-start oai:px-3 oai:pb-3 oai:group-has-[>input]/input-group:pb-2.5 oai:[.border-t]:pt-3',
      },
    },
    defaultVariants: {
      align: 'inline-start',
    },
  },
);

function InputGroupAddon({
  className,
  align = 'inline-start',
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof inputGroupAddonVariants>) {
  return (
    // A pointer convenience from the shadcn source: clicking beside the controls focuses the
    // input, which keyboard users reach with Tab anyway.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions
    <div
      role="group"
      data-slot="input-group-addon"
      data-align={align}
      className={cn(inputGroupAddonVariants({ align }), className)}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('button')) {
          return;
        }
        e.currentTarget.parentElement?.querySelector('input')?.focus();
      }}
      {...props}
    />
  );
}

const inputGroupButtonVariants = cva(
  'oai:flex oai:items-center oai:gap-2 oai:text-sm oai:shadow-none',
  {
    variants: {
      size: {
        xs: 'oai:h-6 oai:gap-1 oai:rounded-[calc(var(--radius)-5px)] oai:px-2 oai:has-[>svg]:px-2 oai:[&>svg:not([class*=size-])]:size-3.5',
        sm: 'oai:h-8 oai:gap-1.5 oai:rounded-md oai:px-2.5 oai:has-[>svg]:px-2.5',
        'icon-xs': 'oai:size-6 oai:rounded-[calc(var(--radius)-5px)] oai:p-0 oai:has-[>svg]:p-0',
        'icon-sm': 'oai:size-8 oai:p-0 oai:has-[>svg]:p-0',
      },
    },
    defaultVariants: {
      size: 'xs',
    },
  },
);

function InputGroupButton({
  className,
  type = 'button',
  variant = 'ghost',
  size = 'xs',
  ...props
}: Omit<React.ComponentProps<typeof Button>, 'size'> &
  VariantProps<typeof inputGroupButtonVariants>) {
  return (
    <Button
      type={type}
      data-size={size}
      variant={variant}
      className={cn(inputGroupButtonVariants({ size }), className)}
      {...props}
    />
  );
}

function InputGroupText({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      className={cn(
        'oai:flex oai:items-center oai:gap-2 oai:text-sm oai:text-muted-foreground oai:[&_svg]:pointer-events-none oai:[&_svg:not([class*=size-])]:size-4',
        className,
      )}
      {...props}
    />
  );
}

function InputGroupInput({ className, ...props }: React.ComponentProps<'input'>) {
  return (
    <Input
      data-slot="input-group-control"
      className={cn(
        'oai:flex-1 oai:rounded-none oai:border-0 oai:bg-transparent oai:shadow-none oai:focus-visible:ring-0 oai:dark:bg-transparent',
        className,
      )}
      {...props}
    />
  );
}

function InputGroupTextarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <Textarea
      data-slot="input-group-control"
      className={cn(
        'oai:flex-1 oai:resize-none oai:rounded-none oai:border-0 oai:bg-transparent oai:py-3 oai:shadow-none oai:focus-visible:ring-0 oai:dark:bg-transparent',
        className,
      )}
      {...props}
    />
  );
}

export {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupText,
  InputGroupInput,
  InputGroupTextarea,
};
