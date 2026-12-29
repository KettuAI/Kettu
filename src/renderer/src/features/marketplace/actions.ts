// What the Marketplace changes: the servers and skills Kettu keeps, in the host settings'
// `marketplace`, each change an edit the host applies to its own list; and the servers' keys, which
// go to main apart from the settings. Each works on the host of the scope it is given.

import { create } from 'zustand'
import {
  applyBuiltinPreset,
  toggleBuiltinGroup,
  toggleBuiltinTool,
  type BuiltinMcpFilterPatch,
  type BuiltinMcpPresetId,
  type KettuBuiltinGroup,
} from '@shared/kettu-builtin'
import {
  MCP_RUN_DEFAULTS,
  displayTitle,
  ADD_CANCELLED,
  skillTitle,
  githubSkillUpdateUrl,
  servedAs,
  serverName,
  type CatalogServer,
  type ExternalSkillConflictStrategy,
  type ExternalSkillImportResult,
  type MarketConnection,
  type MarketServer,
  type MarketSkill,
  type McpRun,
  type McpSpec,
  type SkillSource,
} from '@shared/marketplace'
import type { McpProjects } from '@shared/mcp-insight'
import { withProjects } from '@shared/project-scope'
import { toggleSkillForProject } from '@shared/project-skill-view'
import type { AgentId } from '@shared/thread'
import { listingIdOf } from '@shared/market-community'
import type { MarketInspectItem } from '@shared/market-inspect'
import type { BatchUpdateOutcome } from '@shared/marketplace-updates'
import { applyMarketServerChange, type MarketServerChangeResult } from '@shared/mcp-server-edit'
import type { PluginReportCategory, PluginReportInput } from '@shared/plugin-recalls'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { applyListEdit, type ListEdit } from '@shared/settings'
import { botToolOf, type BotToolItem } from '@shared/bot-tools'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import {
  busyKey,
  setBusy,
  setConnectFlow,
  waitForLogin,
  type ConnectFlow,
} from '@renderer/stores/marketplace'
import type { HostScope } from '@renderer/stores/host-scope'
import { openMarketplace, useViewStore } from '@renderer/stores/view'
import { oauthFlow } from './model'
import { giveToBot, readyForBot, takeFromBots } from './for-bot'
import { agentItemReady, readyToast, readyWho, tryAction } from './ready'

// Bound to the namespace only: each call reads the language shown at the time.
const t = i18n.getFixedT(null, 'marketplace')

/** Which agents a server goes to. */
export type AgentChoice = MarketServer['agents']

export type ItemUpdateOutcome = Extract<BatchUpdateOutcome, 'updated' | 'failed' | 'skipped'>

export interface UpdateActionOptions {
  /** Suppresses the per-item success toast when a batch summary toast reports the outcome. */
  silentSuccess?: boolean
}

/** Where a catalog server comes from: the Kettu Marketplace by its id, else the registry. */
function sourceOf(server: CatalogServer): MarketServer['source'] {
  return listingIdOf(server.id) ? 'kettu' : 'registry'
}

/** The name agents call a server by, from its registry name, or its title for a listing's. */
function nameOf(server: CatalogServer, kept: MarketServer[]): string {
  return serverName(listingIdOf(server.id) ? server.title : server.id, kept, server.title)
}

export function keptServers(scope: HostScope): MarketServer[] {
  return scope.useSettingsStore.getState().settings.marketplace.mcp
}

// What a host that takes only whole lists answers to an edit.
const NO_EDITS = /Unknown setting "marketplace\.(mcpEdit|skillsEdit)"/

/**
 * Changes the servers Kettu keeps as an edit of the host's own list, so installs and removals
 * made together, here or from another device, never drop each other. A host too old to take an
 * edit gets the list written whole.
 */
export async function editServers(scope: HostScope, edit: ListEdit<MarketServer>): Promise<void> {
  const { update } = scope.useSettingsStore.getState()
  try {
    await update({ marketplace: { mcpEdit: edit } })
  } catch (e) {
    if (!NO_EDITS.test(errorMessage(e))) throw e
    await update({ marketplace: { mcp: applyListEdit(keptServers(scope), edit) } })
  }
}

export function keptSkills(scope: HostScope): MarketSkill[] {
  return scope.useSettingsStore.getState().settings.marketplace.skills
}

/** The same for the skills Kettu keeps. */
async function editSkills(scope: HostScope, edit: ListEdit<MarketSkill>): Promise<void> {
  const { update } = scope.useSettingsStore.getState()
  try {
    await update({ marketplace: { skillsEdit: edit } })
  } catch (e) {
    if (!NO_EDITS.test(errorMessage(e))) throw e
    await update({ marketplace: { skills: applyListEdit(keptSkills(scope), edit) } })
  }
}

function warn(text: string): void {
  toast(text, undefined, { tone: 'warning' })
}

/** A failed install, whose form is gone: the toast offers it again. */
function warnRetry(text: string, retry: () => void): void {
  toast(text, { label: i18n.t('common:actions.retry'), onClick: retry }, { tone: 'warning' })
}

/** Stores the values a user filled in; true when there were none or they were stored. */
async function storeValues(
  scope: HostScope,
  serverId: string,
  name: string,
  values: Record<string, string>,
): Promise<boolean> {
  const filled = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== ''))
  if (Object.keys(filled).length === 0) return true
  try {
    await scope.useMarketplaceStore.getState().setKeys({ serverId, values: filled })
    return true
  } catch (e) {
    toast(t('toast.keysNotSaved', { name, error: errorMessage(e) }), undefined, {
      tone: 'warning',
    })
    return false
  }
}

