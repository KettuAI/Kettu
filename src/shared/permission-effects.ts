// What a permission choice lets an agent do, as codes the interface words: which files it can
// change, whether it runs commands and uses the network, and when it asks. This only describes the
// rules; `permission-modes.ts`, `bot-grants.ts` and `routines.ts` hold them. Whatever Kettu neither
// enforces nor knows for sure is `agent`, "decided by the agent", never a guess.

import { harnessOf, isFullAccessMode, type HarnessId } from './agents'
import { BOT_GATED_HARNESSES, type BotGrantLevel } from './bots'
import { hostIsSince } from './project-menu'
import {
  botRoutineLevel,
  scopeLevelOf,
  scopeOfLevel,
  workflowPermissionOfGrantLevel,
} from './bot-grants'
import {
  isRankedHarness,
  resolveWorkflowStepPermission,
  type WorkflowPermissionMode,
} from './permission-modes'
import { askingModeForScope, type PermissionScope } from './routines'
import type { InstalledKettuPlugin } from './plugins'
import type { AgentId, ConfigOption } from './thread'

/** Which files the agent can change. */
export const FILES_EFFECTS = [
  'readOnly', // none until the user approves going further
  'plan', // none: it only plans
  'approval', // each after the user approves it
  'thisFolder', // the session's folder
  'folder', // that and the project's other folders
  'folderTemp', // those and the temporary folders
  'edits', // edits without asking, in the folders the agent allows
  'any', // every file on the computer
  'agent',
] as const
export type FilesEffect = (typeof FILES_EFFECTS)[number]

/** Which commands the agent runs. */
export const COMMANDS_EFFECTS = [
  'none',
  'approval',
  'approvalMost', // after approval, but for those the agent treats as safe
  'sandboxRead', // in a sandbox that changes no files
  'sandboxFolder', // in a sandbox that changes only the files above
  'judged', // those Kettu judges safe, outside a sandbox
  'unsandboxed', // any, and one can change what the files line does not name
  'any',
  'agent',
] as const
export type CommandsEffect = (typeof COMMANDS_EFFECTS)[number]

/** How the agent reaches the network. */
export const NETWORK_EFFECTS = [
  'none',
  'approval',
  'pages', // reads web pages without asking
  'judged', // reads the web pages Kettu judges safe
  'commands', // through commands without asking; web pages after approval
  'sandbox', // commands after approval; the agent's own web search is up to it
  'any',
  'agent',
] as const
export type NetworkEffect = (typeof NETWORK_EFFECTS)[number]

/** When the agent asks the user. */
export const ASKS_EFFECTS = [
  'never',
  'each', // before each change and command
  'beyond', // only to go beyond what the other lines name
  'commandsBeyond', // before commands, and to go beyond
  'commands',
  'commandsDeletes', // before commands, deletes and moves
  'risky',
  'plan', // when its plan is ready
  'reviewer', // a reviewer model decides on going beyond, and may ask
  'agent',
] as const
export type AsksEffect = (typeof ASKS_EFFECTS)[number]

export interface PermissionEffect {
  files: FilesEffect
  commands: CommandsEffect
  network: NetworkEffect
  asks: AsksEffect
  /** Whether what the agent's own settings allow is not asked for. */
  ownRules?: true
  /** Whether Kettu also lets a Bot's session change the folders the Bot may write to. */
  botFolders?: true
}

/** The effects that wait for a yes, which a plugin's rules may give in place of the user. */
export const PLUGIN_APPROVED = {
  files: ['readOnly', 'approval'],
  commands: ['approval', 'approvalMost'],
  network: ['approval', 'commands', 'sandbox'],
} as const satisfies {
  files: readonly FilesEffect[]
  commands: readonly CommandsEffect[]
  network: readonly NetworkEffect[]
}

type PluginApproved = typeof PLUGIN_APPROVED
type Line = keyof PluginApproved
type EffectText<L extends Line> =
  `${L}.${PermissionEffect[L]}` | `pluginApproval.${L}.${PluginApproved[L][number]}`

/**
 * The text of one line of an explanation, in the `permissions` catalog. `plugins` is whether a
 * plugin's rules may approve in the user's place.
 */
export function effectText<L extends Line>(
  line: L,
  effect: PermissionEffect,
  plugins: boolean,
): EffectText<L> {
  const code = effect[line]
  const waits = (PLUGIN_APPROVED[line] as readonly string[]).includes(code)
  return (plugins && waits ? `pluginApproval.${line}.${code}` : `${line}.${code}`) as EffectText<L>
}

