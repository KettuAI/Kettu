import { Fragment, useContext, type ReactNode } from 'react'
import { VisitContext } from './pane-context'

/**
 * What starts afresh each time its session opens, such as the composer, with its menus closed and
 * the draft as it was saved. It is left out while the session is kept behind another.
 */
export function EachVisit({ children }: { children: ReactNode }) {
  const visit = useContext(VisitContext)
  return visit === null ? null : <Fragment key={visit}>{children}</Fragment>
}