/**
 * Installs a catalog server for `agents` with the values its inputs were given: Kettu keeps it,
 * then its values go to the key store. True once it is kept, even if its keys were not stored.
 */
export async function installServer(
  scope: HostScope,
  server: CatalogServer,
  agents: AgentChoice,
  values: Record<string, string>,
  options?: {
    silentToast?: boolean
    silentError?: boolean
    /** Says why the install failed, whether or not a toast does. */
    onError?: (message: string) => void
  },
): Promise<boolean> {
  const busy = busyKey('mcp', server.id)
  const market = scope.useMarketplaceStore
  if (market.getState().busy.includes(busy)) return false
  setBusy(market, busy, true)
  try {
    const kept = keptServers(scope).filter((s) => s.id !== server.id)
    const had = keptServers(scope).find((s) => s.id === server.id)
    const entry: MarketServer = {
      id: server.id,
      name: nameOf(server, kept),
      title: server.title,
      source: sourceOf(server),
      version: server.version,
      spec: server.spec,
      agents: scope.forBot ? [] : agents,
      on: true,
    }
    const own = botToolOf('mcp', had ?? entry)
    try {
      // One the computer has stays as it is for everyone else.
      if (!scope.forBot || !had) await editServers(scope, { put: [entry] })
      await giveToBot(scope, [own])
    } catch (e) {
      options?.onError?.(errorMessage(e))
      if (!options?.silentError) {
        warnRetry(
          t('toast.installFailed', { name: server.title, error: errorMessage(e) }),
          () => void installServer(scope, server, agents, values, options),
        )
      }
      return false
    }
    const stored = await storeValues(scope, server.id, server.title, values)
    if (scope.forBot) {
      if (stored) {
        readyForBot(scope, own, async () => {
          if (!had) await uninstallServer(scope, server.id, { quiet: true })
        })
      }
    } else if (stored && !options?.silentToast) {
      agentItemReady(
        scope,
        server.title,
        agents,
        () => void uninstallServer(scope, server.id, { quiet: true }).catch(() => {}),
        // Nothing of a remote one was installed here.
        server.spec.type === 'http',
      )
    }
    void scope.request('market.checkMcp', { serverId: server.id }).catch(() => {})
    return true
  } finally {
    setBusy(scope.useMarketplaceStore, busy, false)
  }
}

/**
 * Changes one server Kettu keeps; a failure shows as a warning toast and returns `{ ok: false }`
 * so callers never treat a failed or missing write as saved.
 */
export function changeServer(
  scope: HostScope,
  id: string,
  change: (server: MarketServer) => MarketServer,
): Promise<MarketServerChangeResult> {
  return applyMarketServerChange({
    servers: keptServers(scope),
    id,
    change,
    write: (next) => editServers(scope, { put: [next] }),
    formatError: errorMessage,
    onFailure: (server, error) => {
      toast(t('toast.changeFailed', { name: server.title, error }), undefined, {
        tone: 'warning',
      })
    },
  })
}

export async function setServerOn(scope: HostScope, id: string, on: boolean): Promise<boolean> {
  return (await changeServer(scope, id, (server) => ({ ...server, on }))).ok
}

/** How Kettu runs the server; a setting back at its default is dropped. */
export async function setServerRun(scope: HostScope, id: string, run: McpRun): Promise<boolean> {
  const kept = Object.fromEntries(
    Object.entries(run).filter(
      ([key, value]) => value !== MCP_RUN_DEFAULTS[key as keyof typeof MCP_RUN_DEFAULTS],
    ),
  )
  return (
    await changeServer(scope, id, (server) => {
      const next: MarketServer = { ...server, run: kept }
      if (Object.keys(kept).length === 0) delete next.run
      return next
    })
  ).ok
}

export async function setServerAgents(
  scope: HostScope,
  id: string,
  agents: AgentChoice,
): Promise<boolean> {
  return (await changeServer(scope, id, (server) => ({ ...server, agents }))).ok
}

/**
 * Removes a server Kettu keeps. Main holds its keys and sign-in for a while, so Undo brings it back
 * as it was. Throws when it could not.
 */
export async function uninstallServer(
  scope: HostScope,
  id: string,
  options?: { quiet?: boolean },
): Promise<void> {
  const server = keptServers(scope).find((s) => s.id === id)
  if (!server) return
  await editServers(scope, { remove: [id] })
  const giveBack = await takeFromBots(scope, 'mcp', server)
  if (options?.quiet) return
  toast(
    // Nothing of a remote one was ever installed.
    t(server.spec.type === 'http' ? 'market.get.removed' : 'market.get.gone', {
      name: server.title,
    }),
    {
      label: t('get.ready.undo'),
      onClick: () =>
        void editServers(scope, { put: [server] })
          .then(giveBack)
          .then(() =>
            toast(t('market.get.back', { name: server.title }), undefined, {
              tone: 'success',
            }),
          )
          .catch((e: unknown) =>
            warn(t('get.uninstall.restoreFailed', { name: server.title, error: errorMessage(e) })),
          ),
    },
    { tone: 'success', description: t('get.uninstall.doneNoteHeld') },
  )
}

