// A side chat opened as a tab in the session's side panel.

import { useCallback, useEffect, useMemo, type FocusEvent } from 'react'
import { ArrowMoveUpLeftIcon, PictureInPictureOnIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { emitAppEvent } from '@renderer/app/events'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { SessionView } from '@renderer/features/session/session-view'
import { Glyph } from '@renderer/features/shell/glyph'
import { liveFallbackExcludingKey } from '@renderer/features/shell/open-surfaces'
import { PaneBody, PaneContext } from '@renderer/features/shell/panel-button'
import { PaneContext as SplitPaneContext } from '@renderer/features/split/pane-context'
import { clockTime, daysBefore, monthDayTime } from '@renderer/lib/format'
import { useSessionsStore } from '@renderer/stores/sessions'
import { sideAsked, useSidesStore, useSideWindow } from '@renderer/stores/sides'
import { docKey, popDocTab, shownDoc, useViewStore } from '@renderer/stores/view'
import { asksHere, loadSides, popSideToFloat } from './side-actions'
import { sumUpSide } from './side-window-actions'
import { SideChatContext } from './side-context'
import { SideBlank, SideCannotAsk, SideMoreMenu } from './side-parts'
import { useSideArrival, useSidePaneContext } from './use-side-pane'
import './side-window.css'

/** Full-height side chat living as a tab inside the side panel (or the cannot-ask notice when `sideId` is null). */
export default function SideChatPane({
  panel,
  sessionId,
  sideId,
}: {
  panel: string
  sessionId: string
  sideId: string | null
}) {
  if (sideId === null) {
    return (
      <PaneBody className="ks-side-pane">
        <SideCannotAsk sessionId={sessionId} />
      </PaneBody>
    )
  }
  return <SideChatSessionPane panel={panel} sessionId={sessionId} sideId={sideId} />
}

function SideChatSessionPane({
  panel,
  sessionId,
  sideId,
}: {
  panel: string
  sessionId: string
  sideId: string
}) {
  const { t } = useTranslation(['session', 'common'])
  const side = useSessionsStore((s) => {
    const summary = s.byId[sideId]
    return summary?.side ? summary : undefined
  })
  const leaving = useSidesStore((s) => s.leaving.includes(sideId))
  const setup = useSideWindow(sessionId, (window) => window.setup)
  const digesting = useSideWindow(sessionId, (window) => window.digesting)
  const isDigesting = digesting.includes(sideId)

  // Ensure the session's side chats are loaded when restoring a persisted side tab on launch.
  useEffect(() => {
    if (!side && !setup) void loadSides(sessionId).catch(() => {})
  }, [sessionId, side, setup])

  // Once the host has reported this session's side chats, drop a restored tab whose chat is gone.
  useEffect(() => {
    if (!setup || side || leaving) return
    const key = docKey({ kind: 'side', id: sideId })
    popDocTab(panel, key, liveFallbackExcludingKey(panel, { key }))
  }, [panel, sessionId, sideId, setup, side, leaving])

  // Track keyboard focus without closing the tab on Escape (Esc only hides floating windows).
  const leave = useCallback(() => {
    useSidesStore.setState((s) => (s.active === sideId ? { active: null } : s))
  }, [sideId])
  useEffect(() => leave, [leave])

  const paneOpen = useViewStore((s) => {
    const doc = shownDoc(s, panel)
    return s.sidePane[panel] === 'side' && doc?.kind === 'side' && doc.id === sideId
  })
  useSideArrival(side?.id ?? null, { place: 'panel', blocked: !paneOpen })

  const here = useMemo(
    () => (side ? { sideId: side.id, mainId: sessionId, place: 'panel' as const } : null),
    [side?.id, sessionId], // eslint-disable-line react-hooks/exhaustive-deps -- id and mainId identify it.
  )
  const pane = useSidePaneContext(side, 'side-panel')
  const asked = side !== undefined && sideAsked(side)
  const answered = asked && (side.lastTurn != null || side.status === 'ready')
  const readable = side !== undefined && (asksHere(setup) || asked || setup === null)
  const readAt = side?.side?.readAt ?? null
  const readText =
    readAt !== null
      ? t('session:side.read', {
          time: daysBefore(readAt) === 0 ? clockTime(readAt) : monthDayTime(readAt),
        })
      : t('session:side.notAsked')

  return (
    <PaneBody
      className="ks-side-pane"
      onFocus={() => {
        if (useSidesStore.getState().active !== sideId) useSidesStore.setState({ active: sideId })
      }}
      onBlur={(event: FocusEvent<HTMLDivElement>) => {
        const next = event.relatedTarget
        if (next instanceof Node && !event.currentTarget.contains(next)) {
          if (!(next instanceof Element && next.closest('[data-overlay-layer]'))) leave()
        }
      }}
    >
      <PaneContext
        tools={
          side && (
            <>
              {asked && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        className="ks-side__sum"
                        disabled={!answered || isDigesting}
                        onClick={() => void sumUpSide(sessionId, side.id, 'panel')}
                      />
                    }
                  >
                    {isDigesting ? (
                      <Spinner className="size-3.5" />
                    ) : (
                      <Glyph icon={ArrowMoveUpLeftIcon} size={14} />
                    )}
                    <span>
                      {isDigesting ? t('session:side.summingUp') : t('session:side.sumUp')}
                    </span>
                  </TooltipTrigger>
                  <TooltipContent>{t('session:side.sumUpNote')}</TooltipContent>
                </Tooltip>
              )}
              <button
                type="button"
                className="ks-side__sum"
                onClick={() => popSideToFloat(sessionId, side.id)}
              >
                <Glyph icon={PictureInPictureOnIcon} size={14} />
                <span>{t('session:side.popToFloat')}</span>
              </button>
              {asked && (
                <SideMoreMenu
                  sessionId={sessionId}
                  side={side}
                  compact
                  onRename={() => emitAppEvent({ kind: 'rename-side-tab', panel, sideId: side.id })}
                />
              )}
            </>
          )
        }
      >
        <div className="kp-ctx__place">
          <span>{readText}</span>
        </div>
      </PaneContext>
      {readable ? (
        <SplitPaneContext value={pane}>
          <SideChatContext value={here}>
            <SessionView
              key={side.id}
              sessionId={side.id}
              embedded
              blank={<SideBlank sessionId={sessionId} side={side} />}
            />
          </SideChatContext>
        </SplitPaneContext>
      ) : setup && !asksHere(setup) ? (
        <SideCannotAsk sessionId={sessionId} />
      ) : (
        <div className="ks-side__note">
          <Spinner className="size-4 text-muted-foreground" />
        </div>
      )}
    </PaneBody>
  )
}
