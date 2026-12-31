// The directory's parts on affectUI's Integrations: a row with its tile, name, kind, publisher
// and description, the button that installs, and the button that unfolds a section.

import { type ReactNode } from 'react'
import { Skeleton } from '@renderer/components/ui/skeleton'
import type { TileSubject } from './tile-art'
import { ItemTile } from './tiles'

export type ItemKind =
  'mcp' | 'plugin' | 'skill' | 'workflow' | 'theme' | 'avatarPack' | 'card' | 'botTemplate' | 'role'

/**
 * A row: its tile, name, facts and line open its listing, when it has one; `end` sits at the
 * row's end. The same parts make a card of Featured, where the line has room for three lines.
 * `icon` stands in for the item's tile, such as an agent's mark. The official badge shows on the
 * listing only, since every row carrying one crowds the list; the Kettu mark, rare, is the exception.
 */
export function ItemRow({
  title,
  subject,
  icon,
  quiet,
  tag,
  meta,
  line,
  lineTitle,
  extra,
  fresh,
  oneLine,
  onOpen,
  end,
}: {
  title: string
  subject?: TileSubject
  icon?: ReactNode
  /** For what an agent keeps itself. */
  quiet?: boolean
  /** After the name: a state that cannot wait for the facts under it. */
  tag?: ReactNode
  /** The facts under the name, a dot between them: its kind, who publishes it, how many use it. */
  meta?: ReactNode
  line: string | null
  /** The line's tooltip when it says more than the line. */
  lineTitle?: string
  /** Under the line, such as a workflow's steps. */
  extra?: ReactNode
  fresh?: boolean
  /** Keeps the line to one line, for a path or an address that reads no better on two. */
  oneLine?: boolean
  onOpen?: () => void
  end?: ReactNode
}) {
  const text = (
    <>
      <span className="ui-as-int-row__name">
        <span className="ui-as-int-row__label" title={title}>
          {title}
        </span>
        {tag}
      </span>
      {meta && <span className="k-mkt-meta">{meta}</span>}
      {line && (
        <span
          className="ui-as-int-row__desc"
          data-one={oneLine ? '' : undefined}
          title={lineTitle ?? line}
        >
          {line}
        </span>
      )}
      {extra}
    </>
  )
  return (
    <div className={fresh ? 'ui-as-int-row ui-as-rise' : 'ui-as-int-row'}>
      {icon ?? (subject && <ItemTile subject={subject} quiet={quiet} />)}
      {onOpen ? (
        <button type="button" className="ui-as-int-row__text k-mkt-open" onClick={onOpen}>
          {text}
        </button>
      ) : (
        <span className="ui-as-int-row__text">{text}</span>
      )}
      {end && <span className="k-mkt-row-end">{end}</span>}
    </div>
  )
}

/** A section's rows while what fills them is on its way. */
export function SkeletonRows({ rows = 6 }: { rows?: number }) {
  return (
    <div className="ui-as-int-grid" aria-hidden>
      {Array.from({ length: rows }, (_, i) => (
        <SkeletonRow key={i} />
      ))}
    </div>
  )
}

export function SkeletonRow() {
  return (
    <div className="ui-as-int-row k-mkt-skeleton" aria-hidden>
      <Skeleton className="k-mkt-skeleton__tile" />
      <span className="ui-as-int-row__text">
        <Skeleton className="k-mkt-skeleton__name" />
        <Skeleton className="k-mkt-skeleton__line" />
      </span>
    </div>
  )
}