/** The agents a server goes to, for a check against one agent. */
export function goesTo(agents: AgentChoice, agentId: AgentId): boolean {
  return agents === 'all' || agents.includes(agentId)
}

/** Whether an install failed because the user stopped it, which needs no word of its own. */
function cancelled(error: unknown): boolean {
  const { data } = error as { data?: { reason?: unknown } }
  return data?.reason === ADD_CANCELLED
}

/** Stops the download of a catalog skill being installed or updated. */
export function cancelSkillInstall(scope: HostScope, id: string): void {
  scope.request('market.cancelAddSkill', { id }).catch((e: unknown) => warn(errorMessage(e)))
}

/**
 * Adds a skill for `agents`: the host copies its files, then Kettu keeps it. `busyId` marks the
 * row or listing that asked. True once it is kept.
 */
export async function installSkill(
  scope: HostScope,
  source: SkillSource,
  agents: AgentChoice,
  busyId: string,
  options?: {
    silentToast?: boolean
    silentError?: boolean
    /** Says why the install failed, whether or not a toast does. */
    onError?: (message: string) => void
  },
): Promise<boolean> {
  const busy = busyKey('skill', busyId)
  const market = scope.useMarketplaceStore
  if (market.getState().busy.includes(busy)) return false
  setBusy(market, busy, true)
  try {
    const skill = await scope.request('market.addSkill', { source })
    const had = scope.forBot ? keptSkills(scope).find((s) => s.id === skill.id) : undefined
    const entry: MarketSkill = had
      ? servedAs(skill, had)
      : { ...skill, agents: scope.forBot ? [] : agents, on: true }
    await editSkills(scope, { put: [entry] })
    if (scope.forBot) {
      const own = botToolOf('skill', entry)
      await giveToBot(scope, [own])
      readyForBot(scope, own, async () => {
        if (!had) await removeSkill(scope, entry.id, { quiet: true })
      })
    } else if (!options?.silentToast) {
      agentItemReady(
        scope,
        skillTitle(entry),
        agents,
        () => void removeSkill(scope, entry.id, { quiet: true }).catch(() => {}),
      )
    }
    return true
  } catch (e) {
    options?.onError?.(errorMessage(e))
    if (!options?.silentError && !cancelled(e)) {
      warnRetry(
        t('toast.skillFailed', { error: errorMessage(e) }),
        () => void installSkill(scope, source, agents, busyId, options),
      )
    }
    return false
  } finally {
    setBusy(scope.useMarketplaceStore, busy, false)
  }
}

/** Changes one skill Kettu keeps; a failure shows as a toast and returns false. */
async function changeSkill(
  scope: HostScope,
  id: string,
  change: (skill: MarketSkill) => MarketSkill,
): Promise<boolean> {
  const skill = keptSkills(scope).find((s) => s.id === id)
  if (!skill) return false
  try {
    await editSkills(scope, { put: [change(skill)] })
    return true
  } catch (e) {
    warn(t('toast.changeFailed', { name: skill.displayName ?? skill.name, error: errorMessage(e) }))
    return false
  }
}

export async function setSkillOn(scope: HostScope, id: string, on: boolean): Promise<boolean> {
  const ok = await changeSkill(scope, id, (skill) => ({ ...skill, on }))
  if (ok) void scope.useMarketplaceStore.getState().loadSkillUsage()
  return ok
}

/** Turns a batch of installed skills on or off in a single settings update. */
export async function setSkillsOnBatch(
  scope: HostScope,
  ids: readonly string[],
  on: boolean,
): Promise<boolean> {
  if (ids.length === 0) return true
  const idSet = new Set(ids)
  const changed = keptSkills(scope)
    .filter((skill) => idSet.has(skill.id) && skill.on !== on)
    .map((skill) => ({ ...skill, on }))
  if (changed.length === 0) return true
  try {
    await editSkills(scope, { put: changed })
    void scope.useMarketplaceStore.getState().loadSkillUsage()
    toast(
      on
        ? t('installedView.skillsTab.turnedAllOn', { count: changed.length })
        : t('installedView.skillsTab.turnedAllOff', { count: changed.length }),
      undefined,
      { tone: 'success' },
    )
    return true
  } catch (e) {
    warn(
      t('toast.changeFailed', {
        name: t('installedView.tabs.skills'),
        error: errorMessage(e),
      }),
    )
    return false
  }
}

/** Rolls back a recently updated skill to its previous version on disk. */
export async function rollBackSkill(
  scope: HostScope,
  id: string,
  title?: string,
): Promise<boolean> {
  const busy = busyKey('skill', id)
  const market = scope.useMarketplaceStore
  if (market.getState().busy.includes(busy)) return false
  setBusy(market, busy, true)
  try {
    const restored = await scope.request('market.rollBackSkill', { id })
    void market.getState().loadSkillUsage()
    void market.getState().checkSkillUpdates([id])
    const restoredVer = restored.version?.slice(0, 7) ?? ''
    toast(
      restoredVer
        ? t('updatesPage.rolledBack', {
            name: title ?? displayTitle(restored.name),
            version: restoredVer,
          })
        : t('updatesPage.rolledBackSimple', {
            name: title ?? displayTitle(restored.name),
          }),
      undefined,
      { tone: 'success' },
    )
    return true
  } catch (e) {
    warn(
      t('toast.changeFailed', {
        name: title ?? id,
        error: errorMessage(e),
      }),
    )
    return false
  } finally {
    setBusy(market, busy, false)
  }
}

