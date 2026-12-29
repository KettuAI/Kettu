// Host terminal synchronization hook for Bot conversations (#13185).

import { useEffect, useRef } from 'react'
import { isAgentPasswordWaiting } from '@shared/terminal-host'
import { hostOfPath } from '@renderer/lib/host-paths'
import {
  finishTerminalLoad,
  showTerminal,
  syncHostTerminals,
  terminalsOf,
  trackTerminalOpen,
  useTerminalsStore,
} from '@renderer/stores/terminals'
import { openAgentTerminal, useViewStore } from '@renderer/stores/view'

/**
 * Keeps a Bot chat synchronized with its host's live terminals:
 * - On remote hosts, calls `terminals.list({})` while the Bot chat is open and online so the
 *   paired device's terminal port opens immediately, discovering already-running host terminals and
 *   streaming future `terminal.info` / password-prompt broadcasts in real time.
 * - On local hosts, checks `terminals.list({})` only when `terminal-host` is already running.
 * - Auto-reveals a terminal already waiting for a password when entering a Bot chat, and manages
 *   explicit bottom-dock open/load completion.
 */
export function useBotTerminalSync(params: {
  panel: string
  homeHostId: string | null
  projectPath: string | null
  showColumnArea: boolean
  offline: boolean
  terminalAllowed: boolean
  showBottomTerminal: boolean
}): void {
  const {
    panel,
    homeHostId,
    projectPath,
    showColumnArea,
    offline,
    terminalAllowed,
    showBottomTerminal,
  } = params
  const termPrev = useRef({ panel, open: showBottomTerminal })
  const termOpening = useRef(false)

  useEffect(() => {
    if (!showColumnArea || offline || !terminalAllowed) return
    let stale = false
    const revealPasswordWaiter = () => {
      if (stale) return
      if (useViewStore.getState().bottomTerminalOpen[panel] === true) return
      const waiting = terminalsOf(useTerminalsStore.getState().byId, panel).find(
        (terminal) => !terminal.stale && isAgentPasswordWaiting(terminal),
      )
      if (!waiting) return
      openAgentTerminal(panel)
      showTerminal(panel, waiting.id)
    }
    revealPasswordWaiter()
    void syncHostTerminals(homeHostId, { onlyIfRunning: homeHostId === null }).then(() => {
      revealPasswordWaiter()
    })
    return () => {
      stale = true
    }
  }, [homeHostId, offline, panel, showColumnArea, terminalAllowed])

  useEffect(() => {
    const now = { panel, open: showBottomTerminal }
    const tracked = trackTerminalOpen(termPrev.current, now, termOpening.current)
    termOpening.current = tracked.opening
    termPrev.current = now
    if (!showBottomTerminal || !projectPath) return
    let stale = false
    void syncHostTerminals(hostOfPath(projectPath), { panel }).then((loaded) => {
      finishTerminalLoad(projectPath, panel, {
        explicitOpen: tracked.explicitOpen,
        stale,
        loaded,
      })
    })
    return () => {
      stale = true
    }
  }, [panel, projectPath, showBottomTerminal])
}
