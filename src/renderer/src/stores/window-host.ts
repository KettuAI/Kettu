// 窗口全局主机范围（由账号/侧边栏主机切换器决定）：侧边栏与全局页面（Artifacts、Routines、
// Marketplace、Search）跟随此范围；用量页使用自身的页内独立设备筛选，不反向修改此处。

import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import {
  findHostWorkspace,
  resolveWorkspaceMemberHostIds,
  type HostWorkspace,
} from '@shared/host-workspaces'
import { focusedPane } from '@renderer/features/split/layout'
import { resolveActiveHostId } from '@renderer/lib/active-host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isMac } from '@renderer/lib/platform'
import type { HostAgentList } from '@renderer/lib/plan-readings'
import { agentsOn, listedAgents, useAgentsStore } from './agents'
import { useAgentProvidersStore, withOfficialDisabledAgents } from './agent-providers'
import { hostScope, LOCAL_SCOPE, type HostScope } from './host-scope'
import {
  isAway,
  otherHosts,
  shownHosts,
  useHostsStore,
  useLocalHostLabel,
  useOtherHosts,
  type OtherHost,
} from './hosts'
import { hostOfSession, useSessionsStore } from './sessions'
import { useSettingsStore } from './settings'
import { useViewStore } from './view'

export { resolveActiveHostId }

/** One host, null being this computer, or every host side by side. */
export type WindowHost = { kind: 'one'; hostId: string | null } | { kind: 'all' }

const ALL = 'all'

/** As a string, so a selector can return it without a new object each time. */
function keyOf(
  hosts: readonly OtherHost[],
  filter: string | null,
  workspaces: readonly HostWorkspace[],
): string | null {
  if (hosts.length === 0) return null
  const shown = shownHosts(hosts, filter, [], workspaces)
  return shown.length === 1 ? shown[0]! : ALL
}

function fromKey(key: string | null): WindowHost {
  return key === ALL ? { kind: 'all' } : { kind: 'one', hostId: key }
}

function currentKey(): string | null {
  return keyOf(
    otherHosts(useHostsStore.getState()),
    useViewStore.getState().hostFilter,
    useSettingsStore.getState().settings.hostWorkspaces,
  )
}

function useKey(): string | null {
  const filter = useViewStore((s) => s.hostFilter)
  const workspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  return useHostsStore((s) => keyOf(otherHosts(s), filter, workspaces))
}

/** The window's host now; this computer alone while no other host is added. */
export function windowHost(): WindowHost {
  return fromKey(currentKey())
}

export function useWindowHost(): WindowHost {
  return fromKey(useKey())
}

/** Active saved workspace when `hostFilter` selects one with at least one paired member. */
export function useActiveHostWorkspace(): HostWorkspace | null {
  const filter = useViewStore((s) => s.hostFilter)
  const workspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  const hosts = useOtherHosts()
  return useMemo(() => {
    if (hosts.length === 0) return null
    const workspace = findHostWorkspace(workspaces, filter)
    if (!workspace) return null
    const members = resolveWorkspaceMemberHostIds(
      workspace,
      hosts.map((host) => host.id),
    )
    return members.length > 0 ? workspace : null
  }, [filter, workspaces, hosts])
}

/** 窗口全局页面当前覆盖的主机集合（本机 `null` 在前；无其他主机时恒为 `[null]`）。 */
export function windowHostIds(
  hosts: readonly OtherHost[],
  filter: string | null,
  workspaces: readonly HostWorkspace[] = useSettingsStore.getState().settings.hostWorkspaces,
): (string | null)[] {
  if (hosts.length === 0) return [null]
  return shownHosts(hosts, filter, [], workspaces)
}

/** The hosts the window's pages list, this computer (null) first. */
export function windowHosts(): (string | null)[] {
  return windowHostIds(
    otherHosts(useHostsStore.getState()),
    useViewStore.getState().hostFilter,
    useSettingsStore.getState().settings.hostWorkspaces,
  )
}

/** 响应式订阅窗口全局页面当前覆盖的主机集合，按元素浅比较保持引用稳定。 */
export function useWindowHosts(): (string | null)[] {
  const filter = useViewStore((s) => s.hostFilter)
  const workspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  return useHostsStore(useShallow((s) => windowHostIds(otherHosts(s), filter, workspaces)))
}

/** Whether a page lists what is on `hostId`, null being this computer. */
export function useShowsHost(): (hostId: string | null) => boolean {
  const hosts = useWindowHosts()
  return useCallback((hostId) => hosts.includes(hostId), [hosts])
}

/**
 * The host a page that manages one host at a time works on: the chosen host, or this computer
 * while every host is shown.
 */