/**
 * Whether the user let the rules of one of a host's plugins approve for them. It holds only in the
 * user's own sessions: a Bot's, a routine's and a workflow step's requests go to no plugin.
 */
export function pluginsApprove(
  plugins: readonly Pick<InstalledKettuPlugin, 'enabled' | 'contents' | 'controls'>[],
): boolean {
  return plugins.some(
    ({ enabled, contents, controls }) =>
      enabled && contents.permissions.includes('requests.decide') && controls?.approves === true,
  )
}

const FULL: PermissionEffect = { files: 'any', commands: 'any', network: 'any', asks: 'never' }
const AGENT: PermissionEffect = {
  files: 'agent',
  commands: 'agent',
  network: 'agent',
  asks: 'agent',
}
const PLAN: PermissionEffect = { ...AGENT, files: 'plan', asks: 'plan' }

const FOLDER_FILES: readonly FilesEffect[] = ['thisFolder', 'folder', 'folderTemp', 'edits']

/** The same for a Bot's session, which may also change the folders the Bot may write to. */
export function forBot(effect: PermissionEffect): PermissionEffect {
  return FOLDER_FILES.includes(effect.files) ? { ...effect, botFolders: true } : effect
}

/** Whether the agent decides on everything, which one line then says. */
export function isAgentDecided(effect: PermissionEffect): boolean {
  return (
    effect.files === 'agent' &&
    effect.commands === 'agent' &&
    effect.network === 'agent' &&
    effect.asks === 'agent'
  )
}

/**
 * Every permission mode Kettu offers for a harness itself. A harness left out brings its own modes,
 * which Kettu passes on without knowing what they do. The tests check each list against the menu.
 */
const MODE_EFFECTS: Partial<Record<HarnessId, Readonly<Record<string, PermissionEffect>>>> = {
  'claude-code': {
    default: {
      files: 'approval',
      commands: 'approvalMost',
      network: 'agent',
      asks: 'each',
      ownRules: true,
    },
    acceptEdits: {
      files: 'folder',
      commands: 'approvalMost',
      network: 'agent',
      asks: 'commandsBeyond',
      ownRules: true,
    },
    plan: PLAN,
    auto: AGENT,
    dontAsk: AGENT,
    bypassPermissions: FULL,
  },
  codex: {
    'read-only': {
      files: 'readOnly',
      commands: 'sandboxRead',
      network: 'sandbox',
      asks: 'beyond',
      ownRules: true,
    },
    'workspace-write': {
      files: 'folderTemp',
      commands: 'sandboxFolder',
      network: 'sandbox',
      asks: 'beyond',
      ownRules: true,
    },
    agent: {
      files: 'folderTemp',
      commands: 'sandboxFolder',
      network: 'agent',
      asks: 'reviewer',
      ownRules: true,
    },
    'danger-full-access-ask': { files: 'any', commands: 'any', network: 'any', asks: 'agent' },
    'agent-full-access': FULL,
  },
  deepseek: {
    plan: PLAN,
    'read-only': { files: 'readOnly', commands: 'agent', network: 'agent', asks: 'beyond' },
    'workspace-write': { files: 'folder', commands: 'agent', network: 'agent', asks: 'beyond' },
    'danger-full-access': FULL,
  },
  antigravity: {
    default: {
      files: 'approval',
      commands: 'approval',
      network: 'approval',
      asks: 'each',
      ownRules: true,
    },
    'accept-edits': {
      files: 'folder',
      commands: 'approval',
      network: 'agent',
      asks: 'commandsBeyond',
      ownRules: true,
    },
    auto: {
      files: 'folderTemp',
      commands: 'judged',
      network: 'judged',
      asks: 'risky',
      ownRules: true,
    },
    plan: PLAN,
    'dangerously-skip-permissions': FULL,
  },
  grok: {
    default: {
      files: 'approval',
      commands: 'approval',
      network: 'agent',
      asks: 'each',
      ownRules: true,
    },
    auto: AGENT,
    plan: PLAN,
    bypassPermissions: FULL,
  },
  pi: {
    default: { files: 'approval', commands: 'approval', network: 'approval', asks: 'each' },
    'accept-edits': {
      files: 'folderTemp',
      commands: 'approval',
      network: 'approval',
      asks: 'commandsBeyond',
    },
    auto: { files: 'folderTemp', commands: 'judged', network: 'judged', asks: 'risky' },
    plan: { files: 'plan', commands: 'none', network: 'none', asks: 'plan' },
    'full-access': FULL,
  },
  omp: {
    default: {
      files: 'agent',
      commands: 'approval',
      network: 'agent',
      asks: 'commandsDeletes',
      ownRules: true,
    },
    auto: { files: 'agent', commands: 'judged', network: 'agent', asks: 'risky', ownRules: true },
    plan: PLAN,
    'full-access': FULL,
  },
  zcode: {
    build: {
      files: 'approval',
      commands: 'approvalMost',
      network: 'approval',
      asks: 'each',
      ownRules: true,
    },
    edit: {
      files: 'edits',
      commands: 'approvalMost',
      network: 'approval',
      asks: 'commands',
      ownRules: true,
    },
    plan: PLAN,
    guarded: AGENT,
    yolo: FULL,
  },
  cline: {
    plan: { files: 'plan', commands: 'approval', network: 'pages', asks: 'commands' },
    act: { files: 'approval', commands: 'approval', network: 'pages', asks: 'each' },
  },
  opencode: { build: AGENT, plan: PLAN },
}