export function setSkillAgents(
  scope: HostScope,
  id: string,
  agents: AgentChoice,
): Promise<boolean> {
  return changeSkill(scope, id, (skill) => ({ ...skill, agents }))
}

/** The projects a skill goes to, null for all of them. */
export function setSkillProjects(
  scope: HostScope,
  id: string,
  projects: McpProjects | null,
): Promise<boolean> {
  return changeSkill(scope, id, (skill) => withProjects(skill, projects))
}

/** Turns a skill on or off for one project, by its path on the skill's computer. */
export function setSkillInProject(
  scope: HostScope,
  id: string,
  projectPath: string,
  enabled: boolean,
): Promise<boolean> {
  return changeSkill(scope, id, (skill) => toggleSkillForProject(skill, projectPath, enabled))
}

/** The same for several skills in one save, as "Turn all off" does. */
export async function setSkillsInProject(
  scope: HostScope,
  ids: readonly string[],
  projectPath: string,
  enabled: boolean,
): Promise<boolean> {
  const chosen = new Set(ids)
  const changed = keptSkills(scope)
    .filter((skill) => chosen.has(skill.id))
    .map((skill) => toggleSkillForProject(skill, projectPath, enabled))
  if (changed.length === 0) return true
  try {
    await editSkills(scope, { put: changed })
    return true
  } catch (e) {
    warn(
      t('toast.changeFailed', {
        name: t('installedView.tabs.skills'),
        error: errorMessage(e),
      }),
    )
    return false
  }
}

/** Removes the unpacked copies of .zip archives whose skills are not being installed. */
export function releaseLocalItems(scope: HostScope, items: readonly MarketInspectItem[]): void {
  // One request removes the whole copy; one that fails leaves it to the host's own time limit.
  const copied = items.find((item) => item.unpackedFrom !== undefined && item.localPath)
  if (!copied?.localPath) return
  void scope.request('market.releaseLocal', { path: copied.localPath }).catch(() => {})
}

/** Where a kept skill can be installed from again, or null for one only a plugin brings. */
function sourceOfKeptSkill(skill: MarketSkill): SkillSource | null {
  switch (skill.source) {
    case 'catalog':
      return { kind: 'catalog', id: skill.id }
    case 'github':
      return { kind: 'github', url: githubSkillUpdateUrl(skill) }
    case 'local':
      return { kind: 'local', path: skill.origin }
    case 'kettu': {
      const listing = listingIdOf(skill.id)
      return listing ? { kind: 'kettu', id: listing } : null
    }
    case 'plugin':
      return null
  }
}

/**
 * Removes a skill Kettu keeps. The host keeps its files for a while, so Undo takes it back as it
 * was; past that, Undo installs it again from where it came from.
 */
export async function removeSkill(
  scope: HostScope,
  id: string,
  options?: { quiet?: boolean },
): Promise<void> {
  const skill = keptSkills(scope).find((s) => s.id === id)
  if (!skill) return
  await editSkills(scope, { remove: [id] })
  const giveBack = await takeFromBots(scope, 'skill', skill)
  scope.useMarketplaceStore.getState().clearSkillUpdate(id)
  if (options?.quiet) return
  const name = skillTitle(skill)
  toast(
    t('market.get.gone', { name }),
    { label: t('get.ready.undo'), onClick: () => void restoreSkill(scope, skill, giveBack) },
    { tone: 'success', description: t('get.uninstall.doneNoteHeld') },
  )
}

async function restoreSkill(
  scope: HostScope,
  skill: MarketSkill,
  giveBack: () => Promise<void>,
): Promise<void> {
  const name = skillTitle(skill)
  try {
    await bringBackSkill(scope, skill)
    await giveBack()
    toast(t('market.get.back', { name }), undefined, { tone: 'success' })
  } catch (e) {
    warn(t('get.uninstall.restoreFailed', { name, error: errorMessage(e) }))
  }
}

/** Puts an uninstalled skill back, from the copy the host held or from where it came. */
export async function bringBackSkill(scope: HostScope, skill: MarketSkill): Promise<void> {
  try {
    await scope.request('market.restoreSkill', { id: skill.id })
  } catch (e) {
    // The kept copy is gone, as after a restart: one from a source that is still there comes
    // back from it instead.
    const source = sourceOfKeptSkill(skill)
    if (!source || source.kind === 'local') throw e
    const added = await scope.request('market.addSkill', { source })
    await editSkills(scope, { put: [servedAs(added, skill)] })
  }
}

/** 切换内置 kettu-* 技能的启用状态（#3002），直接影响向 Agent 注入的内置技能集合。 */
export async function setBuiltinSkillOn(
  scope: HostScope,
  name: string,
  enabled: boolean,
): Promise<void> {
  const current = scope.useSettingsStore.getState().settings.marketplace.disabledBuiltinSkills ?? []
  const next = enabled ? current.filter((item) => item !== name) : [...new Set([...current, name])]
  try {
    await scope.useSettingsStore.getState().update({
      marketplace: { disabledBuiltinSkills: next },
    })
    void scope.useMarketplaceStore.getState().loadSkills(false, true)
    void scope.useMarketplaceStore.getState().loadBuiltinSkills()
  } catch (e) {
    warn(t('toast.changeFailed', { name, error: errorMessage(e) }))
  }
}

