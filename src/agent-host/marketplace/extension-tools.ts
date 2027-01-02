// Kettu's built-in Marketplace extension tools: read-only discovery & inventory plus tiered
// install and toggle for Plugins, Skills, Themes, and Cards, with inline Undo and confirmation cards.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { AgentStatus } from '@shared/agent-host'
import type { AgentId } from '@shared/agents'
import {
  checkTemplateRestore,
  formatTemplateLists,
  planInstallBotTemplate as planBotTemplateInstall,
  planInstallRole as planRoleInstall,
  type TemplateExtensionDeps,
} from './extension-templates'
import { planInstallTheme, resolveThemeSwitch } from './extension-themes'
import { CONTROL_WAIT_MS } from '@shared/control'
import type { HostThemeSummary } from '@shared/host-control'
import type { InstalledCard } from '@shared/market-cards'
import type { InstalledMarketRole } from '@shared/role-templates'
import type { CommunityDirectory, CommunityItem, CommunityListing } from '@shared/market-community'
import { kettuId, listingIdOf } from '@shared/market-community'
import { LISTING_ID, type ListingVisibility, type PublishableKind } from '@shared/market-publish'
import {
  catalogSkillId,
  displayTitle,
  type BuiltinSkillInfo,
  type CatalogServer,
  type CatalogSkill,
  type LocalSkillPreview,
  type MarketServer,
  type MarketSkill,
  type SkillSource,
} from '@shared/marketplace'
import { asksBeforeGetting, skillTrust } from '@shared/marketplace-get'
import {
  missingSettings,
  permissionRisk,
  pluginState,
  type InstalledKettuPlugin,
  type PluginSource,
} from '@shared/plugins'
import { allowanceRows, allowanceText } from '@shared/plugin-allowances'
import { pluginOfCaller } from '@shared/plugin-caller'
import type { ThemeMarketplaceInstallResult } from '@shared/themes'
import type {
  ExtensionChangeEntry,
  ExtensionChangeOutcome,
  ExtensionInstallPreview,
  ExtensionKind,
  ExtensionRestore,
  ExtensionRiskLevel,
  ExtensionSwitchItem,
  ExtensionTrust,
} from '@shared/thread'
import type { Caller } from '../artifacts/tools'
import type { GateAction, GateDecision } from '../permission-gates'
import type { AgentApproval, AgentCall } from '../workflow/agent-approval'
import { botToolOf } from '@shared/bot-tools'
import { givenText, type BotAdds, type BotAddTarget } from './bot-adds'
import {
  applyCardRestore,
  applyCardSwitch,
  formatCardList,
  planInstallCard,
  resolveCardSwitch,
  verifyCardRestore,
  type CardExtensionDeps,
} from './extension-cards'
import {
  type SearchResultItem,
  communityKindToSearch,
  searchKindToCommunity,
  communityRiskSummary,
  UNKNOWN_RISK_NOTE,
  communityTrust,
} from './extension-search'
import {
  AGENT_CHARS,
  DEFAULT_LIMIT,
  EXTENSION_ASKING_TOOLS,
  ID_CHARS,
  INSTALL_EXTENSION,
  LIST_EXTENSIONS,
  MAX_LIMIT,
  MAX_SWITCHES,
  QUERY_CHARS,
  SEARCH_MARKETPLACE,
  SOURCE_CHARS,
  SWITCH_EXTENSION,
} from './extension-tool-schemas'
import {
  AUTHORING_TOOL_NAMES,
  AuthoringRefusal,
  PluginAuthoring,
  RELOAD_PLUGIN,
  type PluginAuthoringDeps,
} from './plugin-authoring'
import { githubSource } from './tarball'

export {
  EXTENSION_ASKING_TOOLS,
  EXTENSION_TOOL_NAMES,
  EXTENSION_TOOLS,
  EXTENSION_WAIT_MS,
  INSTALL_EXTENSION,
  isExtensionToolName,
  LIST_EXTENSIONS,
  SEARCH_MARKETPLACE,
  SWITCH_EXTENSION,
} from './extension-tool-schemas'

/** What an extension card asks when added to the thread. */
export type ExtensionAsk = Pick<ExtensionChangeEntry, 'action' | 'install' | 'items' | 'bot'>

/** The user's answer to an extension confirmation card, or how it ended. */
export type ExtensionAnswer =
  { decision: 'confirm' } | { decision: 'decline' | 'expired' | 'ended' }

export interface ExtensionToolsDeps
  extends PluginAuthoringDeps, TemplateExtensionDeps, CardExtensionDeps {
  /** Queries the Kettu Marketplace community directory (public + user's private listings). */
  searchCommunity(query: { q?: string; kind?: PublishableKind }): Promise<CommunityDirectory>
  /** Reads a single Marketplace listing metadata page without downloading files. */
  getListing(id: string): Promise<CommunityListing>
  /** Reads the built-in GitHub Skill repositories catalog (cached when offline). */
  skillCatalog(): Promise<{ catalog: CatalogSkill[]; error: string | null }>
  /** Searches or reads the MCP Official Registry catalog for `search_marketplace`. */
  searchMcpCatalog(query?: string): Promise<{ items: CatalogServer[]; error: string | null }>
  /** Installed MCP servers (used only for marking `installed` in `search_marketplace`). */
  mcpServers(): readonly MarketServer[]

  /** Removes a plugin (used only by Undo of a newly installed plugin). */
  uninstallPlugin(id: string): Promise<void>
  /** Enables or disables an installed plugin (never applies held updates). */
  setPluginEnabled(id: string, enabled: boolean): Promise<InstalledKettuPlugin>
  /** Sets the agents a plugin's tools go to. */
  setPluginToolAgents(id: string, agents: 'all' | readonly AgentId[]): Promise<InstalledKettuPlugin>

  /** Installed managed skills from settings. */
  listSkills(): readonly MarketSkill[]
  /** Built-in `kettu-*` skills with enabled status. */
  builtinSkills(): readonly BuiltinSkillInfo[]
  /** Current disabled built-in `kettu-*` skill names in settings. */
  disabledBuiltinSkills(): readonly string[]
  /** Previews a local skill folder without writing anything to disk. */
  previewLocalSkill(folder: string): Promise<LocalSkillPreview>
  /** Removes the copy a preview of a .zip left, when its skill is not installed. */
  releaseLocalSkill(folder: string): Promise<void>
  /** Copies a skill into Kettu's store and returns the MarketSkill entry to persist. */
  addSkill(source: SkillSource): Promise<MarketSkill>
  /** Persists added or updated managed skills in settings and syncs skill links. */
  putSkills(skills: MarketSkill[]): Promise<void>
  /** Removes managed skills from settings (used only by Undo of a newly installed skill). */
  removeSkills(ids: string[]): Promise<void>
  /** Updates the list of disabled built-in `kettu-*` skills in settings. */
  setDisabledBuiltinSkills(names: string[]): Promise<void>

  /** Lists installed themes and the currently active theme id. */
  listThemes(): Promise<{ chosen: string; themes: HostThemeSummary[] }>
  /** Installs a Marketplace theme (optionally activating it). */
  installMarketplaceTheme(
    listingId: string,
    use: boolean,
  ): Promise<{ result: ThemeMarketplaceInstallResult; chosen: string }>
  /** Removes an installed theme (used only by Undo of a newly installed theme). */
  removeTheme(id: string): Promise<boolean>
  /** Switches the active color theme via settings. */
  setActiveTheme(id: string): Promise<void>

  /** Available agents on this host. */
  agents(): readonly AgentStatus[]
  /** Whether the session may apply low-risk installs/switches directly with inline Undo. */
  directAccess(sessionId: string): boolean
  /**
   * Kettu's shared gate for the session (`gateFor`): `allow` applies every extension install and
   * switch directly (Full access and Auto), and approves the workflows a plugin brings when it
   * allows `workflow.approve`; `default` keeps the rules of `directAccess`.
   */
  gate?(sessionId: string, action: GateAction): GateDecision
  /** Installs in a Bot's session, which are for that Bot alone. */
  bots?: BotAdds
  /** Whether a folder is of the session's own making, so a skill in it is one its Bot wrote. */
  wroteIn?(sessionId: string, folder: string): boolean
  /** True when the caller is a Bot work session (write tools are refused). */
  isBotWork?(sessionId: string): boolean
  /**
   * Approves the workflows a plugin just installed brought, when Kettu's gate let the call approve
   * workflows, and records each in the thread; otherwise they wait for the user's approval.
   */
  approvePluginWorkflows?(
    call: AgentCall,
    workflowIds: readonly string[],
    version: string | null,
  ): Promise<AgentApproval>
  /** Records a directly applied extension change in the thread with Undo snapshot. */
  recorded(
    sessionId: string,
    ask: ExtensionAsk,
    outcome: ExtensionChangeOutcome,
    restore: ExtensionRestore[],
  ): string | null
  /** Posts a confirmation card in the thread and awaits the user's answer. */
  ask(
    sessionId: string,
    ask: ExtensionAsk,
  ): { entryId: string; answer: Promise<ExtensionAnswer> } | null
  /** Settles a confirmation card after confirmation runs or fails. */
  settle(
    sessionId: string,
    entryId: string,
    outcome: ExtensionChangeOutcome,
    restore?: ExtensionRestore[],
    install?: ExtensionInstallPreview,
  ): void
}

/** Undo found the extension was modified or removed since, so nothing was reverted. */
export class ExtensionStaleUndo extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExtensionStaleUndo'
  }
}

interface CardJob {
  key: string
  action: ExtensionAsk['action']
  what: string
  confirmed: boolean
  result: Promise<CallToolResult>
}

class Refusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'Refusal'
  }
}

class PartialApplyError extends Error {
  constructor(
    message: string,
    readonly remainingRestore: ExtensionRestore[],
  ) {
    super(message)
    this.name = 'PartialApplyError'
  }
}

interface Plan {
  ask: ExtensionAsk
  what: string
  canDirect: boolean
  apply(asked: boolean): Promise<{
    text: string
    data: Record<string, unknown>
    outcome: ExtensionChangeOutcome
    restore: ExtensionRestore[]
    install?: ExtensionInstallPreview
  }>
  discard?(): void
}

function reply(text: string, data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text }], structuredContent: { message: text, ...data } }
}

function failed(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}