/** Cline's switch that approves every tool, beside its mode. */
const CLINE_AUTO_APPROVE = 'auto_approve'

/** The harnesses whose modes Kettu words itself. */
export const DESCRIBED_HARNESSES = Object.keys(MODE_EFFECTS) as readonly HarnessId[]

/** Whether a mode has an explanation of its own; false for a mode the agent brought itself. */
export function describesMode(harness: HarnessId, mode: string): boolean {
  const modes = MODE_EFFECTS[harness]
  return modes !== undefined && Object.hasOwn(modes, mode)
}

/** What an agent may do in one of its permission modes, with the session's other options. */
export function modeEffect(
  agentId: AgentId,
  mode: string,
  config: readonly ConfigOption[] = [],
): PermissionEffect {
  // Kettu itself approves every request in these, whatever the agent.
  if (isFullAccessMode(mode)) return FULL
  const harness = harnessOf(agentId)
  if (!describesMode(harness, mode)) return AGENT
  const effect = MODE_EFFECTS[harness]![mode]!
  if (harness === 'cline') {
    const auto = config.find((option) => option.id === CLINE_AUTO_APPROVE)?.value
    if (auto === undefined) return AGENT
    if (auto === true) {
      return mode === 'act'
        ? FULL
        : { files: 'plan', commands: 'any', network: 'any', asks: 'never' }
    }
  }
  return effect
}

/** What a session may do while Kettu answers the agent's requests within a scope. */
export function scopeEffect(agentId: AgentId, scope: PermissionScope): PermissionEffect {
  const { level, web } = scope
  switch (harnessOf(agentId)) {
    // These ask for each action in their asking mode, so the scope is what holds.
    case 'claude-code':
    case 'antigravity':
    case 'grok':
    case 'pi': {
      const ownRules = harnessOf(agentId) === 'pi' ? {} : { ownRules: true as const }
      const pages = web ? 'pages' : 'approval'
      const approval = harnessOf(agentId) === 'claude-code' ? 'approvalMost' : 'approval'
      if (level === 'read') {
        return {
          files: 'readOnly',
          commands: approval,
          network: pages,
          asks: 'beyond',
          ...ownRules,
        }
      }
      if (level === 'edit') {
        return {
          files: 'thisFolder',
          commands: approval,
          network: pages,
          asks: 'beyond',
          ...ownRules,
        }
      }
      return {
        files: 'thisFolder',
        commands: 'unsandboxed',
        network: web ? 'any' : 'commands',
        asks: 'beyond',
        ...ownRules,
      }
    }
    // Its sandbox holds, and at the commands level Kettu also approves commands outside it.
    case 'codex': {
      const mode = modeEffect(agentId, askingModeForScope(agentId, level) ?? '')
      if (level !== 'commands') return mode
      return { ...mode, commands: 'unsandboxed', network: 'any' }
    }
    case 'deepseek':
      return {
        files: level === 'read' ? 'readOnly' : 'thisFolder',
        commands: level === 'commands' ? 'unsandboxed' : 'agent',
        network: 'agent',
        asks: 'beyond',
      }
    case 'omp':
      if (level === 'read') return { ...PLAN, asks: 'beyond' }
      return {
        files: 'agent',
        commands: level === 'commands' ? 'unsandboxed' : 'approval',
        network: 'agent',
        asks: 'beyond',
        ownRules: true,
      }
    case 'zcode':
      if (level === 'read') return { ...PLAN, asks: 'beyond' }
      return {
        files: level === 'edit' ? 'edits' : 'thisFolder',
        commands: level === 'commands' ? 'unsandboxed' : 'approvalMost',
        network: level === 'commands' ? (web ? 'any' : 'commands') : web ? 'pages' : 'approval',
        asks: 'beyond',
        ownRules: true,
      }
    // It asks only for what its own settings mark, so Kettu cannot hold it to a scope.
    case 'opencode':
      return level === 'read' ? { ...PLAN, asks: 'agent' } : AGENT
    default:
      return AGENT
  }
}

