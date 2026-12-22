// The heads, groups and rows of Settings with the theme's templates. Titles, names and controls are
// Kettu's; a template that leaves one out has it added after what it draws.

import type { KeyboardEventHandler, ReactNode } from 'react'
import { cn } from '@renderer/lib/utils'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { leavesOut } from '@renderer/features/theme-components/placed'
import { Themed } from '@renderer/features/theme-components/themed'
import type { GroupDef } from './model'
import { FlashMark } from './rows'
import { InGroupContext } from './themed-group-context'

/** Adds the parts a template has no place for, so nothing a page needs is ever lost. */
const adding =
  (of: ActiveComponent, needed: Readonly<Record<string, ReactNode>>, before?: ReactNode) =>
  (drawn: ReactNode): ReactNode => (
    <>
      {before}
      {drawn}
      {Object.entries(needed).map(
        ([name, part]) =>
          part &&
          leavesOut(of.template, name) && (
            <div key={name} data-kc-part="">
              {part}
            </div>
          ),
      )}
    </>
  )

/** A line of small things, such as a dot and the words after it. */
const LINE = 'flex min-w-0 items-center gap-1.75'

export function ThemedHeader({
  of,
  id,
  title,
  description,
  thing,
  state,
  actions,
  fallback,
}: {
  of: ActiveComponent<'settings.header'>
  id?: string
  title: ReactNode
  description?: ReactNode
  thing?: { item: string; icon: ReactNode; back: string; onBack: () => void }
  state?: ReactNode
  actions?: ReactNode
  fallback: ReactNode
}) {
  const heading = (
    <h1 id={id} className="k-inherit">
      {title}
    </h1>
  )
  return (
    <Themed
      of={of}
      data={{ thing: thing !== undefined, described: Boolean(description) }}
      actions={{ back: thing?.onBack }}
      parts={{
        title: heading,
        description:
          thing && description ? <span className={LINE}>{description}</span> : description,
        back: thing?.back,
        mark: thing?.icon,
        state: state && <span className={LINE}>{state}</span>,
        actions,
      }}
      root={{
        render: <header data-setting-row={thing?.item} />,
        className: 'relative',
        around: adding(of, { title: heading, actions }, thing && <FlashMark id={thing.item} />),
      }}
      fallback={fallback}
    />
  )
}

export function ThemedGroup({
  of,
  group,
  first = false,
  card,
  rows,
  note,
  fallback,
}: {
  of: ActiveComponent<'settings.group'>
  group?: GroupDef
  first?: boolean
  card: boolean
  rows: ReactNode
  note?: ReactNode
  fallback: ReactNode
}) {
  const list = rows && <InGroupContext value={card}>{rows}</InGroupContext>
  const title = group && (
    <h2 className="k-inherit">
      {group.label}
      {group.count !== undefined && <span className="k-num"> · {group.count}</span>}
      {group.badge}
    </h2>
  )
  return (
    <Themed
      of={of}
      data={{ titled: title !== undefined, described: Boolean(group?.description), first, card }}
      parts={{
        title,
        description: group?.description,
        actions: group?.actions && <span className="k-head-actions">{group.actions}</span>,
        rows: list && <div className="min-w-0 flex-1">{list}</div>,
        note: note || null,
      }}
      root={{
        around: adding(of, { title, actions: group?.actions, rows: list, note: note || null }),
      }}
      fallback={fallback}
    />
  )
}

export function ThemedRow({
  of,
  name,
  description,
  control,
  block,
  fallback,
}: {
  of: ActiveComponent<'settings.row'>
  name: ReactNode
  description?: ReactNode
  control?: ReactNode
  block: boolean
  fallback: ReactNode
}) {
  const end = control && <span className="ui-sg-control">{control}</span>
  return (
    <Themed
      of={of}
      data={{ described: Boolean(description), block }}
      parts={{ name, description, control: end }}
      root={{ className: 'relative', around: adding(of, { name, control: end }) }}
      fallback={fallback}
    />
  )
}

export function ThemedItem({
  of,
  lead,
  mark,
  name,
  end,
  open,
  className,
  onKeyDown,
  fallback,
  children,
}: {
  of: ActiveComponent<'settings.item'>
  lead?: ReactNode
  mark: ReactNode
  name: ReactNode
  end?: ReactNode
  /** How the row opens the page of its thing, when it does. */
  open?: { item: string; label: string; run: () => void }
  className?: string
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>
  fallback: ReactNode
  children?: ReactNode
}) {
  // Buttons cannot nest, so the row opens through a button laid under its content, as Kettu's own.
  const hit = open && (
    <button
      type="button"
      data-item-row={open.item}
      aria-label={open.label}
      onClick={open.run}
      className="k-hit"
    />
  )
  return (
    <Themed
      of={of}
      data={{ opens: open !== undefined }}
      parts={{
        lead,
        mark: (
          <span className="k-mark" aria-hidden>
            {mark}
          </span>
        ),
        name: <span className="k-row-title">{name}</span>,
        lines: children && <span className="ui-sg-label k-lines">{children}</span>,
        end: end && <span className="ui-sg-control">{end}</span>,
      }}
      root={{
        className: cn('relative', open && 'k-item', className),
        onKeyDown,
        around: adding(of, { name, end }, hit),
      }}
      fallback={fallback}
    />
  )
}
