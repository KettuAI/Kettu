// The groups and rows a Bot's settings pages are drawn with: channels, webhooks, routines and grants.

import type { ReactNode } from 'react'
import { GroupLabel, GroupNote, RowGroup } from '@renderer/features/settings/rows'

/** A group on a Bot's settings: its head, its card and the line under it. */
export function Section({
  label,
  count,
  description,
  actions,
  foot,
  note,
  scrolls = false,
  children,
}: {
  label: string
  count?: number
  description?: ReactNode
  actions?: ReactNode
  foot?: ReactNode
  /** Under the card like `foot`, with paragraphs of its own. */
  note?: ReactNode
  /** For a list without an end: it scrolls in its card, so what is below it stays in reach. */
  scrolls?: boolean
  children: ReactNode
}) {
  return (
    <section aria-label={label} className="k-group" data-scrolls={scrolls || undefined}>
      <GroupLabel group={{ id: label, label, count, description, actions }} />
      <RowGroup>{children}</RowGroup>
      {foot && <GroupNote>{foot}</GroupNote>}
      {note}
    </section>
  )
}

/** A row of words and a control, with an icon before its words when given one. */
export function PlainRow({
  name,
  line,
  lead,
  dim,
  children,
}: {
  name: ReactNode
  line?: ReactNode
  lead?: ReactNode
  /** An entry that is off for now, such as every outside entry of a private Bot. */
  dim?: boolean
  children?: ReactNode
}) {
  return (
    <div className="k-row">
      <div className={lead ? 'ui-sg-row kbg-row' : 'ui-sg-row'} data-dim={dim || undefined}>
        {lead && (
          <span className="kbg-row__lead" aria-hidden>
            {lead}
          </span>
        )}
        <span className="ui-sg-label">
          <b>{name}</b>
          {line && <small title={typeof line === 'string' ? line : undefined}>{line}</small>}
        </span>
        {children && <span className="ui-sg-control">{children}</span>}
      </div>
    </div>
  )
}

export function Fact({ children }: { children: ReactNode }) {
  return <span className="k-fact">{children}</span>
}