export function useWindowScope(): HostScope {
  const key = useKey()
  return key === null || key === ALL ? LOCAL_SCOPE : hostScope(key)
}

/**
 * The host scope for a Marketplace view: `hostId` when explicitly pinned (null being this
 * computer), otherwise the window's host scope.
 */
export function marketplaceScope(hostId: string | null | undefined): HostScope {
  if (hostId !== undefined) return hostId === null ? LOCAL_SCOPE : hostScope(hostId)
  const shown = windowHost()
  return shown.kind === 'one' && shown.hostId !== null ? hostScope(shown.hostId) : LOCAL_SCOPE
}

export function useMarketplaceScope(hostId: string | null | undefined): HostScope {
  const windowScope = useWindowScope()
  return hostId !== undefined ? (hostId === null ? LOCAL_SCOPE : hostScope(hostId)) : windowScope
}

/**
 * The agents of the hosts the window shows, this computer (null) first, as menus and pages list
 * them: added ones that are not turned off.
 */
export function shownHostAgents(): HostAgentList[] {
  const state = useAgentsStore.getState()
  const providersByHost = useAgentProvidersStore.getState().byHost
  return windowHosts().map((hostId) => ({
    hostId,
    agents: withOfficialDisabledAgents(
      listedAgents(agentsOn(state, hostId)),
      providersByHost,
      hostId,
    ),
  }))
}

export function useShownHostAgents(): HostAgentList[] {
  const ids = useWindowHosts()
  const lists = useAgentsStore(useShallow((s) => ids.map((id) => agentsOn(s, id))))
  const providersByHost = useAgentProvidersStore((s) => s.byHost)
  return useMemo(
    () =>
      ids.map((hostId, index) => ({
        hostId,
        agents: withOfficialDisabledAgents(listedAgents(lists[index]!), providersByHost, hostId),
      })),
    [ids, lists, providersByHost],
  )
}

/** Whether pages name hosts at all: only once another host is added. */
export function useNamesHosts(): boolean {
  return useHostsStore((s) => otherHosts(s).length > 0)
}

/** A host's display name as the pages write it: custom name when set, else default label or hostname. */
export function useHostName(): (hostId: string | null) => string {
  const { t } = useTranslation('shell')
  const hosts = useOtherHosts()
  const localLabel = useLocalHostLabel(t(isMac ? 'windowHost.thisMac' : 'windowHost.thisComputer'))
  return useCallback(
    (hostId) => {
      if (hostId === null) return localLabel
      return hosts.find((h) => h.id === hostId)?.name ?? t('windowHost.unknown')
    },
    [hosts, localLabel, t],
  )
}

/**
 * The host when it is another host that is not connected, whose pages show what was last read,
 * greyed and read-only; null for this computer or an online host.
 */
export function useHostAway(hostId: string | null): OtherHost | null {
  return useHostsStore((s) => {
    if (hostId === null) return null
    const host = otherHosts(s).find((h) => h.id === hostId)
    return host && isAway(host.connection) ? host : null
  })
}

/**
 * The host the window is narrowed to while it is not connected, whose pages show what was last
 * read, greyed and read-only; null otherwise.
 */
export function useWindowHostAway(): OtherHost | null {
  const key = useKey()
  return useHostAway(key === ALL ? null : key)
}

/** The active session/project's host now (null for this computer, undefined when none). */
export function activeHostId(): string | null | undefined {
  const view = useViewStore.getState()
  const sessions = useSessionsStore.getState().byId
  return resolveActiveHostId({
    main: view.main,
    focusedPaneView: focusedPane(view.layout).view,
    projectPath: view.projectPath,
    sessionHost: (id) => {
      const summary = sessions[id]
      return summary ? hostOfSession(summary) : undefined
    },
  })
}

/** Reactive active session/project host (null for this computer, undefined when none). */
export function useActiveHostId(): string | null | undefined {
  const main = useViewStore((s) => s.main)
  const focusedPaneView = useViewStore((s) => focusedPane(s.layout).view)
  const projectPath = useViewStore((s) => s.projectPath)
  const sessionId =
    main.kind === 'session'
      ? main.sessionId
      : focusedPaneView.kind === 'session'
        ? focusedPaneView.sessionId
        : null
  const sessionProjectPath = useSessionsStore((s) =>
    sessionId ? s.byId[sessionId]?.projectPath : undefined,
  )
  return useMemo(
    () =>
      resolveActiveHostId({
        main,
        focusedPaneView,
        projectPath,
        sessionHost: (id) =>
          id === sessionId && sessionProjectPath !== undefined
            ? hostOfPath(sessionProjectPath)
            : undefined,
      }),
    [main, focusedPaneView, projectPath, sessionId, sessionProjectPath],
  )
}