/** 写入主机全局的 Kettu 内置 MCP 裁剪策略，并同步刷新 MCP 状态与内置技能视图。 */
async function saveBuiltinMcpFilter(
  scope: HostScope,
  patch: BuiltinMcpFilterPatch,
  label: string,
): Promise<void> {
  try {
    await scope.useSettingsStore.getState().update({
      mcp: {
        kettu: {
          disabledGroups: patch.disabledGroups,
          disabledTools: patch.disabledTools,
        },
      },
    })
    void scope.useMcpStore.getState().load()
    void scope.useMarketplaceStore.getState().loadSkills(false, true)
    void scope.useMarketplaceStore.getState().loadBuiltinSkills()
  } catch (e) {
    warn(t('toast.changeFailed', { name: label, error: errorMessage(e) }))
  }
}

/** 切换 Kettu 内置 MCP 某个能力组的整组开关（自动联动关联内置技能与提示词）。 */
export async function setBuiltinMcpGroupOn(
  scope: HostScope,
  group: KettuBuiltinGroup,
  groupToolNames: readonly string[],
  enabled: boolean,
): Promise<void> {
  const current = scope.useSettingsStore.getState().settings.mcp.kettu
  const next = toggleBuiltinGroup(current, group, groupToolNames, enabled)
  await saveBuiltinMcpFilter(scope, next, t(`builtin.groups.${group}`))
}

/** 切换 Kettu 内置 MCP 能力组内的单个工具开关（全关自动收敛为整组关闭，关组下开单工具自动转为部分开启）。 */
export async function setBuiltinMcpToolOn(
  scope: HostScope,
  group: KettuBuiltinGroup,
  groupToolNames: readonly string[],
  toolName: string,
  enabled: boolean,
): Promise<void> {
  const current = scope.useSettingsStore.getState().settings.mcp.kettu
  const next = toggleBuiltinTool(current, group, groupToolNames, toolName, enabled)
  await saveBuiltinMcpFilter(scope, next, toolName)
}

/** 一键应用 Kettu 内置 MCP 快捷预设（全部开启 / 精简编码 / 极简上下文）。 */
export async function applyBuiltinMcpPreset(
  scope: HostScope,
  preset: BuiltinMcpPresetId,
  availableGroups?: ReadonlySet<KettuBuiltinGroup>,
): Promise<void> {
  const next = applyBuiltinPreset(preset, availableGroups)
  await saveBuiltinMcpFilter(scope, next, t(`builtin.presets.${preset}`))
}

/** The group a link into Installed › Built into Kettu names, until that tab has shown it. */
export const useBuiltinFocus = create<{ request: { group: KettuBuiltinGroup } | null }>()(() => ({
  request: null,
}))

/** Opens Installed › Built into Kettu with one group expanded and highlighted. */
export function openBuiltinMcpGroup(group: KettuBuiltinGroup, hostId?: string | null): void {
  // A page pinned to a host keeps it, as opening another item's page does.
  const { main } = useViewStore.getState()
  const host = hostId === undefined && main.kind === 'marketplace' ? main.hostId : hostId
  useBuiltinFocus.setState({ request: { group } })
  openMarketplace({
    tab: 'installed',
    subtab: 'builtin',
    ...(host !== undefined ? { hostId: host } : {}),
  })
}

/** 重新读取本地或托管技能的 SKILL.md 元数据与文件内容并更新。 */
export async function reloadKeptSkill(scope: HostScope, skill: MarketSkill): Promise<boolean> {
  const busy = busyKey('skill', skill.id)
  const market = scope.useMarketplaceStore
  if (market.getState().busy.includes(busy)) return false
  setBusy(market, busy, true)
  try {
    await scope.request('market.reloadSkill', { id: skill.id })
    toast(t('skills.reloaded', { name: skill.displayName ?? skill.name }), undefined, {
      tone: 'success',
    })
    return true
  } catch (e) {
    warn(t('toast.changeFailed', { name: skill.displayName ?? skill.name, error: errorMessage(e) }))
    return false
  } finally {
    setBusy(market, busy, false)
  }
}

/** Imports a local/external skill folder into Kettu's managed library with conflict handling. */
export async function importExternalSkillAction(
  scope: HostScope,
  params: {
    path: string
    agents?: AgentChoice
    conflict?: ExternalSkillConflictStrategy
    newName?: string
  },
  options?: {
    silent?: boolean
    silentError?: boolean
    /** Reports the error message even when `silentError` suppresses the warning toast. */
    onError?: (message: string) => void
    /** How the Bot it is for came by it. */
    via?: BotToolItem['via']
  },
): Promise<ExternalSkillImportResult | null> {
  const busy = busyKey('skill', `import:${params.path}`)
  const market = scope.useMarketplaceStore
  if (market.getState().busy.includes(busy)) return null
  setBusy(market, busy, true)
  try {
    const before = keptSkills(scope)
    const res = await scope.request(
      'market.importExternalSkill',
      scope.forBot ? { ...params, agents: [] } : params,
    )
    if (res.status === 'imported' && scope.forBot) {
      const had = before.find((s) => s.id === res.skill.id)
      // One it replaces stays with everyone who had it.
      if (had) {
        await editSkills(scope, { put: [servedAs(res.skill, had)] })
      }
      const own = botToolOf('skill', res.skill, options?.via)
      await giveToBot(scope, [own])
      readyForBot(scope, own, async () => {
        if (!had) await removeSkill(scope, res.skill.id, { quiet: true })
      })
      void market.getState().loadSkills(false, true)
    } else if (res.status === 'imported' && !options?.silent) {
      agentItemReady(scope, skillTitle(res.skill), res.skill.agents)
      void market.getState().loadSkills(false, true)
    }
    return res
  } catch (e) {
    const message = errorMessage(e)
    options?.onError?.(message)
    if (!options?.silentError) {
      warn(t('toast.skillFailed', { error: message }))
    }
    return null
  } finally {
    setBusy(market, busy, false)
  }
}

