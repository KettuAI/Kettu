// A side chat opened as a tab in the session's side panel.

import { useCallback, useEffect, type FocusEvent } from 'react'
import { PictureInPictureOnIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { emitAppEvent } from '@renderer/app/events'
import { Glyph } from '@renderer/features/shell/glyph'
import { liveFallbackExcludingKey } from '@renderer/features/shell/open-surfaces'
import { PaneBody, PaneContext } from '@renderer/features/shell/panel-button'
import { clockTime, daysBefore, monthDayTime } from '@renderer/lib/format'
import { useSessionsStore } from '@renderer/stores/sessions'
import { sideAsked, useSidesStore, useSideWindow } from '@renderer/stores/sides'
import { docKey, popDocTab, shownDoc, useViewStore } from '@renderer/stores/view'
import { loadSides, popSideToFloat } from './side-actions'
import { SideBody } from './side-body'
import { SideCannotAsk, SideMoreMenu } from './side-parts'
import { SideSumUp } from './side-sum-up'
import { useSideArrival } from './use-side-pane'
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

  const asked = side !== undefined && sideAsked(side)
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
              <SideSumUp sessionId={sessionId} side={side} place="panel" />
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
      <SideBody sessionId={sessionId} side={side} place="panel" />
    </PaneBody>
  )
}