/** What a session started at one of the four levels may do; the agent's own mode then decides. */
export function levelEffect(
  agentId: AgentId,
  level: WorkflowPermissionMode,
  allowFullAccess = true,
): PermissionEffect {
  if (isRankedHarness(harnessOf(agentId))) {
    const { mode } = resolveWorkflowStepPermission({
      policy: { source: 'explicit', level },
      targetAgentId: agentId,
      allowFullAccess,
    })
    return mode ? modeEffect(agentId, mode.value) : AGENT
  }
  if (level === 'full-access') return FULL
  const scopeLevel = level === 'ask' ? 'read' : level === 'accept-edits' ? 'edit' : 'commands'
  const mode = askingModeForScope(agentId, scopeLevel)
  return mode ? modeEffect(agentId, mode) : AGENT
}

/** What a Bot's session may do at a grant level. */
export function botLevelEffect(
  agentId: AgentId,
  level: BotGrantLevel,
  allowFullAccess = true,
): PermissionEffect {
  if (level !== 'full' && BOT_GATED_HARNESSES.has(harnessOf(agentId))) {
    return forBot(scopeEffect(agentId, scopeOfLevel(level)))
  }
  if (level !== 'full' && !isRankedHarness(harnessOf(agentId))) {
    const mode = askingModeForScope(agentId, scopeLevelOf(level))
    return mode ? forBot(modeEffect(agentId, mode)) : AGENT
  }
  return forBot(levelEffect(agentId, workflowPermissionOfGrantLevel(level), allowFullAccess))
}

export interface RoutineEffect {
  effect: PermissionEffect
  /** Which of a routine's two settings its runs go by. */
  source: 'scope' | 'mode'
  /** The level in effect, when the Bot's grant lowers what was chosen. */
  lowered: { scope: PermissionScope['level'] } | { mode: WorkflowPermissionMode } | null
}

/** What a routine's runs may do; null for a Bot without a grant, whose runs do not start. */
export function routineEffect(input: {
  agentId: AgentId
  scope: PermissionScope
  permissionMode: WorkflowPermissionMode | null
  /** The Bot that runs it, with its grant for the target; null without a Bot. */
  bot: { grantLevel: BotGrantLevel | null; workspace: boolean } | null
  allowFullAccess?: boolean
}): RoutineEffect | null {
  const { agentId, bot, allowFullAccess = true } = input
  let { scope, permissionMode } = input
  if (bot) {
    if (bot.grantLevel === null) return null
    ;({ scope, permissionMode } = botRoutineLevel({
      permissionMode,
      scope,
      grantLevel: bot.grantLevel,
      workspace: bot.workspace,
    }))
  }
  const own = (effect: PermissionEffect) => (bot ? forBot(effect) : effect)
  if (permissionMode !== null) {
    return {
      effect: own(levelEffect(agentId, permissionMode, allowFullAccess)),
      source: 'mode',
      lowered: permissionMode === input.permissionMode ? null : { mode: permissionMode },
    }
  }
  return {
    effect: own(scopeEffect(agentId, scope)),
    source: 'scope',
    lowered: scope.level === input.scope.level ? null : { scope: scope.level },
  }
}

/** First host version whose permission rules these explanations are written for. */
export const PERMISSION_EFFECTS_SINCE = '0.1.98'

/** Whether a remote host's permissions can be explained: only at a known, recent enough version. */
export function hostPermissionsKnown(version: string | null | undefined): boolean {
  return !!version && hostIsSince(version, PERMISSION_EFFECTS_SINCE)
}

/** Whether an agent's mode menu offers Full access; one not read yet counts as offering it. */
export function offersFullAccess(config: readonly ConfigOption[] | null | undefined): boolean {
  const choices = config?.find((option) => option.category === 'mode')?.choices ?? []
  return choices.length === 0 || choices.some((choice) => isFullAccessMode(choice.value))
}