function clearSkillUpdate(market: HostScope['useMarketplaceStore'], skillId: string): void {
  market.getState().clearSkillUpdate(skillId)
}

/** 将 catalog 或 github 来源的技能更新至上游最新版本，保留既有开关与 Agent 分配。 */
export async function updateManagedSkill(
  scope: HostScope,
  kept: MarketSkill,
  options?: UpdateActionOptions,
): Promise<ItemUpdateOutcome> {
  if (kept.source === 'kettu') return updateCommunitySkill(scope, kept, options)
  const source: SkillSource | null =
    kept.source === 'catalog'
      ? { kind: 'catalog', id: kept.id }
      : kept.source === 'github'
        ? { kind: 'github', url: githubSkillUpdateUrl(kept) }
        : null
  if (!source) return 'skipped'
  const busy = busyKey('skill', kept.id)
  const market = scope.useMarketplaceStore
  if (market.getState().busy.includes(busy)) return 'skipped'
  setBusy(market, busy, true)
  try {
    if (kept.source === 'catalog') {
      const repoId = kept.id.split(':')[0]
      if (repoId) await market.getState().loadSkillRepository(repoId, true)
    }
    const fresh = await scope.request('market.addSkill', { source })
    const current = keptSkills(scope).find((s) => s.id === kept.id)
    if (!current) {
      clearSkillUpdate(market, kept.id)
      return 'skipped'
    }
    await editSkills(scope, { put: [servedAs(fresh, current)] })
    clearSkillUpdate(market, kept.id)
    void market.getState().loadSkillUsage()
    if (!options?.silentSuccess) {
      toast(
        t('toast.updated', {
          name: fresh.displayName ?? fresh.name,
          version: fresh.version?.slice(0, 7) ?? '',
        }),
        undefined,
        {
          tone: 'success',
        },
      )
    }
    return 'updated'
  } catch (e) {
    if (cancelled(e)) return 'skipped'
    warnRetry(
      t('toast.updateFailed', { name: kept.displayName ?? kept.name, error: errorMessage(e) }),
      () => void updateManagedSkill(scope, kept),
    )
    return 'failed'
  } finally {
    setBusy(market, busy, false)
  }
}

/** How long a Connect waits for the sign-in at the service before it gives up. */
const LOGIN_TIMEOUT_MS = 5 * 60_000

function flowOf(scope: HostScope, serverId: string): ConnectFlow | null {
  return scope.useMarketplaceStore.getState().connecting[serverId] ?? null
}

/** An http(s) page in the system browser, as the app opens every outside link. */
export function openPage(url: string): void {
  window.open(url, '_blank', 'noreferrer')
}

/** Why a sign-in did not end connected, in the words its state gives. */
export function connectionProblem(connection: MarketConnection): string | null {
  if (connection.state === 'error') return connection.message
  if (connection.state === 'needs-reconnect') return connection.reason
  return null
}

/** Takes a server that a Connect added out of the settings again. */
async function dropFresh(scope: HostScope, serverId: string, title: string): Promise<void> {
  try {
    await editServers(scope, { remove: [serverId] })
  } catch (e) {
    warn(t('toast.changeFailed', { name: title, error: errorMessage(e) }))
  }
}

/** Ends a Connect as failed: the popover shows why, and a server it added goes again. */
async function failConnect(
  scope: HostScope,
  serverId: string,
  title: string,
  error: string,
): Promise<void> {
  const flow = flowOf(scope, serverId)
  if (!flow) return
  if (flow.fresh) await dropFresh(scope, serverId, title)
  setConnectFlow(scope.useMarketplaceStore, serverId, {
    ...flow,
    fresh: false,
    phase: 'failed',
    start: null,
    error,
  })
}

/** 当前运行环境是否为独立 Web 客户端（无本地桌面主进程）。 */
function isWebClient(): boolean {
  return typeof window !== 'undefined' && window.kettu?.client === 'web'
}

/**
 * 是否应由目标宿主机侧直接唤起浏览器完成 OAuth：
 * 连接远端主机（`hostId !== null`）或运行在 Web 客户端时，本地浏览器无法触达目标宿主机的 loopback 回调，
 * 需要传 `openOnHost: true` 让目标宿主机自行打开浏览器。
 */
export function opensBrowserOnHost(scope: Pick<HostScope, 'hostId'>, spec?: McpSpec): boolean {
  return (scope.hostId !== null || isWebClient()) && (!spec || oauthFlow(spec) === 'browser')
}

/**
 * Connects a server that signs in with OAuth. A catalog server is installed for `agents` first,
 * since connecting is installing; a kept one only signs in again. The browser page opens at once
 * (locally for this desktop, or on the target host when connecting remotely); the device code
 * shows in the popover. A Connect that fails, is cancelled or takes longer than five minutes takes
 * a server it added out again. A caller that signs in on several computers says its own toast.
 * Answers whether the server ended connected.
 */