function fields(input: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (input === undefined) return {}
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Refusal('The arguments must be an object.')
  }
  const o = input as Record<string, unknown>
  const unknown = Object.keys(o).find((key) => !allowed.includes(key))
  if (unknown !== undefined) throw new Refusal(`Unknown argument ${unknown}.`)
  return o
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const o = value as Record<string, unknown>
    return `{${Object.keys(o)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(o[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function requiredText(o: Record<string, unknown>, key: string, max: number): string {
  const value = o[key]
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) {
    throw new Refusal(`${key} must be a non-empty text of at most ${max} characters.`)
  }
  return value.trim()
}

function optionalText(o: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = o[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) {
    throw new Refusal(`${key} must be a non-empty text of at most ${max} characters.`)
  }
  return value.trim()
}

function extractListingId(raw: string): string | null {
  const fromKettu = listingIdOf(raw)
  if (fromKettu) return fromKettu
  return LISTING_ID.test(raw) ? raw : null
}

function pluginRuntimeTier(contents: { native?: boolean; script: unknown | null }): 1 | 2 | 3 {
  if (contents.native === true) return 3
  if (contents.script !== null) return 2
  return 1
}

function agentsEqual(a: 'all' | readonly AgentId[], b: 'all' | readonly AgentId[]): boolean {
  if (a === 'all' || b === 'all') return a === b
  if (a.length !== b.length) return false
  const sortedA = [...a].sort()
  const sortedB = [...b].sort()
  return sortedA.every((id, idx) => id === sortedB[idx])
}

export class ExtensionTools {
  private readonly jobs = new Map<string, CardJob[]>()
  private readonly authoring: PluginAuthoring

  constructor(private readonly deps: ExtensionToolsDeps) {
    this.authoring = new PluginAuthoring(deps)
  }

  /** Whether Kettu's shared gate installs or switches extensions without a card in `sessionId`. */
  private passes(sessionId: string): boolean {
    return this.deps.gate?.(sessionId, 'extension.install') === 'allow'
  }

  /** Clears per-turn waiting card dedup when a session turn ends. */
  turnEnded(sessionId: string): void {
    this.jobs.delete(sessionId)
  }

  async call(caller: Caller, name: string, input: unknown): Promise<CallToolResult> {
    const deadline = Date.now() + CONTROL_WAIT_MS
    try {
      switch (name) {
        case SEARCH_MARKETPLACE:
          return await this.search(input)
        case LIST_EXTENSIONS:
          return await this.list(input)
      }
      const authors = AUTHORING_TOOL_NAMES.includes(name)
      if (!authors && !EXTENSION_ASKING_TOOLS.includes(name)) {
        throw new Error(`Unknown tool ${name}`)
      }
      if (this.deps.isBotWork?.(caller.sessionId) && !this.passes(caller.sessionId)) {
        throw new Refusal(
          'Bot work sessions cannot install or change Marketplace extensions. Report this ' +
            "request to the Bot's main conversation so the user can approve it.",
        )
      }
      if (authors) return await this.authoring.call(caller, name, input)
      const key = `${name}:${stable(input ?? {})}`
      const waiting = this.jobs.get(caller.sessionId)?.find((job) => job.key === key)
      if (waiting) return await this.follow(caller.sessionId, waiting, deadline)

      const plan =
        name === INSTALL_EXTENSION
          ? await this.planInstall(caller.sessionId, input)
          : await this.planSwitch(caller.sessionId, input)
      if ('result' in plan) return plan.result

      if (plan.canDirect) {
        try {
          const done = await plan.apply(false)
          const askWithInstalled: ExtensionAsk = done.install
            ? { ...plan.ask, install: done.install }
            : plan.ask
          this.deps.recorded(caller.sessionId, askWithInstalled, done.outcome, done.restore)
          return reply(done.text, { done: true, ...done.data })
        } catch (error) {
          plan.discard?.()
          if (error instanceof PartialApplyError) {
            this.deps.recorded(
              caller.sessionId,
              plan.ask,
              { kind: 'failed', message: error.message },
              error.remainingRestore,
            )
            throw new Refusal(error.message)
          }
          throw new Refusal(`Nothing was done: ${(error as Error).message}`)
        }
      }

      return await this.open(caller.sessionId, key, plan)
    } catch (error) {
      if (error instanceof Refusal || error instanceof AuthoringRefusal) {
        return failed(error.message)
      }
      throw error
    }
  }

  /**
   * Reverts a previously applied `install_extension` or `switch_extension` change atomically,
   * throwing `ExtensionStaleUndo` if any touched extension was modified or removed since.
   */
  async undo(restore: readonly ExtensionRestore[]): Promise<void> {
    if (restore.length === 0) return

    // Phase 1: verify every restore item still stands before mutating anything.
    const needsPlugins = restore.some(
      (r) =>
        r.kind === 'uninstall_plugin' || r.kind === 'plugin_enabled' || r.kind === 'plugin_agents',
    )
    const needsThemes = restore.some(
      (r) => r.kind === 'uninstall_theme' || r.kind === 'theme_active',
    )
    const needsBotTemplates = restore.some((r) => r.kind === 'remove_bot_template')
    const needsRoles = restore.some((r) => r.kind === 'uninstall_role' || r.kind === 'role_enabled')
    const needsCards = restore.some((r) => r.kind === 'uninstall_card' || r.kind === 'card_enabled')
    const [plugins, themeState, botTemplates, marketRoles, cards] = await Promise.all([
      needsPlugins ? this.deps.listPlugins() : Promise.resolve([] as InstalledKettuPlugin[]),
      needsThemes ? this.deps.listThemes() : Promise.resolve(null),
      needsBotTemplates && this.deps.listBotTemplates
        ? this.deps.listBotTemplates()
        : Promise.resolve([]),
      needsRoles && this.deps.listMarketRoles ? this.deps.listMarketRoles() : Promise.resolve([]),
      needsCards ? this.deps.listCards() : Promise.resolve([] as readonly InstalledCard[]),
    ])
    const skills = this.deps.listSkills()
    const disabledBuiltin = new Set(this.deps.disabledBuiltinSkills())

    for (const item of restore) {
      switch (item.kind) {
        case 'uninstall_plugin': {
          const plugin = plugins.find((p) => p.id === item.pluginId)
          if (!plugin) {
            throw new ExtensionStaleUndo('The installed plugin is no longer present.')
          }
          if (plugin.updatedAt !== item.installedAt) {
            throw new ExtensionStaleUndo(
              `${plugin.contents.title} was changed since it was installed, so nothing was undone.`,
            )
          }
          break
        }
        case 'uninstall_skill': {
          const skill = skills.find((s) => s.id === item.skillId)
          if (!skill) {
            throw new ExtensionStaleUndo('The installed skill is no longer present.')
          }
          if (!skill.on || !agentsEqual(skill.agents, item.agents)) {
            throw new ExtensionStaleUndo(
              `${skill.name} was changed since it was installed, so nothing was undone.`,
            )
          }
          break
        }
        case 'uninstall_theme': {
          const theme = themeState?.themes.find((t) => t.id === item.themeId)
          if (!theme) {
            throw new ExtensionStaleUndo('The installed theme is no longer present.')
          }
          if (item.previousThemeId !== null && themeState?.chosen !== item.themeId) {
            throw new ExtensionStaleUndo(
              `${theme.name} is no longer the active theme, so nothing was undone.`,
            )
          }
          break
        }
        case 'uninstall_card':
          verifyCardRestore(cards, item, (msg) => new ExtensionStaleUndo(msg))
          break
        case 'plugin_enabled': {
          const plugin = plugins.find((p) => p.id === item.pluginId)
          if (!plugin) {
            throw new ExtensionStaleUndo('A plugin this change switched is no longer installed.')
          }
          if (plugin.enabled !== item.to) {
            throw new ExtensionStaleUndo(
              `${plugin.contents.title} was changed again since, so nothing was undone.`,
            )
          }
          break
        }
        case 'plugin_agents': {
          const plugin = plugins.find((p) => p.id === item.pluginId)
          if (!plugin) {
            throw new ExtensionStaleUndo('A plugin this change switched is no longer installed.')
          }
          const current = plugin.toolAgents ?? 'all'
          if (!agentsEqual(current, item.to)) {
            throw new ExtensionStaleUndo(
              `${plugin.contents.title} was changed again since, so nothing was undone.`,
            )
          }
          break
        }
        case 'skill_enabled': {
          const skill = skills.find((s) => s.id === item.skillId)
          if (!skill) {
            throw new ExtensionStaleUndo('A skill this change switched is no longer installed.')
          }
          if (skill.on !== item.to) {
            throw new ExtensionStaleUndo(
              `${skill.name} was changed again since, so nothing was undone.`,
            )
          }
          break
        }
        case 'skill_agents': {
          const skill = skills.find((s) => s.id === item.skillId)
          if (!skill) {
            throw new ExtensionStaleUndo('A skill this change switched is no longer installed.')
          }
          if (!agentsEqual(skill.agents, item.to)) {
            throw new ExtensionStaleUndo(
              `${skill.name} was changed again since, so nothing was undone.`,
            )
          }
          break
        }
        case 'builtin_skill_enabled': {
          const currentEnabled = !disabledBuiltin.has(item.skillName)
          if (currentEnabled !== item.to) {
            throw new ExtensionStaleUndo(
              `${item.skillName} was changed again since, so nothing was undone.`,
            )
          }
          break
        }
        case 'theme_active': {
          if (themeState?.chosen !== item.to) {
            throw new ExtensionStaleUndo(
              'The active theme was changed again since, so nothing was undone.',
            )
          }
          if (!themeState.themes.some((t) => t.id === item.from)) {
            throw new ExtensionStaleUndo(
              'The previous theme is no longer installed, so nothing was undone.',
            )
          }
          break
        }
        case 'remove_bot_template':
        case 'uninstall_role':
        case 'role_enabled': {
          const stale = checkTemplateRestore(item, botTemplates, marketRoles)
          if (stale) throw new ExtensionStaleUndo(stale)
          break
        }
        case 'card_enabled':
          verifyCardRestore(cards, item, (msg) => new ExtensionStaleUndo(msg))
          break
      }
    }

    // Phase 2: apply all restore operations cleanly.
    const skillRestores: Extract<ExtensionRestore, { kind: 'skill_enabled' | 'skill_agents' }>[] =
      []
    const builtinRestores: Extract<ExtensionRestore, { kind: 'builtin_skill_enabled' }>[] = []
    const skillsToRemove: string[] = []

    let mutated = false
    for (const item of restore) {
      let didMutate = true
      switch (item.kind) {
        case 'uninstall_plugin':
          await this.deps.uninstallPlugin(item.pluginId)
          break
        case 'uninstall_skill':
          skillsToRemove.push(item.skillId)
          didMutate = false
          break
        case 'uninstall_theme':
          if (item.previousThemeId !== null) {
            await this.deps.setActiveTheme(item.previousThemeId)
          }
          await this.deps.removeTheme(item.themeId)
          break
        case 'remove_bot_template':
          didMutate = Boolean(this.deps.removeBotTemplate)
          await this.deps.removeBotTemplate?.(item.templateId)
          break
        case 'uninstall_role':
          didMutate = Boolean(this.deps.uninstallMarketRole)
          await this.deps.uninstallMarketRole?.(item.roleId)
          break
        case 'role_enabled':
          didMutate = Boolean(this.deps.setMarketRoleEnabled)
          await this.deps.setMarketRoleEnabled?.(item.roleId, item.from)
          break
        case 'uninstall_card':
        case 'card_enabled':
          await applyCardRestore(this.deps, item, (msg) => new ExtensionStaleUndo(msg), mutated)
          break
        case 'plugin_enabled':
          await this.deps.setPluginEnabled(item.pluginId, item.from)
          break
        case 'plugin_agents':
          await this.deps.setPluginToolAgents(item.pluginId, item.from)
          break
        case 'skill_enabled':
        case 'skill_agents':
          skillRestores.push(item)
          didMutate = false
          break
        case 'builtin_skill_enabled':
          builtinRestores.push(item)
          didMutate = false
          break
        case 'theme_active':
          await this.deps.setActiveTheme(item.from)
          break
      }
      if (didMutate) mutated = true
    }

    if (skillsToRemove.length > 0) {
      await this.deps.removeSkills(skillsToRemove)
    }
    if (skillRestores.length > 0) {
      // Re-read current skills after earlier async plugin/theme steps so concurrent edits to
      // unrelated fields are never overwritten when patching back only the restored fields.
      const latestSkills = new Map(this.deps.listSkills().map((s) => [s.id, s]))
      const skillUpdates = new Map<string, MarketSkill>()
      for (const item of skillRestores) {
        const base =
          skillUpdates.get(item.skillId) ??
          latestSkills.get(item.skillId) ??
          skills.find((s) => s.id === item.skillId)
        if (!base) continue
        if (item.kind === 'skill_enabled') {
          skillUpdates.set(item.skillId, { ...base, on: item.from })
        } else {
          skillUpdates.set(item.skillId, {
            ...base,
            agents: item.from === 'all' ? 'all' : [...item.from],
          })
        }
      }
      if (skillUpdates.size > 0) {
        await this.deps.putSkills([...skillUpdates.values()])
      }
    }
    if (builtinRestores.length > 0) {
      const nextDisabledBuiltin = new Set(this.deps.disabledBuiltinSkills())
      for (const item of builtinRestores) {
        if (item.from) nextDisabledBuiltin.delete(item.skillName)
        else nextDisabledBuiltin.add(item.skillName)
      }
      await this.deps.setDisabledBuiltinSkills([...nextDisabledBuiltin].sort())
    }
  }

  private hostAgents(): AgentStatus[] {
    return this.deps
      .agents()
      .filter((status) => status.registered !== false && status.uninstalled !== true)
  }

  private agentOf(value: unknown): AgentId {
    if (typeof value !== 'string' || value.length === 0 || value.length > AGENT_CHARS) {
      throw new Refusal('An agent must be an id list_agents gives.')
    }
    const status = this.hostAgents().find((s) => s.id === value)
    if (!status) {
      const ids = this.hostAgents().map((s) => `${s.id} (${s.name})`)
      throw new Refusal(
        `Nothing was done: there is no agent ${value} on this computer. Its agents: ${ids.join(', ') || 'none'}.`,
      )
    }
    return status.id
  }

  private agentsArg(value: unknown, allowEmpty = false): 'all' | AgentId[] {
    if (value === undefined || value === null || value === 'all') return 'all'
    if (!Array.isArray(value)) {
      throw new Refusal('agents must be "all" or a list of agent ids from list_agents.')
    }
    if (value.length === 0) return allowEmpty ? [] : 'all'
    const ids = [...new Set(value.map((id) => this.agentOf(id)))]
    const host = this.hostAgents()
    if (host.length > 0 && host.every((status) => ids.includes(status.id))) return 'all'
    return ids
  }

  private agentName(agentId: AgentId): string {
    return this.deps.agents().find((status) => status.id === agentId)?.name ?? agentId
  }

  private formatAgents(agents: 'all' | readonly AgentId[]): string {
    if (agents === 'all') return 'every agent'
    if (agents.length === 0) return 'only the Bots that have it on their list'
    return agents.map((id) => this.agentName(id)).join(', ')
  }

  private async search(input: unknown): Promise<CallToolResult> {
    const o = fields(input, ['query', 'kind', 'source', 'limit'])
    const query = optionalText(o, 'query', QUERY_CHARS)
    const kind = o.kind as SearchResultItem['kind'] | undefined
    if (
      kind !== undefined &&
      kind !== 'plugin' &&
      kind !== 'skill' &&
      kind !== 'theme' &&
      kind !== 'mcp' &&
      kind !== 'bot-template' &&
      kind !== 'role' &&
      kind !== 'avatar-pack' &&
      kind !== 'card'
    ) {
      throw new Refusal(
        'kind must be one of plugin, skill, theme, mcp, bot-template, role, avatar-pack, or card.',
      )
    }
    const source = o.source as 'official' | 'community' | 'mine' | undefined
    if (
      source !== undefined &&
      source !== 'official' &&
      source !== 'community' &&
      source !== 'mine'
    ) {
      throw new Refusal('source must be one of official, community, or mine.')
    }
    let limit = DEFAULT_LIMIT
    if (o.limit !== undefined) {
      if (
        typeof o.limit !== 'number' ||
        !Number.isSafeInteger(o.limit) ||
        o.limit < 1 ||
        o.limit > MAX_LIMIT
      ) {
        throw new Refusal(`limit must be an integer between 1 and ${MAX_LIMIT}.`)
      }
      limit = o.limit
    }

    const [
      installedPlugins,
      themeState,
      installedBotTemplates,
      installedMarketRoles,
      installedCards,
    ] = await Promise.all([
      this.deps.listPlugins(),
      this.deps.listThemes().catch(() => ({ chosen: 'kettu', themes: [] as HostThemeSummary[] })),
      this.deps.listBotTemplates?.().catch(() => []) ?? Promise.resolve([]),
      this.deps.listMarketRoles?.().catch(() => []) ?? Promise.resolve([]),
      this.deps.listCards().catch(() => [] as readonly InstalledCard[]),
    ])
    const installedPluginListings = new Set(
      installedPlugins
        .filter((p) => p.source.kind === 'kettu')
        .map((p) => (p.source as Extract<PluginSource, { kind: 'kettu' }>).id),
    )
    const installedSkillIds = new Set(this.deps.listSkills().map((s) => s.id))
    const installedThemeListings = new Set(
      themeState.themes.map((t) => t.listingId).filter((id): id is string => Boolean(id)),
    )
    const installedCardListings = new Set(
      installedCards.flatMap((c) => (c.source.kind === 'marketplace' ? [c.source.listingId] : [])),
    )
    const installedMcpIds = new Set(this.deps.mcpServers().map((s) => s.id))
    const installedBotTemplateListings = new Set(
      installedBotTemplates.flatMap((t) =>
        t.source.kind === 'marketplace' ? [t.source.listingId] : [],
      ),
    )
    const installedRoleListings = new Set(
      installedMarketRoles.flatMap((r) =>
        r.source.kind === 'marketplace' ? [r.source.listingId] : [],
      ),
    )

    const notes: string[] = []
    const items: SearchResultItem[] = []
    const seen = new Set<string>()
    const push = (item: SearchResultItem) => {
      const key = `${item.kind}:${item.id}`
      if (seen.has(key)) return
      seen.add(key)
      items.push(item)
    }

    // 1. Kettu Marketplace community directory (public + user's private listings).
    const communityKinds: (PublishableKind | undefined)[] =
      kind !== undefined ? [searchKindToCommunity(kind)] : [undefined]
    const communityResults = await Promise.all(
      communityKinds.map((ck) =>
        this.deps
          .searchCommunity({ ...(query ? { q: query } : {}), ...(ck ? { kind: ck } : {}) })
          .catch((error: unknown) => ({
            signedIn: false,
            items: [] as CommunityItem[],
            next: null,
            yours: [] as CommunityItem[],
            error: (error as Error).message,
          })),
      ),
    )

    for (const dir of communityResults) {
      if (dir.error) {
        notes.push(`Kettu Marketplace directory unavailable: ${dir.error}`)
      }
      const pool: CommunityItem[] = source === 'mine' ? dir.yours : [...dir.yours, ...dir.items]
      for (const entry of pool) {
        const mappedKind = communityKindToSearch(entry.kind)
        if (!mappedKind) continue
        if (kind !== undefined && mappedKind !== kind) continue
        const trust = communityTrust(entry)
        if (source === 'official' && trust !== 'official') continue
        if (source === 'community' && trust !== 'community') continue
        if (source === 'mine' && trust !== 'private') continue

        const installed =
          mappedKind === 'plugin'
            ? installedPluginListings.has(entry.id)
            : mappedKind === 'skill'
              ? installedSkillIds.has(kettuId(entry.id))
              : mappedKind === 'theme'
                ? installedThemeListings.has(entry.id)
                : mappedKind === 'bot-template'
                  ? installedBotTemplateListings.has(entry.id)
                  : mappedKind === 'role'
                    ? installedRoleListings.has(entry.id)
                    : mappedKind === 'card'
                      ? installedCardListings.has(entry.id)
                      : mappedKind === 'mcp'
                        ? installedMcpIds.has(kettuId(entry.id))
                        : false
        const riskSummary = communityRiskSummary(entry)
        push({
          id: entry.id,
          kind: mappedKind,
          title: entry.name,
          publisher: `@${entry.handle}`,
          trust,
          summary: entry.description,
          installed,
          riskSummary,
          ...(mappedKind === 'card' && entry.card
            ? { use: entry.card.use, columns: entry.card.columns }
            : {}),
          ...(riskSummary === 'unknown' ? { note: UNKNOWN_RISK_NOTE } : {}),
          ...(mappedKind === 'mcp' ? { note: 'Use add_mcp_server to add this MCP server.' } : {}),
        })
      }
    }

    // 2. Built-in GitHub Skill repositories (works offline from cached catalog too).
    if ((kind === undefined || kind === 'skill') && source !== 'mine') {
      const skillRes = await this.deps.skillCatalog().catch((error: unknown) => ({
        catalog: [] as CatalogSkill[],
        error: (error as Error).message,
      }))
      if (skillRes.error && skillRes.catalog.length === 0) {
        notes.push(`Built-in skill catalog unavailable: ${skillRes.error}`)
      }
      const needle = query?.toLowerCase() ?? ''
      for (const skill of skillRes.catalog) {
        const trust: SearchResultItem['trust'] =
          skill.trust ?? (skill.official ? 'official' : 'community')
        if (source === 'official' && trust !== 'official' && trust !== 'verified') {
          continue
        }
        if (source === 'community' && trust !== 'community') continue
        if (needle) {
          const hay =
            `${skill.id} ${skill.name} ${displayTitle(skill.name)} ${skill.description} ${skill.publisher} ${skill.category ?? ''}`.toLowerCase()
          const tokens = needle.trim().split(/\s+/).filter(Boolean)
          if (!tokens.every((token) => hay.includes(token))) continue
        }
        push({
          id: skill.id,
          kind: 'skill',
          title: skill.name,
          publisher: skill.publisher,
          trust,
          summary: skill.description,
          installed: installedSkillIds.has(skill.id),
          riskSummary: 'content-only',
          ...(skill.blocked ? { note: `Cannot be installed: ${skill.blocked}` } : {}),
        })
      }
    }

    // 3. Official MCP Registry catalog (only when kind is 'mcp' or unfiltered, and not 'mine').
    if ((kind === undefined || kind === 'mcp') && source !== 'mine') {
      const mcpRes = await this.deps.searchMcpCatalog(query).catch((error: unknown) => ({
        items: [] as CatalogServer[],
        error: (error as Error).message,
      }))
      if (mcpRes.error && mcpRes.items.length === 0) {
        notes.push(`MCP Registry unavailable: ${mcpRes.error}`)
      }
      for (const server of mcpRes.items) {
        const trust: SearchResultItem['trust'] = server.official ? 'official' : 'community'
        if (source === 'official' && trust !== 'official') continue
        if (source === 'community' && trust !== 'community') continue
        push({
          id: server.id,
          kind: 'mcp',
          title: server.title,
          publisher: server.publisher,
          trust,
          summary: server.description,
          installed: installedMcpIds.has(server.id),
          riskSummary: 'includes-mcp',
          note: 'Use add_mcp_server to add this MCP server.',
        })
      }
    }

    const trustRank = (t: SearchResultItem['trust']): number =>
      t === 'official' ? 0 : t === 'verified' ? 1 : t === 'private' ? 2 : 3
    const needleLower = query?.toLowerCase() ?? ''
    items.sort((a, b) => {
      if (needleLower) {
        const exactA = a.title.toLowerCase() === needleLower || a.id.toLowerCase() === needleLower
        const exactB = b.title.toLowerCase() === needleLower || b.id.toLowerCase() === needleLower
        if (exactA !== exactB) return exactA ? -1 : 1
      }
      const rankDiff = trustRank(a.trust) - trustRank(b.trust)
      if (rankDiff !== 0) return rankDiff
      return a.title.localeCompare(b.title)
    })

    const shown = items.slice(0, limit)
    const uniqueNotes = [...new Set(notes)]
    if (shown.length === 0) {
      const msg =
        (query
          ? `No Marketplace extensions matched "${query}".`
          : 'No Marketplace extensions found.') +
        (uniqueNotes.length > 0 ? `\n${uniqueNotes.join('\n')}` : '')
      return reply(msg, { items: [], total: 0, notes: uniqueNotes })
    }

    const lines = shown.map((item) => {
      const flags = [
        item.kind,
        item.trust,
        item.riskSummary,
        item.installed ? 'installed' : 'not installed',
      ]
      return (
        `- [${item.id}] ${item.title} by ${item.publisher} (${flags.join(', ')})` +
        (item.summary ? `\n  ${item.summary}` : '') +
        (item.use ? `\n  When to use: when the reply ${item.use}` : '') +
        (item.columns?.length ? `\n  Columns: ${item.columns.join(' | ')}` : '') +
        (item.note ? `\n  Note: ${item.note}` : '')
      )
    })
    const header =
      `Found ${items.length} extension${items.length === 1 ? '' : 's'}` +
      (items.length > shown.length ? ` (showing ${shown.length})` : '') +
      ':'
    const text = [header, ...lines, ...uniqueNotes.map((n) => `Note: ${n}`)].join('\n')
    return reply(text, { items: shown, total: items.length, notes: uniqueNotes })
  }

  private async list(input: unknown): Promise<CallToolResult> {
    const o = fields(input, ['kind'])
    const kind = o.kind as ExtensionKind | undefined
    if (
      kind !== undefined &&
      kind !== 'plugin' &&
      kind !== 'skill' &&
      kind !== 'theme' &&
      kind !== 'bot-template' &&
      kind !== 'role' &&
      kind !== 'card'
    ) {
      throw new Refusal('kind must be one of plugin, skill, theme, bot-template, role, or card.')
    }

    const wantPlugins = kind === undefined || kind === 'plugin'
    const wantSkills = kind === undefined || kind === 'skill'
    const wantThemes = kind === undefined || kind === 'theme'
    const wantBotTemplates = kind === undefined || kind === 'bot-template'
    const wantRoles = kind === undefined || kind === 'role'
    const wantCards = kind === undefined || kind === 'card'

    const [rawPlugins, themeState, rawBotTemplates, rawBots, rawMarketRoles, rawCards] =
      await Promise.all([
        wantPlugins ? this.deps.listPlugins() : Promise.resolve([] as InstalledKettuPlugin[]),
        wantThemes
          ? this.deps
              .listThemes()
              .catch(() => ({ chosen: 'kettu', themes: [] as HostThemeSummary[] }))
          : Promise.resolve({ chosen: 'kettu', themes: [] as HostThemeSummary[] }),
        wantBotTemplates && this.deps.listBotTemplates
          ? this.deps.listBotTemplates().catch(() => [])
          : Promise.resolve([]),
        wantBotTemplates && this.deps.listBots
          ? this.deps.listBots().catch(() => [])
          : Promise.resolve([]),
        wantRoles && this.deps.listMarketRoles
          ? this.deps.listMarketRoles().catch(() => [])
          : Promise.resolve([]),
        wantCards
          ? kind === undefined
            ? this.deps.listCards().catch(() => [] as readonly InstalledCard[])
            : this.deps.listCards()
          : Promise.resolve([] as readonly InstalledCard[]),
      ])

    const plugins = rawPlugins.map((p) => {
      const needsSetup = missingSettings(p).map((s) => s.key)
      const source =
        p.source.kind === 'kettu'
          ? `kettu:${p.source.id}`
          : p.source.kind === 'github'
            ? p.source.url
            : p.source.path
      return {
        id: p.id,
        name: p.contents.name,
        title: p.contents.title,
        enabled: p.enabled,
        runtimeTier: pluginRuntimeTier(p.contents),
        source,
        origin: p.origin,
        status: pluginState(p),
        needsSetup,
        toolAgents: p.toolAgents ?? 'all',
        counts: {
          skills: p.contents.skills.length,
          servers: p.contents.servers.length,
          commands: p.contents.commands.length,
          roles: p.contents.roles.length,
          workflows: p.contents.workflows.length,
          themes: p.contents.themes.length,
          templates: p.contents.templates.length,
        },
        hasHeldUpdate: p.held !== null,
      }
    })

    const managedSkills = wantSkills
      ? this.deps.listSkills().map((s) => ({
          id: s.id,
          name: s.name,
          description: s.description,
          enabled: s.on,
          builtin: false,
          source: s.source,
          origin: s.origin,
          agents: s.agents,
        }))
      : []
    const builtinSkills = wantSkills
      ? this.deps.builtinSkills().map((b) => ({
          id: b.name,
          name: b.name,
          description: b.description,
          enabled: b.enabled,
          builtin: true,
          source: 'builtin' as const,
          origin: 'kettu',
          agents: 'all' as const,
          ...(b.disabledByGroup ? { disabledByGroup: true } : {}),
        }))
      : []
    const skills = [...managedSkills, ...builtinSkills]

    const themes = wantThemes
      ? themeState.themes.map((t) => ({
          id: t.id,
          name: t.name,
          active: t.active,
          source: t.source,
          ...(t.listingId ? { listingId: t.listingId } : {}),
          ...(t.pluginId ? { pluginId: t.pluginId } : {}),
        }))
      : []

    const sections: string[] = []
    if (wantPlugins) {
      if (plugins.length === 0) {
        sections.push('Plugins: none installed.')
      } else {
        sections.push(
          `Plugins (${plugins.length}):\n` +
            plugins
              .map((p) => {
                const details = [
                  p.enabled ? 'on' : 'off',
                  `Tier ${p.runtimeTier}`,
                  p.status,
                  `tools: ${this.formatAgents(p.toolAgents)}`,
                  p.hasHeldUpdate ? 'has held update' : null,
                  p.needsSetup.length > 0 ? `needs setup: ${p.needsSetup.join(', ')}` : null,
                ].filter(Boolean)
                return `- ${p.id} "${p.title}" (${p.name}): ${details.join('; ')}`
              })
              .join('\n'),
        )
      }
    }

    if (wantSkills) {
      if (skills.length === 0) {
        sections.push('Skills: none.')
      } else {
        sections.push(
          `Skills (${managedSkills.length} installed, ${builtinSkills.length} built-in):\n` +
            skills
              .map(
                (s) =>
                  `- ${s.id} "${s.name}": ${s.enabled ? 'on' : 'off'}; ${s.builtin ? 'built-in' : s.source}; for ${this.formatAgents(s.agents)}`,
              )
              .join('\n'),
        )
      }
    }

    if (wantThemes) {
      if (themes.length === 0) {
        sections.push('Themes: none.')
      } else {
        sections.push(
          `Themes (${themes.length}, active: ${themeState.chosen}):\n` +
            themes
              .map(
                (t) => `- ${t.id} "${t.name}": ${t.active ? 'active' : 'installed'}; ${t.source}`,
              )
              .join('\n'),
        )
      }
    }

    const tplFormatted = formatTemplateLists({
      wantBotTemplates,
      wantRoles,
      explicitKind: kind,
      rawBotTemplates,
      rawBots,
      rawMarketRoles,
    })
    const cardFormatted = formatCardList(wantCards, rawCards)
    sections.push(...tplFormatted.sections, ...cardFormatted.sections)

    const data: Record<string, unknown> = { ...tplFormatted.data }
    if (wantPlugins) data.plugins = plugins
    if (wantSkills) data.skills = skills
    if (wantThemes) data.themes = themes
    if (wantCards) data.cards = cardFormatted.cards
    return reply(sections.join('\n\n'), data)
  }

  private async planInstall(
    sessionId: string,
    input: unknown,
  ): Promise<Plan | { result: CallToolResult }> {
    const o = fields(input, ['kind', 'id', 'source', 'activate', 'agents', 'everyone'])
    const kind = o.kind
    if (
      kind !== 'plugin' &&
      kind !== 'skill' &&
      kind !== 'theme' &&
      kind !== 'bot-template' &&
      kind !== 'role' &&
      kind !== 'card'
    ) {
      throw new Refusal('kind must be one of plugin, skill, theme, bot-template, role, or card.')
    }
    const id = optionalText(o, 'id', ID_CHARS)
    const source = optionalText(o, 'source', SOURCE_CHARS)
    if ((id !== undefined) === (source !== undefined)) {
      throw new Refusal('Give either id or source, not both.')
    }
    if (o.activate !== undefined && kind !== 'theme') {
      throw new Refusal('activate is only valid when kind is theme.')
    }
    if (o.activate !== undefined && typeof o.activate !== 'boolean') {
      throw new Refusal('activate must be true or false.')
    }
    if (o.agents !== undefined && kind !== 'skill') {
      throw new Refusal('agents is only valid when kind is skill.')
    }

    if (kind === 'plugin') {
      return await this.planInstallPlugin(sessionId, id, source)
    }
    if (kind === 'skill') {
      return await this.planInstallSkill(sessionId, id, source, o.agents, o.everyone === true)
    }
    if (kind === 'bot-template') {
      return await planBotTemplateInstall(
        this.deps,
        id ? extractListingId(id) : null,
        id,
        source,
        (msg) => {
          throw new Refusal(msg)
        },
      )
    }
    if (kind === 'role') {
      return await planRoleInstall(
        this.deps,
        id ? extractListingId(id) : null,
        id,
        source,
        (msg) => {
          throw new Refusal(msg)
        },
      )
    }
    if (kind === 'card') {
      return await planInstallCard(
        {
          deps: this.deps,
          sessionId,
          passes: this.passes(sessionId),
          extractListingId,
          refuse: (message) => new Refusal(message),
        },
        id,
        source,
      )
    }
    return await planInstallTheme(
      {
        deps: this.deps,
        sessionId,
        passes: this.passes(sessionId),
        extractListingId,
        refuse: (message) => new Refusal(message),
      },
      id,
      source,
      o.activate === undefined ? true : o.activate,
    )
  }

  private async planInstallPlugin(
    sessionId: string,
    id: string | undefined,
    source: string | undefined,
  ): Promise<Plan> {
    let pluginSource: PluginSource
    let listingId: string | null = null
    let listingOfficial = false
    let listingHandle: string | null = null
    let listingSlug: string | null = null
    let listingVisibility: ListingVisibility | null = null

    if (id !== undefined) {
      const extracted = extractListingId(id)
      if (!extracted) {
        throw new Refusal(
          `Not a Kettu Marketplace plugin listing id: ${id}. Use search_marketplace to find its id, ` +
            'or pass a GitHub URL / local folder path in source.',
        )
      }
      const found = await this.deps.getListing(extracted)
      if (found.state !== 'listed') {
        throw new Refusal(
          found.state === 'taken-down'
            ? `Plugin listing ${extracted} has been taken down.`
            : `Plugin listing ${extracted} was not found on the Kettu Marketplace.`,
        )
      }
      if (found.listing.kind !== 'agent-plugin') {
        throw new Refusal(
          `Listing ${extracted} is a ${found.listing.kind}, not a plugin. Match kind to the listing.`,
        )
      }
      listingId = found.listing.id
      listingOfficial = found.listing.official
      listingHandle = found.listing.handle
      listingSlug = found.listing.slug
      listingVisibility = found.listing.visibility
      pluginSource = { kind: 'kettu', id: listingId }
    } else {
      const gh = githubSource(source!)
      if (!gh && /^https?:\/\//i.test(source!.trim())) {
        throw new Refusal('Enter a valid GitHub repository URL or a local folder path.')
      }
      pluginSource = gh ? { kind: 'github', url: source! } : { kind: 'local', path: source! }
    }

    const plan = await this.deps.inspectPlugin(pluginSource)
    // A folder is loaded again this way when what it asks for has grown, so the user sees it.
    const again = plan.replaces !== null && pluginSource.kind === 'local'
    if (plan.replaces !== null && !again) {
      this.deps.discardPlugin(plan.token)
      throw new Refusal(
        `Nothing was done: plugin "${plan.contents.title}" is already installed (id ${plan.replaces}). ` +
          `Use ${SWITCH_EXTENSION} to turn it on or configure its agents.`,
      )
    }
    if (plan.blocked !== null) {
      this.deps.discardPlugin(plan.token)
      throw new Refusal(`Plugin "${plan.contents.title}" cannot be installed: ${plan.blocked}`)
    }
    if (plan.recall) {
      this.deps.discardPlugin(plan.token)
      throw new Refusal(
        `Kettu recalled plugin "${plan.contents.title}": ${plan.recall.reason.en} ` +
          'Only the user can install it, from the Marketplace. Do not try another source for it.',
      )
    }

    const needed = plan.requires?.filter((item) => item.state === 'missing') ?? []
    if (needed.length > 0) {
      this.deps.discardPlugin(plan.token)
      throw new Refusal(
        `Nothing was done: plugin "${plan.contents.title}" needs ` +
          `${needed.map((item) => item.plugin).join(', ')}, which would be installed with it, each ` +
          'with permissions of its own. Install those first, or ask the user to install it from the ' +
          'Marketplace, which shows them together.',
      )
    }

    const { contents } = plan
    const isNative = contents.native === true
    const hasMcp = contents.servers.length > 0
    const hasScript = contents.script !== null
    const runtimeTier = pluginRuntimeTier(contents)
    const permissions = contents.permissions.map((permission) => ({
      permission,
      risk: permissionRisk(permission),
    }))
    const hasHighPerm = permissions.some((p) => p.risk === 'high')
    const hasElevatedPerm = permissions.some((p) => p.risk !== 'normal')
    const isExternal = pluginSource.kind !== 'kettu'
    const allowed = allowanceRows(contents.allows)

    const alwaysAsk = asksBeforeGetting({
      kind: 'plugin',
      source: pluginSource.kind,
      native: isNative,
      script: hasScript,
      mcp: hasMcp,
      allowances: allowed.length,
    })
    // The session's mode when the tool was called decides, even if it changes while a card waits.
    const approvesWorkflows = this.deps.gate?.(sessionId, 'workflow.approve') === 'allow'
    const canDirect = this.passes(sessionId) || (!alwaysAsk && this.deps.directAccess(sessionId))

    const trust: ExtensionTrust = isExternal
      ? 'external'
      : listingVisibility === 'private'
        ? 'private'
        : listingOfficial
          ? 'official'
          : 'community'
    const risk: ExtensionRiskLevel =
      isNative || hasMcp || hasHighPerm || isExternal || allowed.some((row) => row.high)
        ? 'high'
        : allowed.length > 0 || (hasScript && (!listingOfficial || hasElevatedPerm))
          ? 'caution'
          : 'low'
    const sourceLabel =
      pluginSource.kind === 'kettu'
        ? listingHandle && listingSlug
          ? `@${listingHandle}/${listingSlug}`
          : listingId!
        : pluginSource.kind === 'github'
          ? pluginSource.url
          : pluginSource.path

    const counts: NonNullable<ExtensionInstallPreview['counts']> = {}
    if (contents.skills.length) counts.skills = contents.skills.length
    if (contents.servers.length) counts.servers = contents.servers.length
    if (contents.commands.length) counts.commands = contents.commands.length
    if (contents.roles.length) counts.roles = contents.roles.length
    if (contents.workflows.length) counts.workflows = contents.workflows.length
    if (contents.themes.length) counts.themes = contents.themes.length
    if (contents.templates.length) counts.templates = contents.templates.length

    const preview: ExtensionInstallPreview = {
      kind: 'plugin',
      installedId: null,
      listingId,
      name: contents.name,
      title: contents.title,
      publisher: listingHandle ? `@${listingHandle}` : contents.author,
      trust,
      sourceKind: pluginSource.kind,
      sourceLabel,
      risk,
      runtimeTier,
      counts,
      ...(contents.servers.length > 0
        ? {
            servers: contents.servers.map((s) => ({
              name: s.name,
              type: s.type,
              runs: s.runs,
            })),
          }
        : {}),
      hasScript,
      ...(permissions.length > 0 ? { permissions } : {}),
      ...(contents.hooks ? { hasHooks: true } : {}),
      ...(allowed.length > 0 ? { allowedTools: allowed.map(allowanceText) } : {}),
    }

    let consumed = false
    return {
      ask: { action: 'install', install: preview, items: [] },
      what: `install plugin "${contents.title}"`,
      canDirect,
      discard: () => {
        if (!consumed) {
          consumed = true
          this.deps.discardPlugin(plan.token)
        }
      },
      apply: async (asked) => {
        consumed = true
        const installed = await this.deps.installPlugin(plan.token)
        const workflowIds = installed.kept.workflows
        const { approved: approvedWorkflows, held } =
          workflowIds.length > 0
            ? ((await this.deps.approvePluginWorkflows?.(
                { sessionId, direct: approvesWorkflows },
                workflowIds,
                installed.contents.version,
              )) ?? { approved: [], held: [] })
            : { approved: [], held: [] }
        const heldNote =
          held.length > 0
            ? ` Workflows with problems were not approved, and any version approved before stays in use: ${held.join('; ')}.`
            : ''
        const workflowNote =
          approvedWorkflows.length > 0
            ? ` Approved its workflows, as this session's mode lets it: ${approvedWorkflows.map((w) => `"${w.name}"`).join(', ')}.`
            : workflowIds.length > 0 && held.length === 0
              ? ' Its workflows wait for the user to approve them in Marketplace before they can run.'
              : ''
        const needsSetup = missingSettings(installed).map((s) => s.key)
        const settledPreview: ExtensionInstallPreview = {
          ...preview,
          installedId: installed.id,
        }
        const setupNote =
          needsSetup.length > 0
            ? ` Required settings still empty: ${needsSetup.join(', ')}. Direct the user to the plugin's page in Marketplace (or open_settings) to fill them in; never pass secrets through chat.`
            : ''
        const text =
          (again
            ? `Loaded plugin "${installed.contents.title}" (id ${installed.id}) from its folder again. ${RELOAD_PLUGIN} does so without a card while it asks for nothing more and adds or changes no skill, command, role or workflow.`
            : asked
              ? `Installed plugin "${installed.contents.title}" (id ${installed.id}).`
              : `Installed plugin "${installed.contents.title}" (id ${installed.id}); the user can undo this from the thread.`) +
          workflowNote +
          heldNote +
          setupNote
        return {
          text,
          data: {
            kind: 'plugin',
            id: installed.id,
            name: installed.contents.name,
            title: installed.contents.title,
            runtimeTier,
            needsSetup,
          },
          outcome: { kind: 'done', ...(needsSetup.length > 0 ? { needsSetup } : {}) },
          // Undo takes away what an install brought; a plugin that was here before stays.
          restore: again
            ? []
            : [
                {
                  kind: 'uninstall_plugin',
                  pluginId: installed.id,
                  installedAt: installed.updatedAt,
                },
              ],
          install: settledPreview,
        }
      },
    }
  }

  private async planInstallSkill(
    sessionId: string,
    id: string | undefined,
    source: string | undefined,
    rawAgents: unknown,
    everyone: boolean,
  ): Promise<Plan> {
    const bot = this.botTarget(sessionId, everyone)
    const agents = bot ? [] : this.agentsArg(rawAgents)
    const installed = this.deps.listSkills()

    let skillSource: SkillSource
    let discard: (() => void) | undefined
    let preview: ExtensionInstallPreview
    let alwaysAsk: boolean

    if (id !== undefined) {
      const cat = catalogSkillId(id)
      if (cat) {
        const existing = installed.find((s) => s.id === id)
        if (existing) return this.planKeptSkill(sessionId, bot, existing)
        const { catalog } = await this.deps.skillCatalog()
        const entry = catalog.find((item) => item.id === id)
        if (!entry) {
          throw new Refusal(
            `Skill "${id}" was not found in the built-in catalog. Use ${SEARCH_MARKETPLACE} to find its exact id.`,
          )
        }
        if (entry.blocked) {
          throw new Refusal(
            `Nothing was done: "${entry.name}" cannot be installed. ${entry.blocked}`,
          )
        }
        const conflict = installed.find((s) => s.name === entry.name)
        if (conflict) {
          throw new Refusal(
            `Nothing was done: a skill named "${entry.name}" is already installed (id ${conflict.id}).`,
          )
        }
        skillSource = { kind: 'catalog', id }
        const entryTrust: ExtensionTrust =
          entry.trust ?? (entry.official ? 'official' : 'community')
        const entryTools = entry.allowedTools ?? []
        alwaysAsk = asksBeforeGetting({
          kind: 'skill',
          source: 'catalog',
          trust: skillTrust(entry),
          allowedTools: entryTools.length,
        })
        preview = {
          kind: 'skill',
          installedId: null,
          listingId: id,
          name: entry.name,
          title: entry.name,
          publisher: entry.publisher,
          trust: entryTrust,
          sourceKind: 'catalog',
          sourceLabel: cat.repository,
          risk: alwaysAsk ? 'caution' : 'low',
          agents,
          ...(entryTools.length > 0 ? { allowedTools: entryTools } : {}),
        }
      } else {
        const listingId = extractListingId(id)
        if (!listingId) {
          throw new Refusal(
            `Not a valid skill catalog id or Marketplace listing id: ${id}. Use ${SEARCH_MARKETPLACE} ` +
              'or pass a GitHub URL / local folder path in source.',
          )
        }
        const expectedId = kettuId(listingId)
        const existing = installed.find((s) => s.id === expectedId)
        if (existing) return this.planKeptSkill(sessionId, bot, existing)
        const found = await this.deps.getListing(listingId)
        if (found.state !== 'listed') {
          throw new Refusal(
            found.state === 'taken-down'
              ? `Skill listing ${listingId} has been taken down.`
              : `Skill listing ${listingId} was not found on the Kettu Marketplace.`,
          )
        }
        if (found.listing.kind !== 'skill') {
          throw new Refusal(
            `Listing ${listingId} is a ${found.listing.kind}, not a skill. Match kind to the listing.`,
          )
        }
        skillSource = { kind: 'kettu', id: listingId }
        alwaysAsk = asksBeforeGetting({
          kind: 'skill',
          source: 'kettu',
          trust: skillTrust(found.listing),
          allowedTools: 0,
        })
        preview = {
          kind: 'skill',
          installedId: null,
          listingId,
          name: found.listing.slug,
          title: found.listing.name,
          publisher: `@${found.listing.handle}`,
          trust:
            found.listing.visibility === 'private'
              ? 'private'
              : found.listing.official
                ? 'official'
                : 'community',
          sourceKind: 'kettu',
          sourceLabel: `@${found.listing.handle}/${found.listing.slug}`,
          risk: alwaysAsk ? 'caution' : 'low',
          agents,
        }
      }
    } else {
      const gh = githubSource(source!)
      if (!gh && /^https?:\/\//i.test(source!.trim())) {
        throw new Refusal('Enter a valid GitHub repository URL or a local folder path.')
      }
      if (gh) {
        const expectedId = `github:${gh.owner}/${gh.repo}${gh.path ? `/${gh.path}` : ''}`
        const existing = installed.find((s) => s.id.toLowerCase() === expectedId.toLowerCase())
        if (existing) return this.planKeptSkill(sessionId, bot, existing)
        const fallbackName = gh.path.split('/').filter(Boolean).pop() ?? gh.repo
        skillSource = { kind: 'github', url: source! }
        alwaysAsk = true
        preview = {
          kind: 'skill',
          installedId: null,
          listingId: null,
          name: fallbackName,
          title: fallbackName,
          publisher: gh.owner,
          trust: 'external',
          sourceKind: 'github',
          sourceLabel: source!,
          risk: 'caution',
          agents,
        }
      } else {
        const localPreview = await this.deps.previewLocalSkill(source!)
        if (localPreview.unpackedFrom !== undefined) {
          discard = () => void this.deps.releaseLocalSkill(localPreview.path)
        }
        if (localPreview.needsName) {
          discard?.()
          throw new Refusal(
            `Nothing was done: neither the name "${localPreview.displayName ?? ''}" in the skill's ` +
              'SKILL.md nor its folder name can be made into a skill name of lowercase letters, ' +
              'digits and hyphens. Ask the user to add the folder in the Marketplace, which lets ' +
              'them type one.',
          )
        }
        if (localPreview.conflict) {
          discard?.()
          throw new Refusal(
            `Nothing was done: a skill named "${localPreview.name}" is already installed ` +
              `(id ${localPreview.conflict.id}). Use ${SWITCH_EXTENSION} to manage it.`,
          )
        }
        skillSource = { kind: 'local', path: localPreview.path }
        alwaysAsk = true
        preview = {
          kind: 'skill',
          installedId: null,
          listingId: null,
          name: localPreview.name,
          title: localPreview.displayName ?? localPreview.name,
          publisher: null,
          trust: 'external',
          sourceKind: 'local',
          sourceLabel: localPreview.unpackedFrom ?? localPreview.path,
          risk: 'caution',
          agents,
          ...(localPreview.allowedTools.length > 0
            ? { allowedTools: localPreview.allowedTools }
            : {}),
        }
      }
    }

    if (alwaysAsk && pluginOfCaller(sessionId) !== null) {
      discard?.()
      throw new Refusal(
        'Nothing was done: Kettu asks the user before it adds this skill, and a plugin has no ' +
          'session to ask them in. Only they add it, in the Marketplace.',
      )
    }
    const canDirect = this.passes(sessionId) || (!alwaysAsk && this.deps.directAccess(sessionId))
    return {
      ask: { action: 'install', install: preview, items: [], ...(bot ? { bot } : {}) },
      what: `install skill "${preview.title}"`,
      canDirect,
      ...(discard ? { discard } : {}),
      apply: async (asked) => {
        const added = await this.deps.addSkill(skillSource)
        const finalSkill: MarketSkill = {
          ...added,
          agents: agents === 'all' ? 'all' : [...agents],
          on: true,
        }
        await this.deps.putSkills([finalSkill])
        const own = bot && botToolOf('skill', finalSkill, this.writtenBy(sessionId, skillSource))
        if (bot && own) await this.deps.bots!.give(bot, own)
        const settledPreview: ExtensionInstallPreview = {
          ...preview,
          installedId: finalSkill.id,
          name: finalSkill.name,
          title:
            preview.sourceKind === 'kettu'
              ? preview.title
              : (finalSkill.displayName ?? finalSkill.name),
        }
        const text = own
          ? givenText(bot, own, false)
          : asked
            ? `Installed skill "${finalSkill.name}" (id ${finalSkill.id}) for ${this.formatAgents(finalSkill.agents)}.`
            : `Installed skill "${finalSkill.name}" (id ${finalSkill.id}) for ${this.formatAgents(finalSkill.agents)}; the user can undo this from the thread.`
        return {
          text,
          data: {
            kind: 'skill',
            id: finalSkill.id,
            name: finalSkill.name,
            agents: finalSkill.agents,
          },
          outcome: { kind: 'done' },
          // One for a Bot is undone by its entry's `bot`, which older clients do not know.
          restore: own
            ? []
            : [
                {
                  kind: 'uninstall_skill',
                  skillId: finalSkill.id,
                  skillName: finalSkill.name,
                  agents: finalSkill.agents,
                },
              ],
          install: settledPreview,
        }
      },
    }
  }

  private botTarget(sessionId: string, everyone: boolean): BotAddTarget | null {
    try {
      return this.deps.bots?.targetOf(sessionId, everyone) ?? null
    } catch (error) {
      throw new Refusal(`Nothing was done: ${(error as Error).message}.`)
    }
  }

  private writtenBy(sessionId: string, source: SkillSource): 'self' | undefined {
    const wrote = source.kind === 'local' && this.deps.wroteIn?.(sessionId, source.path)
    return wrote ? 'self' : undefined
  }

  /** A skill that is here already: a Bot's session puts it on the Bot's list, any other refuses. */
  private planKeptSkill(sessionId: string, bot: BotAddTarget | null, skill: MarketSkill): Plan {
    if (!bot) {
      throw new Refusal(
        `Nothing was done: skill "${skill.name}" is already installed (id ${skill.id}). ` +
          `Use ${SWITCH_EXTENSION} to turn it on or change its agents.`,
      )
    }
    const item = botToolOf('skill', skill, 'computer')
    if (this.deps.bots!.has(bot, item)) {
      throw new Refusal(`Nothing was done: ${bot.name} already has skill "${skill.name}".`)
    }
    const install: ExtensionInstallPreview = {
      kind: 'skill',
      installedId: skill.id,
      listingId: extractListingId(skill.id) ?? (catalogSkillId(skill.id) ? skill.id : null),
      name: skill.name,
      title: skill.displayName ?? skill.name,
      publisher: null,
      trust: 'community',
      sourceKind: skill.source === 'plugin' ? 'local' : skill.source,
      sourceLabel: skill.origin,
      risk: 'low',
      agents: [],
    }
    return {
      ask: { action: 'install', install, items: [], bot: { ...bot, had: true } },
      what: `give skill "${install.title}" to ${bot.name}`,
      canDirect: this.passes(sessionId) || this.deps.directAccess(sessionId),
      apply: async () => {
        await this.deps.bots!.give(bot, item)
        return {
          text: givenText(bot, item, true),
          data: { kind: 'skill', id: skill.id, name: skill.name, bot: bot.id },
          outcome: { kind: 'done' },
          restore: [],
        }
      },
    }
  }

  private async planSwitch(
    sessionId: string,
    input: unknown,
  ): Promise<Plan | { result: CallToolResult }> {
    const o = fields(input, ['changes'])
    if (!Array.isArray(o.changes) || o.changes.length === 0 || o.changes.length > MAX_SWITCHES) {
      throw new Refusal(`changes must be a list of 1 to ${MAX_SWITCHES} items.`)
    }

    const needsCards = o.changes.some((raw) =>
      Boolean(raw && typeof raw === 'object' && (raw as { kind?: unknown }).kind === 'card'),
    )
    const [plugins, themeState, marketRoles, cards] = await Promise.all([
      this.deps.listPlugins(),
      this.deps.listThemes().catch(() => ({ chosen: 'kettu', themes: [] as HostThemeSummary[] })),
      this.deps.listMarketRoles?.().catch(() => [] as InstalledMarketRole[]) ??
        Promise.resolve([] as InstalledMarketRole[]),
      needsCards ? this.deps.listCards() : Promise.resolve([] as readonly InstalledCard[]),
    ])
    const managedSkills = this.deps.listSkills()
    const builtinList = this.deps.builtinSkills()
    const disabledBuiltin = new Set(this.deps.disabledBuiltinSkills())

    type Op =
      | { kind: 'plugin_enabled'; plugin: InstalledKettuPlugin; to: boolean }
      | { kind: 'plugin_agents'; plugin: InstalledKettuPlugin; to: 'all' | AgentId[] }
      | { kind: 'skill_enabled'; skill: MarketSkill; to: boolean }
      | { kind: 'skill_agents'; skill: MarketSkill; to: 'all' | AgentId[] }
      | { kind: 'builtin_skill_enabled'; skill: BuiltinSkillInfo; to: boolean }
      | { kind: 'role_enabled'; role: InstalledMarketRole; to: boolean }
      | { kind: 'card_enabled'; card: InstalledCard; to: boolean }
      | {
          kind: 'theme_active'
          from: HostThemeSummary | null
          fromId: string
          to: HostThemeSummary
        }

    const ops: Op[] = []
    const items: ExtensionSwitchItem[] = []
    const seen = new Set<string>()
    let hasThemeSwitch = false

    for (const raw of o.changes) {
      const change = fields(raw, ['kind', 'id', 'enabled', 'agents', 'use'])
      const kind = change.kind
      if (
        kind !== 'plugin' &&
        kind !== 'skill' &&
        kind !== 'theme' &&
        kind !== 'role' &&
        kind !== 'card'
      ) {
        throw new Refusal('Each change kind must be plugin, skill, theme, role, or card.')
      }
      const id = requiredText(change, 'id', ID_CHARS)

      if (kind === 'role') {
        if (change.use !== undefined || change.agents !== undefined) {
          throw new Refusal('Role switches only accept { kind: "role", id, enabled }.')
        }
        if (typeof change.enabled !== 'boolean') {
          throw new Refusal(`Role change for "${id}" must specify enabled (true or false).`)
        }
        const listingId = extractListingId(id)
        const role =
          marketRoles.find((r) => r.id === id) ??
          (listingId
            ? marketRoles.find(
                (r) => r.source.kind === 'marketplace' && r.source.listingId === listingId,
              )
            : undefined) ??
          marketRoles.find((r) => r.slug === id)
        if (!role) {
          throw new Refusal(
            `There is no installed Marketplace role "${id}". Call ${LIST_EXTENSIONS} with kind "role" for installed ids.`,
          )
        }
        const dedup = `role:${role.id}:enabled`
        if (seen.has(dedup)) throw new Refusal(`Duplicate enabled change for role "${id}".`)
        seen.add(dedup)
        if (role.enabled !== change.enabled) {
          ops.push({ kind: 'role_enabled', role, to: change.enabled })
          items.push({
            kind: 'role',
            id: role.id,
            title: role.title,
            field: 'enabled',
            from: role.enabled,
            to: change.enabled,
          })
        }
        continue
      }

      if (kind === 'plugin') {
        if (change.use !== undefined) {
          throw new Refusal('use is only valid when kind is theme.')
        }
        if (change.enabled === undefined && change.agents === undefined) {
          throw new Refusal(`Plugin change for "${id}" must specify enabled and/or agents.`)
        }
        if (change.enabled !== undefined && typeof change.enabled !== 'boolean') {
          throw new Refusal('enabled must be true or false.')
        }
        const listingId = extractListingId(id)
        const plugin =
          plugins.find((p) => p.id === id) ??
          plugins.find(
            (p) => listingId !== null && p.source.kind === 'kettu' && p.source.id === listingId,
          ) ??
          plugins.find((p) => p.contents.name === id)
        if (!plugin) {
          throw new Refusal(
            `There is no installed plugin "${id}". Call ${LIST_EXTENSIONS} for installed ids.`,
          )
        }
        if (change.enabled !== undefined) {
          const dedup = `plugin:${plugin.id}:enabled`
          if (seen.has(dedup)) throw new Refusal(`Duplicate enabled change for plugin "${id}".`)
          seen.add(dedup)
          if (plugin.enabled !== change.enabled) {
            ops.push({ kind: 'plugin_enabled', plugin, to: change.enabled })
            items.push({
              kind: 'plugin',
              id: plugin.id,
              title: plugin.contents.title,
              field: 'enabled',
              from: plugin.enabled,
              to: change.enabled,
            })
          }
        }
        if (change.agents !== undefined) {
          const dedup = `plugin:${plugin.id}:agents`
          if (seen.has(dedup)) throw new Refusal(`Duplicate agents change for plugin "${id}".`)
          seen.add(dedup)
          const targetAgents = this.agentsArg(change.agents, true)
          const currentAgents = plugin.toolAgents ?? 'all'
          if (!agentsEqual(currentAgents, targetAgents)) {
            ops.push({ kind: 'plugin_agents', plugin, to: targetAgents })
            items.push({
              kind: 'plugin',
              id: plugin.id,
              title: plugin.contents.title,
              field: 'agents',
              from: this.formatAgents(currentAgents),
              to: this.formatAgents(targetAgents),
            })
          }
        }
        continue
      }

      if (kind === 'skill') {
        if (change.use !== undefined) {
          throw new Refusal('use is only valid when kind is theme.')
        }
        if (change.enabled === undefined && change.agents === undefined) {
          throw new Refusal(`Skill change for "${id}" must specify enabled and/or agents.`)
        }
        if (change.enabled !== undefined && typeof change.enabled !== 'boolean') {
          throw new Refusal('enabled must be true or false.')
        }
        const listingId = extractListingId(id)
        const managed =
          managedSkills.find((s) => s.id === id) ??
          (listingId ? managedSkills.find((s) => s.id === kettuId(listingId)) : undefined) ??
          managedSkills.find((s) => s.name === id)

        if (managed) {
          if (change.enabled !== undefined) {
            const dedup = `skill:${managed.id}:enabled`
            if (seen.has(dedup)) throw new Refusal(`Duplicate enabled change for skill "${id}".`)
            seen.add(dedup)
            if (managed.on !== change.enabled) {
              ops.push({ kind: 'skill_enabled', skill: managed, to: change.enabled })
              items.push({
                kind: 'skill',
                id: managed.id,
                title: managed.name,
                field: 'enabled',
                from: managed.on,
                to: change.enabled,
              })
            }
          }
          if (change.agents !== undefined) {
            const dedup = `skill:${managed.id}:agents`
            if (seen.has(dedup)) throw new Refusal(`Duplicate agents change for skill "${id}".`)
            seen.add(dedup)
            const targetAgents = this.agentsArg(change.agents, true)
            if (!agentsEqual(managed.agents, targetAgents)) {
              ops.push({ kind: 'skill_agents', skill: managed, to: targetAgents })
              items.push({
                kind: 'skill',
                id: managed.id,
                title: managed.name,
                field: 'agents',
                from: this.formatAgents(managed.agents),
                to: this.formatAgents(targetAgents),
              })
            }
          }
          continue
        }

        const builtin = builtinList.find((b) => b.name === id)
        if (builtin) {
          if (change.agents !== undefined) {
            throw new Refusal(
              `Built-in skill "${builtin.name}" applies to all agents; only enabled can be changed.`,
            )
          }
          if (builtin.disabledByGroup) {
            throw new Refusal(
              `Built-in skill "${builtin.name}" is disabled because its Kettu built-in MCP group is turned off.`,
            )
          }
          const dedup = `builtin_skill:${builtin.name}:enabled`
          if (seen.has(dedup)) throw new Refusal(`Duplicate enabled change for skill "${id}".`)
          seen.add(dedup)
          const currentEnabled = !disabledBuiltin.has(builtin.name)
          if (currentEnabled !== change.enabled!) {
            ops.push({ kind: 'builtin_skill_enabled', skill: builtin, to: change.enabled! })
            items.push({
              kind: 'skill',
              id: builtin.name,
              title: builtin.name,
              field: 'enabled',
              from: currentEnabled,
              to: change.enabled!,
            })
          }
          continue
        }

        throw new Refusal(
          `There is no installed skill "${id}". Call ${LIST_EXTENSIONS} for installed ids.`,
        )
      }

      if (kind === 'card') {
        const resolved = resolveCardSwitch(
          cards,
          id,
          change,
          seen,
          extractListingId,
          (message) => new Refusal(message),
        )
        if (resolved) {
          ops.push(resolved.op)
          items.push(resolved.item)
        }
        continue
      }

      // kind === 'theme'
      const resolvedTheme = resolveThemeSwitch(
        themeState,
        id,
        change,
        hasThemeSwitch,
        extractListingId,
        (message) => new Refusal(message),
      )
      hasThemeSwitch = true
      if (resolvedTheme) {
        ops.push(resolvedTheme.op)
        items.push(resolvedTheme.item)
      }
    }

    if (ops.length === 0) {
      return {
        result: reply('Nothing changed: all requested extensions are already in that state.', {
          changed: false,
        }),
      }
    }

    const canDirect = this.passes(sessionId) || this.deps.directAccess(sessionId)
    return {
      ask: { action: 'switch', install: null, items },
      what:
        items.length === 1
          ? `update ${items[0]!.kind} "${items[0]!.title}"`
          : `apply ${items.length} extension changes`,
      canDirect,
      apply: async (asked) => {
        const hasPluginOp = ops.some(
          (op) => op.kind === 'plugin_enabled' || op.kind === 'plugin_agents',
        )
        const hasSkillOp = ops.some(
          (op) => op.kind === 'skill_enabled' || op.kind === 'skill_agents',
        )
        const hasThemeOp = ops.some((op) => op.kind === 'theme_active')
        const hasRoleOp = ops.some((op) => op.kind === 'role_enabled')
        const hasCardOp = ops.some((op) => op.kind === 'card_enabled')

        const livePlugins = hasPluginOp
          ? new Map((await this.deps.listPlugins()).map((p) => [p.id, p]))
          : new Map<string, InstalledKettuPlugin>()
        const liveSkills = hasSkillOp
          ? new Map(this.deps.listSkills().map((s) => [s.id, s]))
          : new Map<string, MarketSkill>()
        const liveThemes = hasThemeOp ? await this.deps.listThemes() : null
        const liveRoles = hasRoleOp
          ? new Map(((await this.deps.listMarketRoles?.()) ?? []).map((r) => [r.id, r]))
          : new Map<string, InstalledMarketRole>()
        const liveCards = hasCardOp
          ? new Map((await this.deps.listCards()).map((c) => [c.ref, c]))
          : new Map<string, InstalledCard>()

        for (const op of ops) {
          if (op.kind === 'plugin_enabled' || op.kind === 'plugin_agents') {
            if (!livePlugins.has(op.plugin.id)) {
              throw new Error(`Plugin "${op.plugin.contents.title}" is no longer installed.`)
            }
          } else if (op.kind === 'skill_enabled' || op.kind === 'skill_agents') {
            if (!liveSkills.has(op.skill.id)) {
              throw new Error(`Skill "${op.skill.name}" is no longer installed.`)
            }
          } else if (op.kind === 'role_enabled') {
            if (!liveRoles.has(op.role.id)) {
              throw new Error(`Role "${op.role.title}" is no longer installed.`)
            }
          } else if (op.kind === 'theme_active') {
            if (!liveThemes!.themes.some((t) => t.id === op.to.id)) {
              throw new Error(`Theme "${op.to.name}" is no longer installed.`)
            }
          } else if (op.kind === 'card_enabled') {
            if (!liveCards.has(op.card.ref)) {
              throw new Error(`Card "${op.card.name}" is no longer installed.`)
            }
          }
        }

        interface AppliedStep {
          restores: ExtensionRestore[]
          summary: string
          undo(): Promise<void>
        }

        const restore: ExtensionRestore[] = []
        const applied: AppliedStep[] = []
        const appliedItems: ExtensionSwitchItem[] = []
        const appliedHeldNotes: string[] = []
        const skillOps: Extract<Op, { kind: 'skill_enabled' | 'skill_agents' }>[] = []
        const builtinOps: Extract<Op, { kind: 'builtin_skill_enabled' }>[] = []

        try {
          for (const op of ops) {
            switch (op.kind) {
              case 'plugin_enabled': {
                const live = livePlugins.get(op.plugin.id)!
                const prev = live.enabled
                if (prev === op.to) break
                await this.deps.setPluginEnabled(live.id, op.to)
                const entry: ExtensionRestore = {
                  kind: 'plugin_enabled',
                  pluginId: live.id,
                  from: prev,
                  to: op.to,
                }
                restore.push(entry)
                appliedItems.push({
                  kind: 'plugin',
                  id: live.id,
                  title: live.contents.title,
                  field: 'enabled',
                  from: prev,
                  to: op.to,
                })
                if (op.to && live.held !== null) {
                  appliedHeldNotes.push(
                    `"${live.contents.title}" has a held permission update waiting in Marketplace; only the approved version was enabled.`,
                  )
                }
                applied.push({
                  restores: [entry],
                  summary: `${op.to ? 'enabled' : 'disabled'} plugin "${live.contents.title}"`,
                  undo: async () => {
                    await this.deps.setPluginEnabled(live.id, prev)
                  },
                })
                break
              }
              case 'plugin_agents': {
                const live = livePlugins.get(op.plugin.id)!
                const rawPrev = live.toolAgents ?? 'all'
                const prev: 'all' | AgentId[] = rawPrev === 'all' ? 'all' : [...rawPrev]
                if (agentsEqual(prev, op.to)) break
                await this.deps.setPluginToolAgents(live.id, op.to)
                const entry: ExtensionRestore = {
                  kind: 'plugin_agents',
                  pluginId: live.id,
                  from: prev,
                  to: op.to,
                }
                restore.push(entry)
                appliedItems.push({
                  kind: 'plugin',
                  id: live.id,
                  title: live.contents.title,
                  field: 'agents',
                  from: this.formatAgents(prev),
                  to: this.formatAgents(op.to),
                })
                applied.push({
                  restores: [entry],
                  summary: `updated plugin "${live.contents.title}" agents`,
                  undo: async () => {
                    await this.deps.setPluginToolAgents(live.id, prev)
                  },
                })
                break
              }
              case 'skill_enabled':
              case 'skill_agents':
                skillOps.push(op)
                break
              case 'builtin_skill_enabled':
                builtinOps.push(op)
                break
              case 'role_enabled': {
                const live = liveRoles.get(op.role.id)!
                const prev = live.enabled
                if (prev === op.to) break
                await this.deps.setMarketRoleEnabled?.(live.id, op.to)
                const entry: ExtensionRestore = {
                  kind: 'role_enabled',
                  roleId: live.id,
                  from: prev,
                  to: op.to,
                }
                restore.push(entry)
                appliedItems.push({
                  kind: 'role',
                  id: live.id,
                  title: live.title,
                  field: 'enabled',
                  from: prev,
                  to: op.to,
                })
                applied.push({
                  restores: [entry],
                  summary: `${op.to ? 'enabled' : 'disabled'} role "${live.title}"`,
                  undo: async () => {
                    await this.deps.setMarketRoleEnabled?.(live.id, prev)
                  },
                })
                break
              }
              case 'theme_active': {
                const prev = liveThemes!.chosen
                if (prev === op.to.id) break
                const prevTheme = liveThemes!.themes.find((t) => t.id === prev) ?? null
                const targetTheme = liveThemes!.themes.find((t) => t.id === op.to.id) ?? op.to
                await this.deps.setActiveTheme(targetTheme.id)
                const entry: ExtensionRestore = {
                  kind: 'theme_active',
                  from: prev,
                  to: targetTheme.id,
                }
                restore.push(entry)
                appliedItems.push({
                  kind: 'theme',
                  id: targetTheme.id,
                  title: targetTheme.name,
                  field: 'theme',
                  from: prevTheme?.name ?? prev,
                  to: targetTheme.name,
                })
                applied.push({
                  restores: [entry],
                  summary: `switched theme to "${targetTheme.name}"`,
                  undo: async () => {
                    await this.deps.setActiveTheme(prev)
                  },
                })
                break
              }
              case 'card_enabled': {
                const switched = await applyCardSwitch(
                  this.deps,
                  liveCards.get(op.card.ref)!,
                  op.to,
                )
                if (!switched) break
                restore.push(switched.entry)
                appliedItems.push(switched.item)
                applied.push(switched.step)
                break
              }
            }
          }

          if (skillOps.length > 0) {
            // Re-read managed skills right before patching so edits made while confirmation was
            // open or while earlier async plugin/theme steps ran are preserved intact.
            const currentSkills = new Map(this.deps.listSkills().map((s) => [s.id, s]))
            for (const op of skillOps) {
              if (!currentSkills.has(op.skill.id)) {
                throw new Error(`Skill "${op.skill.name}" is no longer installed.`)
              }
            }
            const skillUpdates = new Map<string, MarketSkill>()
            const skillRestores: Extract<
              ExtensionRestore,
              { kind: 'skill_enabled' | 'skill_agents' }
            >[] = []
            const skillSummaries: string[] = []
            for (const op of skillOps) {
              const live = currentSkills.get(op.skill.id)!
              if (op.kind === 'skill_enabled') {
                if (live.on === op.to) continue
                const base = skillUpdates.get(live.id) ?? live
                skillUpdates.set(live.id, { ...base, on: op.to })
                skillRestores.push({
                  kind: 'skill_enabled',
                  skillId: live.id,
                  from: live.on,
                  to: op.to,
                })
                appliedItems.push({
                  kind: 'skill',
                  id: live.id,
                  title: live.name,
                  field: 'enabled',
                  from: live.on,
                  to: op.to,
                })
                skillSummaries.push(`${op.to ? 'enabled' : 'disabled'} skill "${live.name}"`)
              } else {
                if (agentsEqual(live.agents, op.to)) continue
                const base = skillUpdates.get(live.id) ?? live
                skillUpdates.set(live.id, {
                  ...base,
                  agents: op.to === 'all' ? 'all' : [...op.to],
                })
                skillRestores.push({
                  kind: 'skill_agents',
                  skillId: live.id,
                  from: live.agents === 'all' ? 'all' : [...live.agents],
                  to: op.to,
                })
                appliedItems.push({
                  kind: 'skill',
                  id: live.id,
                  title: live.name,
                  field: 'agents',
                  from: this.formatAgents(live.agents),
                  to: this.formatAgents(op.to),
                })
                skillSummaries.push(`updated skill "${live.name}" agents`)
              }
            }
            if (skillUpdates.size > 0) {
              await this.deps.putSkills([...skillUpdates.values()])
              restore.push(...skillRestores)
              applied.push({
                restores: skillRestores,
                summary: skillSummaries.join('; '),
                undo: async () => {
                  const latest = new Map(this.deps.listSkills().map((s) => [s.id, s]))
                  const rollbackUpdates = new Map<string, MarketSkill>()
                  for (const entry of skillRestores) {
                    const existing = rollbackUpdates.get(entry.skillId) ?? latest.get(entry.skillId)
                    if (!existing) continue
                    if (entry.kind === 'skill_enabled') {
                      rollbackUpdates.set(entry.skillId, { ...existing, on: entry.from })
                    } else {
                      rollbackUpdates.set(entry.skillId, {
                        ...existing,
                        agents: entry.from === 'all' ? 'all' : [...entry.from],
                      })
                    }
                  }
                  if (rollbackUpdates.size > 0) {
                    await this.deps.putSkills([...rollbackUpdates.values()])
                  }
                },
              })
            }
          }

          if (builtinOps.length > 0) {
            const currentDisabledBuiltin = new Set(this.deps.disabledBuiltinSkills())
            const nextDisabledBuiltin = new Set(currentDisabledBuiltin)
            const builtinRestores: Extract<ExtensionRestore, { kind: 'builtin_skill_enabled' }>[] =
              []
            const builtinSummaries: string[] = []
            for (const op of builtinOps) {
              const currentEnabled = !currentDisabledBuiltin.has(op.skill.name)
              if (currentEnabled === op.to) continue
              if (op.to) nextDisabledBuiltin.delete(op.skill.name)
              else nextDisabledBuiltin.add(op.skill.name)
              builtinRestores.push({
                kind: 'builtin_skill_enabled',
                skillName: op.skill.name,
                from: currentEnabled,
                to: op.to,
              })
              appliedItems.push({
                kind: 'skill',
                id: op.skill.name,
                title: op.skill.name,
                field: 'enabled',
                from: currentEnabled,
                to: op.to,
              })
              builtinSummaries.push(
                `${op.to ? 'enabled' : 'disabled'} built-in skill "${op.skill.name}"`,
              )
            }
            if (builtinRestores.length > 0) {
              await this.deps.setDisabledBuiltinSkills([...nextDisabledBuiltin].sort())
              restore.push(...builtinRestores)
              applied.push({
                restores: builtinRestores,
                summary: builtinSummaries.join('; '),
                undo: async () => {
                  const latestDisabled = new Set(this.deps.disabledBuiltinSkills())
                  for (const entry of builtinRestores) {
                    if (entry.from) latestDisabled.delete(entry.skillName)
                    else latestDisabled.add(entry.skillName)
                  }
                  await this.deps.setDisabledBuiltinSkills([...latestDisabled].sort())
                },
              })
            }
          }
        } catch (error) {
          if (applied.length === 0) throw error
          const rollbackErrors: string[] = []
          const remaining: AppliedStep[] = []
          for (let i = applied.length - 1; i >= 0; i--) {
            const step = applied[i]!
            try {
              await step.undo()
            } catch (rollbackError) {
              remaining.unshift(step)
              const detail =
                rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
              rollbackErrors.push(`${step.summary} (${detail})`)
            }
          }
          if (rollbackErrors.length === 0) throw error
          const cause = error instanceof Error ? error.message : String(error)
          throw new PartialApplyError(
            `Partially applied extension changes before failing (${cause}); rollback failed for: ${rollbackErrors.join('; ')}.`,
            remaining.flatMap((step) => step.restores),
          )
        }

        if (appliedItems.length === 0) {
          return {
            text: 'Nothing changed: all requested extensions are already in that state.',
            data: { changed: false, items: [] },
            outcome: { kind: 'done' },
            restore: [],
          }
        }

        const summary = appliedItems
          .map((item) =>
            item.field === 'theme'
              ? `Switched theme from "${item.from}" to "${item.to}"`
              : item.field === 'enabled'
                ? `${item.to ? 'Enabled' : 'Disabled'} ${item.kind} "${item.title}"`
                : `Updated ${item.kind} "${item.title}" agents: ${item.from} -> ${item.to}`,
          )
          .join('; ')
        const noteSuffix = appliedHeldNotes.length > 0 ? ` Note: ${appliedHeldNotes.join(' ')}` : ''
        const cardItems = appliedItems.filter((item) => item.kind === 'card')
        const enabledCards = cardItems.filter((item) => item.to === true)
        const disabledCards = cardItems.filter((item) => item.to === false)
        const cardNote =
          cardItems.length === 0
            ? ''
            : enabledCards.length > 0 && disabledCards.length === 0
              ? ` Sessions started from now on know ${enabledCards.length === 1 ? 'this card' : 'these cards'}.`
              : disabledCards.length > 0 && enabledCards.length === 0
                ? ` Sessions started from now on will not use ${disabledCards.length === 1 ? 'this card' : 'these cards'}.`
                : ' Sessions started from now on will use the updated card list.'
        const text =
          (asked ? `${summary}.` : `${summary}; the user can undo this from the thread.`) +
          cardNote +
          noteSuffix
        return {
          text,
          data: { changed: true, items: appliedItems },
          outcome: { kind: 'done' },
          restore,
        }
      },
    }
  }

  private async open(sessionId: string, key: string, plan: Plan): Promise<CallToolResult> {
    const waiting = this.deps.ask(sessionId, plan.ask)
    if (!waiting) {
      plan.discard?.()
      return failed('This session has no thread where the user can confirm extension changes.')
    }
    const job: CardJob = {
      key,
      action: plan.ask.action,
      what: plan.what,
      confirmed: false,
      result: this.run(sessionId, waiting.entryId, waiting.answer, plan, () => {
        job.confirmed = true
      }),
    }
    const list = this.jobs.get(sessionId) ?? []
    list.push(job)
    this.jobs.set(sessionId, list)
    void job.result.finally(() => {
      const current = this.jobs.get(sessionId)
      if (!current) return
      const next = current.filter((item) => item !== job)
      if (next.length === 0) this.jobs.delete(sessionId)
      else this.jobs.set(sessionId, next)
    })
    return await this.follow(sessionId, job, Date.now() + CONTROL_WAIT_MS)
  }

  private async run(
    sessionId: string,
    entryId: string,
    answer: Promise<ExtensionAnswer>,
    plan: Plan,
    onConfirmed: () => void,
  ): Promise<CallToolResult> {
    const given = await answer
    if (given.decision !== 'confirm') {
      plan.discard?.()
      const reason =
        given.decision === 'decline'
          ? 'The user declined.'
          : given.decision === 'expired'
            ? 'The user did not answer in time.'
            : 'The turn ended before the user answered.'
      return reply(
        `${reason} Nothing was done (${plan.what}). Do not ask again unless the user asks.`,
        { done: false, decision: given.decision },
      )
    }
    onConfirmed()
    try {
      const done = await plan.apply(true)
      this.deps.settle(
        sessionId,
        entryId,
        done.outcome,
        done.restore.length > 0 ? done.restore : undefined,
        done.install,
      )
      return reply(done.text, { done: true, ...done.data })
    } catch (error) {
      plan.discard?.()
      if (error instanceof PartialApplyError) {
        this.deps.settle(
          sessionId,
          entryId,
          { kind: 'failed', message: error.message },
          error.remainingRestore.length > 0 ? error.remainingRestore : undefined,
        )
        return failed(error.message)
      }
      const message = (error as Error).message
      this.deps.settle(sessionId, entryId, { kind: 'failed', message })
      return failed(`Nothing was done: ${message}`)
    }
  }

  private async follow(
    _sessionId: string,
    job: CardJob,
    deadline: number,
  ): Promise<CallToolResult> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()))
    })
    try {
      const settled = await Promise.race([job.result, late])
      if (settled !== null) return settled
      const toolName = job.action === 'install' ? INSTALL_EXTENSION : SWITCH_EXTENSION
      return reply(
        job.confirmed
          ? `Still applying (${job.what}). Call ${toolName} again with the same arguments for the outcome.`
          : `The user has not answered the card yet (${job.what}). Call ${toolName} again with the same arguments to keep waiting on the same card.`,
        { waiting: true, confirmed: job.confirmed },
      )
    } finally {
      clearTimeout(timer)
    }
  }
}
