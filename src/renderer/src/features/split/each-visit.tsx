import { Fragment, useContext, type ComponentProps, type ReactNode } from 'react'
import { AnimatePresence } from 'motion/react'
import { VisitContext } from './pane-context'

/**
 * What starts afresh each time its session opens, such as the composer, with its menus closed and
 * the draft as it was saved. It is left out while the session is kept behind another.
 */
export function EachVisit({ children }: { children: ReactNode }) {
  const visit = useContext(VisitContext)
  return visit === null ? null : <Fragment key={visit}>{children}</Fragment>
}

/**
 * `AnimatePresence` safe inside a kept session's React `<Activity>` boundary.
 *
 * When a kept session hides inside `<Activity mode="hidden">`, React detaches refs and effects
 * while preserving state. If a child changes before or on reveal, Motion's `AnimatePresence` and
 * `ExitAnimationFeature` can leave the exiting node permanently mounted at full opacity (and
 * un-popped under `mode="popLayout"`). Skipping it while hidden and keying by visit ensures each
 * reveal starts with only present children and skips initial entrance animations on revisit.
 */
export function VisitPresence({
  initial,
  children,
  ...props
}: ComponentProps<typeof AnimatePresence>) {
  const visit = useContext(VisitContext)
  if (visit === null) return null
  return (
    <AnimatePresence key={visit} initial={visit > 0 ? false : initial} {...props}>
      {children}
    </AnimatePresence>
  )
}