export async function connectServer(
  scope: HostScope,
  server: CatalogServer | MarketServer,
  agents: AgentChoice,
  /** `silentToast` may be asked at the end, for a dialog that shows the end itself while it is open. */
  options: { silentToast?: boolean | (() => boolean) } = {},
): Promise<boolean> {
  const serverId = server.id
  const current = flowOf(scope, serverId)
  if (current && current.phase !== 'failed') return false
  const openOnHost = opensBrowserOnHost(scope, server.spec)
  setConnectFlow(scope.useMarketplaceStore, serverId, {
    serverId,
    fresh: false,
    agents,
    phase: 'starting',
    start: null,
    error: null,
  })
  const kept = keptServers(scope)
  if (!kept.some((s) => s.id === serverId) && 'publisher' in server) {
    // Marked before it is saved, so its Connect button stays while the server turns kept.
    setConnectFlow(scope.useMarketplaceStore, serverId, {
      ...flowOf(scope, serverId)!,
      fresh: true,
    })
    const others = kept.filter((s) => s.id !== serverId)
    try {
      await editServers(scope, {
        put: [
          {
            id: serverId,
            name: nameOf(server, others),
            title: server.title,
            source: sourceOf(server),
            version: server.version,
            spec: server.spec,
            agents: scope.forBot ? [] : agents,
            on: true,
          },
        ],
      })
    } catch (e) {
      setConnectFlow(scope.useMarketplaceStore, serverId, {
        serverId,
        fresh: false,
        agents,
        phase: 'failed',
        start: null,
        error: errorMessage(e),
      })
      return false
    }
    // Cancelled while it was saved: the cancel found nothing to take out yet.
    if (!flowOf(scope, serverId)) {
      await dropFresh(scope, serverId, server.title)
      return false
    }
  }

  let start
  try {
    start = await scope.request(
      'market.connect',
      openOnHost ? { serverId, openOnHost: true } : { serverId },
    )
  } catch (e) {
    await failConnect(scope, serverId, server.title, errorMessage(e))
    return false
  }
  const flow = flowOf(scope, serverId)
  // Cancelled while the host was asked: the sign-in it began is let go at once.
  if (!flow || flow.phase !== 'starting') {
    cancelLogin(scope, start.loginId)
    return false
  }
  setConnectFlow(scope.useMarketplaceStore, serverId, { ...flow, phase: 'waiting', start })
  // 仅本机桌面直连由当前窗口打开授权页；远端主机由宿主机直接打开或降级为复制链接。
  if (start.kind === 'browser' && !openOnHost) openPage(start.url)

  const end = await waitForLogin(start.loginId, LOGIN_TIMEOUT_MS)
  // Cancelled, or another Connect began meanwhile.
  if (flowOf(scope, serverId)?.start?.loginId !== start.loginId) return false
  if (!end) {
    cancelLogin(scope, start.loginId)
    await failConnect(scope, serverId, server.title, t('connect.timedOut'))
    return false
  }
  if (end.connection.state !== 'connected') {
    const why = end.error ?? connectionProblem(end.connection) ?? t('connect.notConnected')
    await failConnect(scope, serverId, server.title, why)
    return false
  }
  const added = !kept.some((s) => s.id === serverId)
  const saved = keptServers(scope).find((s) => s.id === serverId)
  if (scope.forBot && saved) {
    const own = botToolOf('mcp', saved)
    try {
      await giveToBot(scope, [own])
    } catch (e) {
      await failConnect(scope, serverId, server.title, errorMessage(e))
      return false
    }
    readyForBot(scope, own, async () => {
      if (added) await uninstallServer(scope, serverId, { quiet: true })
    })
  }
  setConnectFlow(scope.useMarketplaceStore, serverId, null)
  const silent =
    typeof options.silentToast === 'function' ? options.silentToast() : options.silentToast
  if (!scope.forBot && !silent) {
    readyToast(
      t('market.get.connected', { name: server.title }),
      readyWho(scope.hostId, agents),
      tryAction(scope.hostId),
    )
  }
  void scope.request('market.checkMcp', { serverId }).catch(() => {})
  return true
}

/**
 * 重新打开当前等待中的浏览器 OAuth 登录页：
 * 本机桌面直接在本机浏览器打开；远端主机经 `market.openConnect` 请求宿主重开，
 * 若宿主打开失败或旧版主机不支持该接口，则把等待态标记为 `openedOnHost: false` 以切换复制链接引导。
 */
export async function reopenConnect(scope: HostScope, serverId: string): Promise<boolean> {
  const flow = flowOf(scope, serverId)
  if (flow?.phase !== 'waiting' || flow.start?.kind !== 'browser') return false
  if (!opensBrowserOnHost(scope)) {
    openPage(flow.start.url)
    return true
  }
  const { loginId } = flow.start
  try {
    const { opened } = await scope.request('market.openConnect', { loginId })
    if (opened) return true
  } catch {
    // 旧版主机可能未实现 market.openConnect 或登录已失效，静默降级为复制链接提示。
  }
  const latest = flowOf(scope, serverId)
  if (
    latest?.phase === 'waiting' &&
    latest.start?.kind === 'browser' &&
    latest.start.loginId === loginId
  ) {
    setConnectFlow(scope.useMarketplaceStore, serverId, {
      ...latest,
      start: { ...latest.start, openedOnHost: false },
    })
  }
  return false
}

