import { Children, isValidElement, type ReactNode } from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from 'cn'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { Themed } from '@renderer/features/theme-components/themed'
import { useUiPart, wordsOf } from './ui-part'

function Empty(props: React.ComponentProps<'div'>) {
  const of = useUiPart('ui.empty')
  if (!of) return <KettuEmpty {...props} />
  const { children, ...rest } = props
  return (
    <ThemedEmpty of={of} {...piecesOf(children)} {...rest} fallback={<KettuEmpty {...props} />} />
  )
}

interface EmptyPieces {
  icon?: ReactNode
  title?: ReactNode
  text?: ReactNode
  /** Whatever else is in it: the buttons. */
  actions?: ReactNode
}

/** The pieces of an `Empty` by what they are, for a theme to lay out. */
function piecesOf(children: ReactNode): EmptyPieces {
  const found: EmptyPieces = {}
  const rest: ReactNode[] = []
  const look = (nodes: ReactNode): void => {
    for (const node of Children.toArray(nodes)) {
      const inside = isValidElement<{ children?: ReactNode }>(node) ? node.props.children : null
      const type = isValidElement(node) ? node.type : null
      if (type === EmptyHeader) look(inside)
      else if (type === EmptyMedia) found.icon = inside
      else if (type === EmptyTitle) found.title = inside
      else if (type === EmptyDescription) found.text = inside
      else if (type === EmptyContent) rest.push(...Children.toArray(inside))
      else rest.push(node)
    }
  }
  look(children)
  return rest.length > 0 ? { ...found, actions: rest } : found
}

/** An empty state as the theme draws it, for every one of Kettu's whatever draws it otherwise. */
function ThemedEmpty({
  of,
  icon,
  title,
  text,
  actions,
  card = false,
  className,
  fallback,
  ...props
}: Omit<React.ComponentProps<'div'>, 'title' | 'children'> &
  EmptyPieces & { of: ActiveComponent<'ui.empty'>; card?: boolean; fallback: ReactNode }) {
  return (
    <Themed
      of={of}
      data={{
        title: wordsOf(title),
        text: wordsOf(text),
        icon: isShown(icon),
        actions: isShown(actions),
        card,
      }}
      parts={{ icon, title, text, actions }}
      fallback={fallback}
      root={{
        render: (
          <div
            data-slot="empty"
            data-kettu-slot="empty"
            data-card={card ? '' : undefined}
            className={cn(
              'flex w-full min-w-0 flex-1 flex-col items-center justify-center',
              className,
            )}
            {...props}
          />
        ),
      }}
    />
  )
}

/** A list or a page with nothing in it, on the dashed frame of affectUI's shell unless `bare`. */
function EmptyNote({
  icon,
  danger = false,
  title,
  text,
  tall,
  bare,
  children,
}: Omit<EmptyPieces, 'actions'> & {
  danger?: boolean
  tall?: boolean
  bare?: boolean
  children?: ReactNode
}) {
  const of = useUiPart('ui.empty')
  const drawn = (
    <div
      data-kettu-slot="empty"
      className="ui-as-empty"
      data-tall={tall || undefined}
      data-bare={bare || undefined}
    >
      {icon && (
        <span className={cn('ui-as-empty__icon', danger && 'k-av-empty__danger')}>{icon}</span>
      )}
      <b className="ui-as-empty__title">{title}</b>
      {text && <p className="ui-as-empty__text">{text}</p>}
      {children}
    </div>
  )
  if (!of) return drawn
  return (
    <ThemedEmpty
      of={of}
      icon={icon}
      title={title}
      text={text}
      actions={children}
      card={!bare}
      className="flex-none"
      fallback={drawn}
    />
  )
}

const isShown = (node: ReactNode): boolean =>
  node !== undefined && node !== null && node !== false && node !== ''

function KettuEmpty({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="empty"
      data-kettu-slot="empty"
      className={cn(
        'flex w-full min-w-0 flex-1 flex-col items-center justify-center gap-4 rounded-xl border-dashed p-6 text-center text-balance',
        className,
      )}
      {...props}
    />
  )
}

function EmptyHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="empty-header"
      className={cn(
        'flex max-w-[calc(24rem*var(--ui-scale))] flex-col items-center gap-2',
        className,
      )}
      {...props}
    />
  )
}

const emptyMediaVariants = cva(
  'mb-2 flex shrink-0 items-center justify-center [&_svg]:pointer-events-none [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default: 'bg-transparent',
        icon: "flex size-11 shrink-0 items-center justify-center rounded-xl bg-card text-secondary shadow-card [&_svg:not([class*='size-'])]:size-5",
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)

function EmptyMedia({
  className,
  variant = 'default',
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof emptyMediaVariants>) {
  return (
    <div
      data-slot="empty-icon"
      data-variant={variant}
      className={cn(emptyMediaVariants({ variant, className }))}
      {...props}
    />
  )
}

function EmptyTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="empty-title"
      className={cn('font-heading text-subheading font-medium', className)}
      {...props}
    />
  )
}

function EmptyDescription({ className, ...props }: React.ComponentProps<'p'>) {
  return (
    <div
      data-slot="empty-description"
      className={cn(
        'max-w-90 text-small text-secondary [&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-primary',
        className,
      )}
      {...props}
    />
  )
}

function EmptyContent({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="empty-content"
      className={cn(
        'flex w-full max-w-[calc(24rem*var(--ui-scale))] min-w-0 flex-col items-center gap-2.5 text-sm text-balance',
        className,
      )}
      {...props}
    />
  )
}

export {
  Empty,
  EmptyHeader,
  EmptyTitle,
  EmptyDescription,
  EmptyContent,
  EmptyMedia,
  EmptyNote,
  ThemedEmpty,
}
