import { useInstalledText } from './use-item-text'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import {
  mcpFingerprint,
  type MarketConnection,
  type MarketServer,
  type McpSpec,
} from '@shared/marketplace'
import type { McpServerInsight, McpToolChanges } from '@shared/mcp-insight'
import type { AgentId } from '@shared/thread'
import { agentName, menuAgents } from '@renderer/stores/agents'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'
import { useHostScope, type HostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { useThemesStore } from '@renderer/stores/themes'
import { count } from '@renderer/lib/format'
import {
  deriveMarketplaceUpdateSummary,
  type MarketplaceUpdateSummary,
} from '@shared/marketplace-updates'
import { listingIdOf } from '@shared/market-community'
import { isWeb } from '@renderer/lib/platform'
import { currentLocale } from '@renderer/lib/i18n'
import { useNativePlugins } from './native-plugin-hooks'
import { useHostWorkflows } from '@renderer/stores/workflows'
import { useSettingsStore } from '@renderer/stores/settings'
import { useMarketplaceStore } from '@renderer/stores/marketplace'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { errorMessage } from '@renderer/lib/host'
import {
  catalogEntry,
  fromCatalog,
  fromKept,
  matchesQuery,
  oauthFlow,
  updateFor,
  type Listing,
} from './model'

/** An agent's name on the host the page shows. */
export function useAgentName(): (agentId: AgentId) => string {
  const { hostId } = useHostScope()
  return (agentId) => agentName(agentId, hostId)
}

/** The agents a server or skill can be given: those the agent menu lists. */
export function useChoosableAgents() {
  const { useAgentsStore } = useHostScope()
  return useAgentsStore(useShallow((s) => menuAgents(s.order, s.byId)))
}

/** Whether Kettu keeps the server with this id. */
export function useKept(id: string): boolean {
  const { useSettingsStore } = useHostScope()
  return useSettingsStore((s) => s.settings.marketplace.mcp.some((server) => server.id === id))
}

/**
 * 按 ID 或 mcpFingerprint 同源匹配已安装的 MCP 服务器（#4024）：
 * 无论用户从目录安装、手动添加还是外部配置导入，只要目标端点指纹一致即识别为已安装。
 */
export function useMatchedServer(
  id: string | null | undefined,
  spec: McpSpec | null | undefined,
): MarketServer | null {
  const { useSettingsStore } = useHostScope()
  const fp = spec ? mcpFingerprint(spec) : null
  return useSettingsStore((s) => {
    const list = s.settings.marketplace.mcp
    if (id) {
      const byId = list.find((server) => server.id === id)
      if (byId) return byId
    }
    if (!fp) return null
    return list.find((server) => mcpFingerprint(server.spec) === fp) ?? null
  })
}

/**
 * 聚合当前主机 Installed 空间的全部待办与更新计数，用于顶栏 Installed 角标、侧边栏双层信号与顶部提醒条。
 */
export interface AttentionSummary extends MarketplaceUpdateSummary {
  total: number
  /** Count of actionable problems / reviews shown on the orange Installed segment badge. */
  needsAttention: number
  /** Count of routine updates available across all 6 extension kinds (shown in quiet blue). */
  updatesCount: number
  mcpDiscovered: number
  skillsExternal: number
  /** Alias for held permission-expansion plugin updates, kept for callers. */
  pluginsUpdates: number
}

function useAttentionSummaryForScope(scope: HostScope): AttentionSummary {
  const servers = scope.useSettingsStore((s) => s.settings.marketplace.mcp)
  const keptSkills = scope.useSettingsStore((s) => s.settings.marketplace.skills)
  const mcpChecks = scope.useMarketplaceStore((s) => s.mcpChecks)
  const connections = scope.useMarketplaceStore((s) => s.connections)
  const toolChanges = scope.useMarketplaceStore((s) => s.mcpToolChanges)
  const discovery = scope.useMarketplaceStore((s) => s.discovery)
  const terminal = scope.useMarketplaceStore((s) => s.terminal)
  const skills = scope.useMarketplaceStore((s) => s.skills)
  const skillUpdates = scope.useMarketplaceStore((s) => s.skillUpdates)
  const plugins = scope.useMarketplaceStore((s) => s.plugins)
  const communityInstalled = scope.useMarketplaceStore((s) => s.communityInstalled)
  const { entries: workflows } = useHostWorkflows(scope.hostId)
  const { plugins: nativePlugins } = useNativePlugins()
  const themesState = useThemesStore((s) => s.state)
  const catalogOff = useMarketplaceCatalogOffHere()
  const locale = currentLocale()

  const includeLocalNative = scope.hostId === null && !isWeb
  const includeLocalThemes = scope.hostId === null && !catalogOff

  return useMemo(() => {
    const installedThemes = includeLocalThemes
      ? themesState.installed.map((item) => ({
          id: item.id,
          name: item.theme.name,
          marketplace: item.marketplace ?? null,
        }))
      : []

    const core = deriveMarketplaceUpdateSummary({
      locale,
      servers,
      keptSkills,
      mcpChecks,
      connections,
      toolChanges,
      terminal,
      skillUpdates,
      plugins,
      nativePlugins,
      includeLocalNative,
      workflows,
      standings: communityInstalled?.standings ?? null,
      installedThemes,
      themeFailed: Boolean(scope.hostId === null && themesState.failed),
      includeLocalThemes,
    })

    const mcpDiscovered = (discovery?.servers ?? []).filter(
      (row) =>
        row.existing.length === 0 ||
        (row.differentKeys.length > 0 && row.sources.some((source) => !source.imported)),
    ).length
    const keptSkillNames = new Set(keptSkills.map((s) => s.name))
    const externalPaths = new Set(
      (skills?.own ?? []).filter((item) => !keptSkillNames.has(item.name)).map((item) => item.path),
    )
    const skillsExternal = externalPaths.size

    return {
      ...core,
      total: core.attentionCount + core.updateCount + mcpDiscovered,
      needsAttention: core.attentionCount,
      updatesCount: core.updateCount,
      mcpDiscovered,
      skillsExternal,
      pluginsUpdates: core.pluginsHeld,
    }
  }, [
    locale,
    servers,
    keptSkills,
    mcpChecks,
    connections,
    toolChanges,
    discovery,
    terminal,
    skills,
    skillUpdates,
    plugins,
    nativePlugins,
    includeLocalNative,
    workflows,
    communityInstalled,
    themesState.installed,
    themesState.failed,
    includeLocalThemes,
    scope.hostId,
  ])
}

export function useAttentionSummary(): AttentionSummary {
  return useAttentionSummaryForScope(useHostScope())
}

/**
 * Local-host Marketplace update & attention summary for shell-level consumers (Sidebar,
 * Settings › Updates) that always observe this computer's Marketplace state regardless of host scope.
 */
export function useLocalMarketplaceSummary(): MarketplaceUpdateSummary {
  const servers = useSettingsStore((s) => s.settings.marketplace.mcp)
  const keptSkills = useSettingsStore((s) => s.settings.marketplace.skills)
  const mcpChecks = useMarketplaceStore((s) => s.mcpChecks)
  const connections = useMarketplaceStore((s) => s.connections)
  const toolChanges = useMarketplaceStore((s) => s.mcpToolChanges)
  const terminal = useMarketplaceStore((s) => s.terminal)
  const skillUpdates = useMarketplaceStore((s) => s.skillUpdates)
  const plugins = useMarketplaceStore((s) => s.plugins)
  const communityInstalled = useMarketplaceStore((s) => s.communityInstalled)
  const { entries: workflows } = useHostWorkflows(null)
  const { plugins: nativePlugins } = useNativePlugins()
  const themesState = useThemesStore((s) => s.state)
  const cloudEnabled = useSettingsStore((s) => s.settings.cloud.enabled)
  const locale = currentLocale()

  const includeLocalNative = !isWeb
  const includeLocalThemes = cloudEnabled

  return useMemo(() => {
    const installedThemes = includeLocalThemes
      ? themesState.installed.map((item) => ({
          id: item.id,
          name: item.theme.name,
          marketplace: item.marketplace ?? null,
        }))
      : []

    return deriveMarketplaceUpdateSummary({
      locale,
      servers,
      keptSkills,
      mcpChecks,
      connections,
      toolChanges,
      terminal,
      skillUpdates,
      plugins,
      nativePlugins,
      includeLocalNative,
      workflows,
      standings: communityInstalled?.standings ?? null,
      installedThemes,
      themeFailed: Boolean(themesState.failed),
      includeLocalThemes,
    })
  }, [
    locale,
    servers,
    keptSkills,
    mcpChecks,
    connections,
    toolChanges,
    terminal,
    skillUpdates,
    plugins,
    nativePlugins,
    includeLocalNative,
    workflows,
    communityInstalled,
    themesState.installed,
    themesState.failed,
    includeLocalThemes,
  ])
}

/** Whether Kettu keeps the skill with this id. */
export function useKeptSkill(id: string): boolean {
  const { useSettingsStore } = useHostScope()
  return useSettingsStore((s) => s.settings.marketplace.skills.some((skill) => skill.id === id))
}

export function useInstalling(id: string): boolean {
  return useBusy(busyKey('mcp', id))
}

export function useBusy(key: string): boolean {
  const { useMarketplaceStore } = useHostScope()
  return useMarketplaceStore((s) => s.busy.includes(key))
}

/** How far the files of a skill being installed are read; null until the host says. */
export function useSkillProgress(id: string): { done: number; total: number } | null {
  const { useMarketplaceStore } = useHostScope()
  return useMarketplaceStore((s) => s.skillProgress[busyKey('skill', id)] ?? null)
}

/** "12.3K installs" as the marketplace counts them. */
export function useInstallsLabel(): (installs: number | null) => string | null {
  const { t } = useTranslation('marketplace')
  return (installs) =>
    installs === null ? null : t('plugin.installs', { count: installs, value: count(installs) })
}

/** Where a kept OAuth server stands with its sign-in; null until the host said. */
export function useConnection(serverId: string): MarketConnection | null {
  const { useMarketplaceStore } = useHostScope()
  return useMarketplaceStore((s) => s.connections?.[serverId] ?? null)
}

/** A Connect of the server under way or failed. */
export function useConnectFlow(serverId: string) {
  const { useMarketplaceStore } = useHostScope()
  return useMarketplaceStore((s) => s.connecting[serverId] ?? null)
}

/** A connection in words, for a row's line. */
export function useConnectionText(): (connection: MarketConnection | null) => string | null {
  const { t } = useTranslation('marketplace')
  return (connection) => {
    if (!connection) return null
    if (connection.state === 'connected') {
      return connection.account
        ? t('connection.connectedAs', { account: connection.account })
        : t('connection.connected')
    }
    if (connection.state === 'needs-reconnect') return t('connection.needsReconnect')
    if (connection.state === 'error') return t('connection.error', { message: connection.message })
    return t('connection.disconnected')
  }
}

/**
 * For an item installed from the Kettu Marketplace, by its kept id: the newer version its listing
 * has, or that it was taken down; null for any other item, or one that is current.
 */
export function useCommunityLine(id: string, installed: string | null): string | null {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const listing = listingIdOf(id)
  const standing = useMarketplaceStore((s) =>
    listing ? s.communityInstalled?.standings[listing] : undefined,
  )
  if (!standing) return null
  if (standing.state === 'taken-down') return t('community.takenDownLine')
  const update = updateFor(standing, installed)
  return update ? t('community.updateLine', { version: update }) : null
}

/** The agents that may get Kettu's tools, those turned off, and the switch that changes one. */
export function useKettuSwitches() {
  const { useAgentsStore, useSettingsStore } = useHostScope()
  const agents = useAgentsStore(useShallow((s) => menuAgents(s.order, s.byId)))
  const off = useSettingsStore((s) => s.settings.mcp.kettu.off)
  const [error, setError] = useState<string | null>(null)
  const set = (agentId: AgentId, enabled: boolean) => {
    const next = enabled ? off.filter((id) => id !== agentId) : [...off, agentId]
    setError(null)
    useSettingsStore
      .getState()
      .update({ mcp: { kettu: { off: next } } })
      .catch((e: unknown) => setError(errorMessage(e)))
  }
  return { agents, off, error, set }
}

export function useKeptServers(query: string): { server: MarketServer; listing: Listing }[] {
  const scope = useHostScope()
  const { useSettingsStore, useMarketplaceStore } = scope
  const kept = useSettingsStore((s) => s.settings.marketplace.mcp)
  // The catalog gives a kept server its mark, badge and line once it has answered.
  useMarketplaceStore((s) => s.catalog)
  const texts = useInstalledText()
  const needle = query.trim().toLocaleLowerCase()
  const named = useMemo(
    () =>
      kept.map((server) => {
        const title = texts.server(server).name
        return title === server.title ? server : { ...server, title }
      }),
    [kept, texts],
  )
  return named
    .map((server) => ({ server, listing: listingOf(scope, server) }))
    .filter(({ listing, server }) => matchesQuery(listing, query) || server.name.includes(needle))
}

function listingOf(scope: HostScope, server: MarketServer): Listing {
  const entry = server.source === 'registry' ? catalogEntry(scope, server.id) : null
  return entry ? { ...fromCatalog(entry), title: server.title } : fromKept(server)
}

export function useMcpState(server: MarketServer) {
  const { useMarketplaceStore } = useHostScope()
  const check = useMarketplaceStore((s) => s.mcpChecks[server.id])
  const connection = useConnection(server.id)
  if (check?.state === 'checking') return check
  if (check?.state === 'needs-sign-in' && connection?.state === 'connected') return undefined
  if (oauthFlow(server.spec) && connection && connection.state !== 'connected') {
    return check?.state === 'error' ? check : ({ state: 'needs-sign-in' } as const)
  }
  return check
}

export function useTransportName(spec: McpSpec): string {
  const { t } = useTranslation('marketplace')
  return spec.type === 'stdio' ? t('mcp.command') : t(`listing.transport.${spec.transport}`)
}

const INSIGHT_MS = 5_000

/** Runs `read` on an interval only while the page is visible, refreshing immediately on return. */
export function startVisiblePoll(read: () => void, intervalMs: number): () => void {
  let timer: ReturnType<typeof setInterval> | null = null
  const start = () => {
    if (timer !== null) return
    timer = setInterval(read, intervalMs)
  }
  const stop = () => {
    if (timer === null) return
    clearInterval(timer)
    timer = null
  }
  if (!isPageHidden()) {
    read()
    start()
  }
  const unsubscribe = subscribePageVisibility((hidden) => {
    if (hidden) {
      stop()
    } else {
      read()
      start()
    }
  })
  return () => {
    unsubscribe()
    stop()
  }
}

/** The server's insight from its host, read again while the page shows it and when it changes. */
export function useMcpInsight(server: MarketServer): McpServerInsight | null {
  const { request, useMarketplaceStore } = useHostScope()
  const [insight, setInsight] = useState<McpServerInsight | null>(null)
  const lastJsonRef = useRef<string | undefined>(undefined)
  const toolChanges = useMarketplaceStore((s) => s.mcpToolChanges[server.id])
  const changed = JSON.stringify([
    server.toolsOff,
    server.agents,
    server.spec,
    server.run,
    toolChanges ?? null,
  ])
  useEffect(() => {
    let live = true
    const read = () => {
      void request('market.mcpInsight', { serverId: server.id })
        .then((found) => {
          if (!live) return
          const next = found[0] ?? null
          const serialized = JSON.stringify(next)
          if (serialized === lastJsonRef.current) return
          lastJsonRef.current = serialized
          setInsight(next)
        })
        .catch(() => undefined)
    }
    const stopPoll = startVisiblePoll(read, INSIGHT_MS)
    return () => {
      live = false
      stopPoll()
    }
  }, [request, server.id, changed])
  return insight
}

/** How a server's tools differ from those the user accepted, or null when they do not. */
export function useMcpToolChanges(serverId: string): McpToolChanges | null {
  const { useMarketplaceStore } = useHostScope()
  return useMarketplaceStore((s) => s.mcpToolChanges[serverId] ?? null)
}
