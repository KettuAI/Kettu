import { create } from 'zustand'
import { isWorkspaceFilter } from '@shared/host-workspaces'
import { leaveSessionOffHost } from '@renderer/app/actions'
import { activeWorkspaceNewSessionScope, otherHosts, shownHosts, useHostsStore } from './hosts'
import { activeProjects, useProjectsStore } from './projects'
import { hostOfPath } from '@renderer/lib/host-paths'
import {
  ONLINE_HOSTS,
  reconcileNewSessionHostForWorkspace,
  THIS_COMPUTER,
  unpinMarketplaceHost,
  useViewStore,
} from './view'

interface HostSwitchStore {
  /** The host the window just switched to, and the choice before it, while it connects. */
  switching: { hostId: string; from: string | null } | null
}

export const useHostSwitchStore = create<HostSwitchStore>()(() => ({ switching: null }))

/**
 * 切换窗口的主机筛选范围：单台主机（`THIS_COMPUTER` 或远端 hostId）、`ONLINE_HOSTS`（在线电脑）或 `null`（全部电脑）。
 * 侧边栏会立即切换到目标范围；若当前展示的会话不在新的可见主机集合内，则离开该会话（远端尚在连接中时延后至握手结束再切换，
 * 以便取消连接时仍可留在原会话）。
 */
export function switchHost(choice: string | null, connecting: boolean): void {
  const from = useViewStore.getState().hostFilter
  if (choice === from) {
    unpinMarketplaceHost()
    return
  }
  useViewStore.setState({ hostFilter: choice })
  unpinMarketplaceHost()
  const isWorkspace = isWorkspaceFilter(choice)
  let effectiveConnecting = connecting
  if (choice !== null && choice !== THIS_COMPUTER && choice !== ONLINE_HOSTS && !isWorkspace) {
    const target = otherHosts(useHostsStore.getState()).find((h) => h.id === choice)
    if (
      target?.wsl?.startup === 'on_demand' &&
      target.connection.state === 'offline' &&
      target.connection.wslPaused === 'idle'
    ) {
      effectiveConnecting = true
      void window.kettu.hosts.wakeWsl(choice)
    } else if (
      target?.ssh?.startup === 'on_demand' &&
      target.connection.state === 'offline' &&
      target.connection.sshPaused === 'idle'
    ) {
      effectiveConnecting = true
      void window.kettu.hosts.reconnect(choice)
    }
  }
  if (
    effectiveConnecting &&
    choice !== null &&
    choice !== THIS_COMPUTER &&
    choice !== ONLINE_HOSTS &&
    !isWorkspace
  ) {
    useHostSwitchStore.setState({ switching: { hostId: choice, from } })
    return
  }
  useHostSwitchStore.setState({ switching: null })
  if (choice === null) return
  if (isWorkspace) {
    const shown = shownHosts(otherHosts(useHostsStore.getState()), choice)
    leaveSessionOffHost(shown, { keepOpen: true })
    const wsScope = activeWorkspaceNewSessionScope()
    if (wsScope) {
      const firstProject =
        activeProjects(useProjectsStore.getState().projects).find(
          (p) => hostOfPath(p.path) === wsScope.defaultHostId && !p.missing,
        )?.path ?? null
      reconcileNewSessionHostForWorkspace(
        wsScope.memberHostIds,
        wsScope.defaultHostId,
        firstProject,
      )
    }
    return
  }
  if (choice === ONLINE_HOSTS) {
    // 仅当当前会话不在在线主机集合内时才离开，避免误跳出仍在展示范围内的本机或在线远端会话。
    leaveSessionOffHost(shownHosts(otherHosts(useHostsStore.getState()), ONLINE_HOSTS))
    return
  }
  leaveSessionOffHost(choice === THIS_COMPUTER ? null : choice)
}

/** Goes back to the choice before the switch, as Esc on the connecting bar does. */
export function cancelHostSwitch(): void {
  const { switching } = useHostSwitchStore.getState()
  if (!switching) return
  useHostSwitchStore.setState({ switching: null })
  useViewStore.setState({ hostFilter: switching.from })
}

/** The switch is over: the host connected, or stopped trying, and the window leaves for it. */
export function hostSwitchSettled(): void {
  const { switching } = useHostSwitchStore.getState()
  if (!switching) return
  useHostSwitchStore.setState({ switching: null })
  if (useViewStore.getState().hostFilter === switching.hostId) {
    leaveSessionOffHost(switching.hostId)
  }
}

// Settles here rather than in the bar, which a collapsed sidebar does not show.
useHostsStore.subscribe((state) => {
  const { switching } = useHostSwitchStore.getState()
  if (!switching) return
  const host = otherHosts(state).find((h) => h.id === switching.hostId)
  if (host?.connection.state !== 'connecting') hostSwitchSettled()
})
