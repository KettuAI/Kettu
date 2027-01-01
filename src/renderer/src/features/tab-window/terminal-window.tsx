import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ComputerTerminal01Icon,
  Layout2ColumnIcon,
  PencilEdit02Icon,
  StopCircleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { PartBoundary } from '@renderer/components/part-boundary'
import { LinkSessionContext } from '@renderer/features/session/open-link'
import { PaneBody, PaneEmpty, PaneIcon } from '@renderer/features/shell/panel-button'
import { TerminalPanel } from '@renderer/features/shell/parts'
import { TabMark } from '@renderer/features/shell/tab-mark'
import { TabNameInput } from '@renderer/features/shell/tab-name-input'
import { EndTerminal } from '@renderer/features/terminal/end-terminal'
import { hostOfPath } from '@renderer/lib/host-paths'
import { useSessionBotWorkReadOnly } from '@renderer/stores/bots'
import { useHostsStore } from '@renderer/stores/hosts'
import { sessionTitle } from '@renderer/stores/sessions'
import {
  isRunningTerminal,
  killTerminal,
  renameTerminal,
  toggleSplit,
  useDockedTerminals,
  useTerminalsStore,
  type TerminalState,
} from '@renderer/stores/terminals'
import { followOwnTerminals, openOwnTerminals, type SessionTab } from './terminal-tab'
import { TabTitleRow } from './title-row'
import { useTabSession, useWindowName } from './window-items'

/** A terminal in a window of its own, with the one it is split with. */
export function TerminalTabWindow(tab: SessionTab) {
  const { sessionId: panel, projectPath } = tab
  const { t } = useTranslation(['terminal', 'shell', 'common'])
  const session = useTabSession()
  const readOnly = useSessionBotWorkReadOnly(panel)
  const shown = useDockedTerminals(panel)
  const split = useTerminalsStore((s) => !!s.split[panel])
  const terminal = useTerminalsStore((s) => {
    const right = s.focusedSide[panel] === 'right' ? s.split[panel] : null
    return s.byId[right ?? s.active[panel] ?? ''] ?? null
  })
  const control = useTerminalsStore((s) => (terminal && s.controls[terminal.id]) ?? null)
  const error = useTerminalsStore((s) => s.errors[panel] ?? null)
  const sheet = useRef<HTMLDivElement>(null)
  const [renaming, setRenaming] = useState(false)
  const [closing, setClosing] = useState<TerminalState[]>([])
  const { failed, open } = useOwnTerminals(tab)
  const name = terminal ? (terminal.name ?? (terminal.title || terminal.shell)) : ''
  useWindowName(name)

  const end = (): void => {
    const running = shown.filter(isRunningTerminal)
    for (const other of shown) if (!running.includes(other)) void killTerminal(other.id)
    setClosing(running)
  }

  return (
    <>
      <TabTitleRow
        tools={
          readOnly || !terminal
            ? []
            : [
                {
                  label: t('terminal:tab.rename'),
                  icon: PencilEdit02Icon,
                  onSelect: () => setRenaming(true),
                },
                {
                  label: split ? t('terminal:panel.unsplit') : t('terminal:panel.split'),
                  icon: Layout2ColumnIcon,
                  onSelect: () => void toggleSplit(projectPath ?? '', panel),
                },
              ]
        }
        ending={
          readOnly || !terminal
            ? null
            : {
                label: split ? t('shell:tabWindow.endTerminals') : t('shell:tabWindow.endTerminal'),
                icon: StopCircleIcon,
                run: end,
              }
        }
      >
        <span className="k-tw-name">
          <span className="k-tw-mark">
            <TabMark
              icon={<PaneIcon icon={ComputerTerminal01Icon} size={16} />}
              control={control?.kind ?? (terminal?.agentAsks ? 'asks' : null)}
            />
          </span>
          <span className="k-tw-field" data-renaming={renaming || undefined}>
            <h1 className="truncate" title={name}>
              {name}
            </h1>
            {renaming && terminal && (
              <TabNameInput
                initial={name}
                label={t('terminal:tab.nameLabel')}
                onFinish={(value) => {
                  if (value !== null) void renameTerminal(terminal.id, value)
                  setRenaming(false)
                }}
              />
            )}
          </span>
        </span>
        {session && (
          <button
            type="button"
            className="k-tw-session"
            title={t('shell:tabWindow.showSession')}
            onClick={() => window.kettu.tabWindows?.showSession()}
          >
            {sessionTitle(session)}
          </button>
        )}
        <span className="flex-1 self-stretch" />
      </TabTitleRow>
      <div ref={sheet} className="kp-pane k-tw-pane" data-kettu-pane="terminal">
        {failed ? (
          <PaneBody>
            <PaneEmpty
              icon={<PaneIcon icon={ComputerTerminal01Icon} size={20} />}
              title={t('shell:tabWindow.terminalLost')}
              text={error ?? undefined}
            >
              <button type="button" className="kp-btn" onClick={open}>
                {t('common:actions.retry')}
              </button>
            </PaneEmpty>
          </PaneBody>
        ) : (
          terminal && (
            <LinkSessionContext value={panel}>
              <PartBoundary fallback={<div className="min-h-0 flex-1" />}>
                <TerminalPanel projectPath={projectPath ?? ''} panel={panel} />
              </PartBoundary>
            </LinkSessionContext>
          )
        )}
      </div>
      <EndTerminal
        container={sheet}
        closing={closing[0] ?? null}
        onCancel={() => setClosing([])}
        onConfirm={() => {
          const [first, ...rest] = closing
          if (first) void killTerminal(first.id)
          setClosing(rest)
        }}
      />
    </>
  )
}

/** Opens the window's terminals, again once the computer they run on is back. */
function useOwnTerminals(tab: SessionTab): { failed: boolean; open: () => void } {
  const [failed, setFailed] = useState(false)
  const [opened] = useState(tab)
  const hostId = hostOfPath(opened.projectPath ?? '')
  const online = useHostsStore(
    (s) =>
      hostId === null ||
      s.status?.hosts?.find((host) => host.id === hostId)?.connection.state === 'online',
  )
  const follows = useRef<(() => void) | null>(null)
  const opening = useRef(false)
  const open = useCallback(() => {
    if (opening.current) return
    opening.current = true
    setFailed(false)
    void openOwnTerminals(opened).then((ok) => {
      opening.current = false
      setFailed(!ok)
      if (ok) follows.current ??= followOwnTerminals(opened.sessionId)
    })
  }, [opened])
  // Asked again when the computer comes back, and once at the start whether it is there or not.
  useEffect(() => {
    if (follows.current === null) open()
  }, [open, online])
  useEffect(
    () => () => {
      follows.current?.()
      follows.current = null
    },
    [],
  )
  return { failed, open }
}
