import { useMemo } from 'react'
import type { SessionSummary } from '@shared/agent-host'
import { Spinner } from '@renderer/components/ui/spinner'
import { SessionView } from '@renderer/features/session/session-view'
import { PaneContext } from '@renderer/features/split/pane-context'
import { sideAsked, useSideWindow } from '@renderer/stores/sides'
import { asksHere } from './side-actions'
import { SideChatContext, type SidePlaceKind } from './side-context'
import { SideBlank, SideCannotAsk } from './side-parts'
import { useSidePaneContext } from './use-side-pane'

/** A side chat's conversation and composer where it has a pane to itself, or why it has none. */
export function SideBody({
  sessionId,
  side,
  place,
}: {
  sessionId: string
  side: SessionSummary | undefined
  place: SidePlaceKind
}) {
  const setup = useSideWindow(sessionId, (window) => window.setup)
  const here = useMemo(
    () => (side ? { sideId: side.id, mainId: sessionId, place } : null),
    [side?.id, sessionId, place], // eslint-disable-line react-hooks/exhaustive-deps -- its id is all that is read.
  )
  const pane = useSidePaneContext(side, place === 'panel' ? 'side-panel' : 'side-window')
  if (side && (setup === null || asksHere(setup) || sideAsked(side))) {
    return (
      <PaneContext value={pane}>
        <SideChatContext value={here}>
          <SessionView
            key={side.id}
            sessionId={side.id}
            embedded
            blank={<SideBlank sessionId={sessionId} side={side} />}
          />
        </SideChatContext>
      </PaneContext>
    )
  }
  if (setup && !asksHere(setup)) return <SideCannotAsk sessionId={sessionId} />
  return (
    <div className="ks-side__note">
      <Spinner className="size-4 text-muted-foreground" />
    </div>
  )
}
