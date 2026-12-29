// Pieces shared between a floating side chat window and a side chat tab in the side panel.

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  ArrowUpRight01Icon,
  Chatting01Icon,
  Delete02Icon,
  Download04Icon,
  InformationCircleIcon,
  MoreHorizontalIcon,
  PencilEdit01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { emitAppEvent } from '@renderer/app/events'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Spinner } from '@renderer/components/ui/spinner'
import { exportConversation } from '@renderer/features/session/export-conversation'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { usePane } from '@renderer/features/split/pane-context'
import { tokens } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { agentName } from '@renderer/stores/agents'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useSidesStore, useSideWindow } from '@renderer/stores/sides'
import { useThreadsStore } from '@renderer/stores/threads'
import { askInSide, deleteSide, heldPassage, keepSide, openApart } from './side-actions'

const SUGGESTED = ['progress', 'files', 'missed'] as const

/** The pane as a side chat sees it: one of its own, in focus while the keyboard is in it. */
export function useSidePaneContext(side: SessionSummary | undefined, suffix = 'side') {
  const pane = usePane()
  const active = useSidesStore((s) => s.active !== null && s.active === side?.id)
  const { id, projectPath } = side ?? {}
  return useMemo(
    () => ({
      paneId: `${pane?.paneId ?? ''}:${suffix}:${id ?? ''}`,
      view: { kind: 'session' as const, sessionId: id ?? '', projectPath: projectPath ?? '' },
      focused: active && (pane?.focused ?? true),
      cornered: false,
      split: false,
    }),
    [pane, suffix, active, id, projectPath],
  )
}

/** Gives a side chat's composer the focus, or has it send its question, once it is there. */
export function useSideArrival(sideId: string | null): void {
  const arriving = useSidesStore((s) => (s.arriving?.id === sideId ? s.arriving : null))
  const ready = useThreadsStore((s) => !!sideId && !!s.replicas[sideId]?.state)
  useEffect(() => {
    if (!arriving || !ready) return
    const frame = requestAnimationFrame(() => {
      const current = useSidesStore.getState().arriving
      if (current?.id !== arriving.id) return
      useSidesStore.setState({ arriving: null })
      emitAppEvent({ kind: 'focus-composer', sessionId: arriving.id })
      if (arriving.send) {
        emitAppEvent({ kind: 'send-composer', sessionId: arriving.id, paneId: null })
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [arriving, ready])
}

/** The status mark of a side chat in menus and lists. */
export function SideMark({ side }: { side: SessionSummary }): ReactNode {
  if (side.status === 'awaiting_permission') {
    return (
      <span className="flex size-3.75 shrink-0 items-center justify-center">
        <span className="ks-side__dot" />
      </span>
    )
  }
  if (side.status === 'running' || side.status === 'starting') {
    return <TurnDots phase="working" className="size-3.5 text-(--control-on)" />
  }
  return <MenuGlyph icon={Chatting01Icon} />
}

/** The More menu of an asked side chat: rename, keep as session, export, delete. */
export function SideMoreMenu({
  sessionId,
  side,
  onRename,
  compact = false,
}: {
  sessionId: string
  side: SessionSummary
  onRename: () => void
  compact?: boolean
}) {
  const { t } = useTranslation(['session', 'sidebar'])
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className={compact ? 'kp-tool kp-tool--sm' : 'kp-tool'}
            aria-label={t('session:side.more')}
          />
        }
      >
        <PaneIcon icon={MoreHorizontalIcon} size={15} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        <DropdownMenuItem onClick={onRename}>
          <MenuGlyph icon={PencilEdit01Icon} />
          {t('session:side.rename')}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => void keepSide(sessionId, side.id)}>
          <MenuGlyph icon={ArrowUpRight01Icon} />
          {t('session:side.keep')}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => exportConversation(side)}>
          <MenuGlyph icon={Download04Icon} />
          {t('sidebar:export.menu')}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={() => deleteSide(sessionId, side.id)}>
          <MenuGlyph icon={Delete02Icon} />
          {t('session:side.delete')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** What a side chat nothing was asked in yet shows above its composer. */
export function SideBlank({ sessionId, side }: { sessionId: string; side: SessionSummary }) {
  const { t } = useTranslation('session')
  const setup = useSideWindow(sessionId, (window) => window.setup)
  const quoted = (side.side?.passages?.length ?? 0) > 0
  const agent = agentName(side.agentId, hostOfSession(side))
  return (
    <div className="ks-side__blank">
      <p>{t('side.blank')}</p>
      {!quoted && (
        <div className="ks-side__try">
          {SUGGESTED.map((key) => (
            <Button
              key={key}
              size="sm"
              variant="outline"
              onClick={() => askInSide(sessionId, side.id, t(`side.suggest.${key}`))}
            >
              {t(`side.suggest.${key}`)}
            </Button>
          ))}
        </div>
      )}
      {setup?.way === 'uncached' && (
        <p className="ks-side__cost">
          <Glyph icon={InformationCircleIcon} size={15} />
          <span>
            {setup.rereads
              ? t('side.cost', { agent, tokens: tokens(setup.rereads) })
              : t('side.costUnknown', { agent })}
          </span>
        </p>
      )}
    </div>
  )
}

/** Why no side chat can be asked here, and what can be done instead. */
export function SideCannotAsk({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation('session')
  const way = useSideWindow(sessionId, (window) => window.setup?.way)
  const main = useSessionsStore((s) => s.byId[sessionId])
  const used = useThreadsStore((s) => s.replicas[sessionId]?.state?.session.usage?.used ?? 0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!main) return null
  const agent = agentName(main.agentId, hostOfSession(main))
  const passage = heldPassage(sessionId)
  const apart = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await openApart(sessionId)
    } catch (e) {
      setError(errorMessage(e))
      setBusy(false)
    }
  }
  if (way !== 'separate') {
    return (
      <div className="ks-side__cannot">
        <h3>{way === 'old' ? t('side.old.title') : t('side.none.title', { agent })}</h3>
        <p>{way === 'old' ? t('side.old.body') : t('side.none.body')}</p>
      </div>
    )
  }
  return (
    <div className="ks-side__cannot">
      <h3>{t('side.apart.title', { agent })}</h3>
      <p>
        {used > 0 ? t('side.apart.bodyTokens', { tokens: tokens(used) }) : t('side.apart.body')}
      </p>
      {passage && <blockquote>{passage.text}</blockquote>}
      <Button className="self-start" disabled={busy} onClick={() => void apart()}>
        {busy && <Spinner />}
        {t('side.apart.open')}
      </Button>
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
    </div>
  )
}
