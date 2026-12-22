import { mergeProps } from '@base-ui/react/merge-props'
import { useRender } from '@base-ui/react/use-render'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from 'cn'

const badgeVariants = cva(
  'group/badge inline-flex h-5 w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-md border border-transparent px-1.75 py-0.5 text-caption font-semibold whitespace-nowrap transition-[color,background-color,border-color,text-decoration-color,box-shadow,opacity] focus-ring focus-visible:border-strong has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 [&>svg]:pointer-events-none [&>svg]:size-3!',
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground [a]:hover:bg-primary/80',
        secondary: 'bg-secondary text-secondary-foreground [a]:hover:bg-secondary/80',
        destructive:
          'bg-destructive/10 text-destructive dark:bg-destructive/20 [a]:hover:bg-destructive/20',
        outline: 'border-border text-foreground [a]:hover:bg-muted [a]:hover:text-muted-foreground',
        ghost: 'hover:bg-muted hover:text-muted-foreground dark:hover:bg-muted/50',
        link: 'text-primary underline-offset-4 hover:underline',
        // Status pills: a state's tint, never a decoration. Info and error can be the action itself.
        success: 'bg-success-tint text-success',
        info: 'bg-info-tint text-info [button]:hover:bg-info-tint-hover',
        warning: 'bg-warning-tint text-warning',
        error: 'bg-danger-tint text-danger [button]:hover:bg-destructive-tint-hover',
        attention: 'bg-[color-mix(in_srgb,var(--attention)_8%,var(--bg-surface))] text-attention',
        // The choice to take, such as Recommended: the fox of chosen controls on its tint.
        recommended: 'bg-control-on-tint text-control-on',
        neutral:
          'bg-subtle font-normal text-secondary shadow-[inset_0_0_0_var(--hairline)_var(--border-subtle)]',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)

function Badge({
  className,
  variant = 'default',
  render,
  ...props
}: useRender.ComponentProps<'span'> & VariantProps<typeof badgeVariants>) {
  return useRender({
    defaultTagName: 'span',
    props: mergeProps<'span'>(
      {
        className: cn(badgeVariants({ variant }), className),
        'data-kettu-slot': 'badge',
      } as React.ComponentProps<'span'>,
      props,
    ),
    render,
    state: {
      slot: 'badge',
      variant,
    },
  })
}

export { Badge, badgeVariants }
