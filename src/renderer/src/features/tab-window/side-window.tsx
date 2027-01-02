import { useEffect, useState } from 'react'
import {
  ArrowUpRight01Icon,
  Delete02Icon,
  Download04Icon,
  PencilEdit01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { exportConversation } from '@renderer/features/session/export-conversation'
import { PaneBody, PaneContext, PaneIcon } from '@renderer/features/shell/panel-button'
import { SURFACE_ICON } from '@renderer/features/shell/surface-icons'
import { TabNameInput } from '@renderer/features/shell/tab-name-input'
import {
  keepSide,
  loadSides,
  nameSide,
  sideName,
  takeHanded,
} from '@renderer/features/side-window/side-actions'
import { SideBody } from '@renderer/features/side-window/side-body'
import { SideList } from '@renderer/features/side-window/side-list'
import { SideSumUp } from '@renderer/features/side-window/side-sum-up'
import { deleteSide } from '@renderer/features/side-window/side-window-actions'
import { useSideArrival } from '@renderer/features/side-window/use-side-pane'
import { useAskedSides } from '@renderer/features/side-window/use-sides'
import { useSessionsStore } from '@renderer/stores/sessions'
import { sideAsked, useSidesStore, useSideWindow } from '@renderer/stores/sides'
import { useTabWindows } from '@renderer/stores/tab-windows'
import { useThreadsStore } from '@renderer/stores/threads'
import { useTabThread } from './use-tab-thread'
import { PaneWindow } from './pane-window'
import { showOtherSide } from './side-tab'
import type { SessionTab } from './terminal-tab'
import { useWindowName } from './window-items'
import '@renderer/features/side-window/side-window.css'

/** A side chat in a window of its own, whose name leads to the session's other ones. */
export function SideTabWindow(tab: SessionTab) {
  const { sessionId } = tab
  const { t } = useTranslation(['session', 'shell', 'sidebar'])
  const sideId = useTabWindows((s) => s.own?.id ?? tab.id)
  const side = useSide(sessionId, sideId)
  const [renaming, setRenaming] = useState(false)
  const asked = side !== undefined && sideAsked(side)
  const name = asked ? sideName(side) : t('session:side.new')
  useTabThread(sessionId)
  useWindowName(name)
  return (
    <PaneWindow
      pane="side"
      tab={tab}
      lead={
        <span className="k-tw-name k-tw-side">
          <span className="k-tw-mark">
            <PaneIcon icon={SURFACE_ICON.side} size={16} />
          </span>
          <span className="k-tw-field" data-renaming={renaming || undefined}>
            <SideNames sessionId={sessionId} side={side} />
            {renaming && side && (
              <TabNameInput
                initial={name}
                label={t('session:side.name')}
                onFinish={(value) => {
                  if (value !== null) nameSide(side.id, value)
                  setRenaming(false)
                }}
              />
            )}
          </span>
        </span>
      }
      tools={
        asked
          ? [
              {
                label: t('session:side.rename'),
                icon: PencilEdit01Icon,
                divider: true,
                onSelect: () => setRenaming(true),
              },
              {
                label: t('session:side.keep'),
                icon: ArrowUpRight01Icon,
                onSelect: () => void keepSide(sessionId, side.id),
              },
              {
                label: t('sidebar:export.menu'),
                icon: Download04Icon,
                onSelect: () => exportConversation(side),
              },
            ]
          : []
      }
      ending={
        asked
          ? {
              label: t('shell:tabWindow.deleteSide'),
              icon: Delete02Icon,
              run: () => deleteSide(sessionId, side.id),
            }
          : null
      }
    >
      <PaneBody className="ks-side-pane">
        <PaneContext
          tools={side && <SideSumUp sessionId={sessionId} side={side} place="window" />}
        />
        <SideBody sessionId={sessionId} side={side} place="window" />
      </PaneBody>
    </PaneWindow>
  )
}

/** The side chat the window shows, which closes once that is a session of its own or deleted. */
function useSide(sessionId: string, sideId: string): SessionSummary | undefined {
  const side = useSessionsStore((s) => {
    const summary = s.byId[sideId]
    return summary?.side ? summary : undefined
  })
  const known = useSideWindow(sessionId, (window) => window.setup !== null)
  useEffect(() => {
    if (!known) void loadSides(sessionId).catch(() => {})
    else if (!side) window.close()
  }, [sessionId, known, side])
  useEffect(() => takeHanded(sessionId, sideId), [sessionId, sideId])
  useEffect(() => {
    // The keyboard is in no other chat of this window.
    useSidesStore.setState({ active: sideId, arriving: { id: sideId, send: false } })
  }, [sideId])
  useSideArrival(side?.id ?? null, { place: 'window' })
  return side
}

function SideNames({ sessionId, side }: { sessionId: string; side: SessionSummary | undefined }) {
  const sides = useAskedSides(sessionId)
  const old = useThreadsStore(
    (s) => (s.replicas[sessionId]?.state?.session.sideChat?.entries.length ?? 0) > 0,
  )
  return (
    <SideList sessionId={sessionId} side={side} sides={sides} old={old} onPick={showOtherSide} />
  )
}