function cancelLogin(scope: HostScope, loginId: string): void {
  scope
    .request('market.cancelConnect', { loginId })
    .catch((e: unknown) => console.warn(`Could not cancel a sign-in: ${errorMessage(e)}`))
}

/** Stops a Connect under way; a server it added goes again. */
export async function cancelConnect(
  scope: HostScope,
  serverId: string,
  title: string,
): Promise<void> {
  const flow = flowOf(scope, serverId)
  if (!flow) return
  setConnectFlow(scope.useMarketplaceStore, serverId, null)
  if (flow.start) cancelLogin(scope, flow.start.loginId)
  if (flow.fresh) await dropFresh(scope, serverId, title)
}

/** Forgets a Connect that failed, once its popover closes. */
export function dismissConnect(scope: HostScope, serverId: string): void {
  if (flowOf(scope, serverId)?.phase === 'failed')
    setConnectFlow(scope.useMarketplaceStore, serverId, null)
}

/** Clears a server's tokens and keeps the server; every agent loses it at once. */
export async function disconnectServer(scope: HostScope, server: MarketServer): Promise<void> {
  try {
    await scope.request('market.disconnect', { serverId: server.id })
    scope.useMarketplaceStore.getState().putConnection(server.id, { state: 'disconnected' })
    toast(t('get.signOut.done', { name: server.title }), undefined, {
      tone: 'success',
      description: t('get.signOut.notConnected'),
    })
  } catch (e) {
    warn(t('toast.disconnectFailed', { name: server.title, error: errorMessage(e) }))
  }
}

/** Reads again where what came from the Kettu Marketplace stands, after it changed. */
function communityChanged(scope: HostScope): void {
  void scope.useMarketplaceStore.getState().loadCommunityInstalled(true)
}

/** Updates a skill from the Kettu Marketplace to its listing's version, keeping its choices. */
export async function updateCommunitySkill(
  scope: HostScope,
  kept: MarketSkill,
  options?: UpdateActionOptions,
): Promise<ItemUpdateOutcome> {
  const listing = listingIdOf(kept.id)
  if (!listing) return 'skipped'
  const communityBusy = busyKey('community', listing)
  const skillBusy = busyKey('skill', kept.id)
  const market = scope.useMarketplaceStore
  const activeBusy = market.getState().busy
  if (activeBusy.includes(communityBusy) || activeBusy.includes(skillBusy)) return 'skipped'
  setBusy(market, communityBusy, true)
  setBusy(market, skillBusy, true)
  try {
    const skill = await scope.request('market.addSkill', { source: { kind: 'kettu', id: listing } })
    const current = keptSkills(scope).find((s) => s.id === kept.id)
    if (!current) {
      clearSkillUpdate(market, kept.id)
      communityChanged(scope)
      return 'skipped'
    }
    await editSkills(scope, { put: [servedAs(skill, current)] })
    clearSkillUpdate(market, kept.id)
    communityChanged(scope)
    void market.getState().loadSkillUsage()
    if (!options?.silentSuccess) {
      toast(t('toast.updated', { name: skill.name, version: skill.version ?? '' }), undefined, {
        tone: 'success',
      })
    }
    return 'updated'
  } catch (e) {
    warnRetry(
      t('toast.updateFailed', { name: kept.name, error: errorMessage(e) }),
      () => void updateCommunitySkill(scope, kept),
    )
    return 'failed'
  } finally {
    setBusy(market, communityBusy, false)
    setBusy(market, skillBusy, false)
  }
}

/** Updates a server from the Kettu Marketplace to what its listing now runs, keeping its choices. */
export async function updateCommunityServer(
  scope: HostScope,
  kept: MarketServer,
  server: CatalogServer,
  values: Record<string, string> = {},
  options?: UpdateActionOptions,
): Promise<ItemUpdateOutcome> {
  try {
    const current = keptServers(scope).find((s) => s.id === kept.id)
    if (!current) return 'skipped'
    await editServers(scope, {
      put: [{ ...current, title: server.title, version: server.version, spec: server.spec }],
    })
    communityChanged(scope)
    if (!(await storeValues(scope, kept.id, server.title, values))) return 'failed'
    if (!options?.silentSuccess) {
      toast(t('toast.updated', { name: server.title, version: server.version }), undefined, {
        tone: 'success',
      })
    }
    return 'updated'
  } catch (e) {
    warn(t('toast.updateFailed', { name: kept.title, error: errorMessage(e) }))
    return 'failed'
  }
}

/** Sends a short report on a listing to the Kettu Marketplace. Throws when it could not. */
export async function reportCommunity(
  scope: HostScope,
  id: string,
  message: string,
  category: PluginReportCategory,
): Promise<void> {
  await scope.request('market.reportCommunity', { id, message, category })
  toast(t('toast.reported'), undefined, { tone: 'success' })
}

/** Reports an installed plugin, wherever it came from. Throws when it could not. */
export async function reportPlugin(
  scope: HostScope,
  plugin: InstalledKettuPlugin,
  input: PluginReportInput,
): Promise<void> {
  // A host older than reports of plugins takes that of the plugin's listing.
  if (plugin.recall === undefined && plugin.source.kind === 'kettu') {
    return reportCommunity(scope, plugin.source.id, input.reason, input.category)
  }
  await scope.request('plugins.report', { pluginId: plugin.id, ...input })
  toast(t('toast.reported'), undefined, { tone: 'success' })
}
