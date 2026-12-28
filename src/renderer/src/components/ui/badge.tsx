import { cloneElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { mergeProps } from '@base-ui/react/merge-props'
import { useRender } from '@base-ui/react/use-render'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from 'cn'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { Themed } from '@renderer/features/theme-components/themed'
import { useUiPart, wordsOf } from './ui-part'

const badgeVariants = cva(
  'group/badge inline-flex h-5 w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-md border border-transparent px-1.75 py-0.5 text-caption font-semibold whitespace-nowrap transition-[color,background-color,border-color,text-decoration-color,box-shadow,opacity] focus-ring focus-visible:border-strong aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 [&_[data-icon=inline-end]]:-mr-0.25 [&_[data-icon=inline-start]]:-ml-0.25 [&>svg]:pointer-events-none [&>svg]:size-3!',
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

type BadgeProps = useRender.ComponentProps<'span'> & VariantProps<typeof badgeVariants>

const TONE = { default: 'primary', secondary: 'neutral', destructive: 'error' } as const

function Badge(props: BadgeProps) {
  const of = useUiPart('ui.badge')
  if (!of || typeof props.render === 'function') return <KettuBadge {...props} />
  const { variant, render, children, className, ...rest } = props
  const look = variant ?? 'default'
  return (
    <ThemedBadge
      of={of}
      tone={look in TONE ? TONE[look as keyof typeof TONE] : look}
      className={className}
      fallback={<KettuBadge {...props} />}
      render={isValidElement(render) ? render : undefined}
      props={rest}
    >
      {children}
    </ThemedBadge>
  )
}

/** A badge as the theme draws it, for every badge of Kettu's whatever draws it otherwise. */
function ThemedBadge({
  of,
  tone,
  className,
  children,
  fallback,
  render = <span />,
  props,
}: {
  of: ActiveComponent<'ui.badge'>
  tone: string
  className?: string
  children: ReactNode
  fallback: ReactNode
  render?: ReactElement
  props?: React.ComponentProps<'span'>
}) {
  return (
    <Themed
      of={of}
      data={{ tone, label: wordsOf(children) }}
      parts={{
        content: (
          <span className="contents [&_svg]:pointer-events-none [&_svg]:size-3">{children}</span>
        ),
      }}
      fallback={fallback}
      root={{
        render: cloneElement(
          render,
          mergeProps<'span'>(
            {
              className: cn(
                'inline-flex w-fit shrink-0 items-center justify-center whitespace-nowrap focus-ring',
                className,
              ),
              'data-slot': 'badge',
              'data-kettu-slot': 'badge',
              'data-tone': tone,
            } as React.ComponentProps<'span'>,
            render.props as React.ComponentProps<'span'>,
            props ?? {},
          ),
        ),
      }}
    />
  )
}

function KettuBadge({ className, variant = 'default', render, ...props }: BadgeProps) {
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

export { Badge, ThemedBadge, badgeVariants }
