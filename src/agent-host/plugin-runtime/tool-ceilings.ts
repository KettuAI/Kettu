// How far what a plugin sets up with Kettu's tools may go: a Routine, or a Bot. Both work without
// anyone watching, so neither gets past the widest mode the user set on the plugin's page, and a
// plugin never says what one does that goes further already.

import { isBotPlaceGrant, isBotGrantLevel, type BotGrant } from '@shared/bots'
import { grantLevelRank } from '@shared/bot-grants'
import {
  FULL_ACCESS_RANK,
  isWorkflowPermissionMode,
  workflowPermissionForRank,
  workflowPermissionRank,
  type ModeRank,
  type WorkflowPermissionMode,
} from '@shared/permission-modes'
import type { PermissionScope } from '@shared/routines'
import type { AgentId } from '@shared/thread'
import type { StandingTarget } from '../session-tools/plugin-caller'
import { CHANGED_ON_PAGE } from '../sessions/plugin-steering'
import { entries, need, type ToolInput } from './tool-input'

export interface HeldRoutine {
  agentId: AgentId
  projectPath: string | null
  botId: string | null
  /** It works as its Bot's agent, whichever that is. */
  inheritBotAgent: boolean
  permissionMode: WorkflowPermissionMode | null
  scope: PermissionScope['level']
}

export interface HeldBot {
  agentId: AgentId
  grants: readonly BotGrant[]
  /** One of its chats works in Full access, whatever its grants are. */
  fullAccessChat: boolean
}

export interface ToolCeilingDeps {
  /** A Routine by its id; null when there is none. */
  routine(id: string): Promise<HeldRoutine | null>
  /** A Bot by its id or @handle; null when there is none. */
  bot(ref: string): Promise<HeldBot | null>
  /** The agent a plugin's Routine or Bot gets that names none. */
  defaultAgent(): AgentId
  /** The widest rank the user lets the plugin's sessions with the agent have there. */
  ceiling(pluginId: string, agentId: AgentId, target: StandingTarget): Promise<ModeRank>
}

/** The plugin that calls, as the checks need it. */
export interface CallingPlugin {
  pluginId: string
  permissions: readonly string[]
}

/** What a plugin may change of a Routine that goes further than it may: not what it runs. */
const WHEN_IT_RUNS = new Set([
  'routine',
  'enabled',
  'name',
  'schedule',
  'reportPolicy',
  'timeLimitMinutes',
])

/** What a plugin may change of a Bot that goes further than it may: how it shows, and its grants. */
const HOW_IT_SHOWS = new Set([
  'bot',
  'name',
  'handle',
  'avatarPreset',
  'avatarPalette',
  'grants',
  'showWorkInProjects',
])

/** What a Routine without a mode does unasked, as the mode that does the same. */
const SCOPE_RANK: Readonly<Record<PermissionScope['level'], ModeRank>> = {
  read: 1,
  edit: 2,
  commands: 3,
}

const allowed = (ceiling: ModeRank): string =>
  `The user lets this plugin go up to "${workflowPermissionForRank(ceiling)}". ${CHANGED_ON_PAGE}`

const named = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null

/** Refuses to set up a Routine past the plugin's widest mode, or to say what such a one runs. */
export async function refuseWiderRoutine(
  { pluginId }: CallingPlugin,
  name: string,
  input: ToolInput,
  deps: ToolCeilingDeps,
): Promise<void> {
  let held: HeldRoutine | null = null
  if (name === 'update_routine') {
    if (Object.keys(input).every((key) => WHEN_IT_RUNS.has(key))) return
    held = typeof input.routine === 'string' ? await deps.routine(input.routine) : null
    // The tool itself says that there is no such Routine.
    if (!held) return
  }
  const mode =
    input.permissionMode === undefined ? (held?.permissionMode ?? null) : input.permissionMode
  const scope = named(input.scope) ?? held?.scope ?? 'read'
  const rank = isWorkflowPermissionMode(mode)
    ? workflowPermissionRank(mode)
    : (SCOPE_RANK[scope as PermissionScope['level']] ?? FULL_ACCESS_RANK)
  const botRef = input.bot === undefined ? (held?.botId ?? null) : named(input.bot)
  const bot = botRef === null ? null : await deps.bot(botRef)
  const own = held?.inheritBotAgent ? null : held?.agentId
  const agentId = (named(input.agent) ??
    own ??
    bot?.agentId ??
    held?.agentId ??
    deps.defaultAgent()) as AgentId
  const projectPath = input.project === undefined ? held?.projectPath : named(input.project)
  const ceiling = await deps.ceiling(pluginId, agentId, { projectPath: projectPath ?? null })
  if (rank <= ceiling) return
  const what = isWorkflowPermissionMode(mode)
    ? `the permissionMode "${mode}"`
    : `the scope "${scope}"`
  throw new Error(
    held
      ? `With ${what} this Routine goes further than this plugin may, so a plugin changes only ` +
          `its name, when it runs and whether it is on, or narrows it in the same call. ` +
          allowed(ceiling)
      : `A Routine with ${what} goes further than this plugin may. ${allowed(ceiling)}`,
  )
}

/**
 * Refuses to give a Bot more than the plugin may do itself, or to say what a Bot does that has
 * more. A Bot that may do more than read works in Full access there.
 */
export async function refuseWiderBot(
  { pluginId, permissions }: CallingPlugin,
  input: ToolInput,
  deps: ToolCeilingDeps,
): Promise<void> {
  const held = typeof input.bot === 'string' ? await deps.bot(input.bot) : null
  const agentId = (named(input.agent) ?? held?.agentId ?? deps.defaultAgent()) as AgentId
  for (const grant of entries(input.grants)) {
    if (grant.kind !== 'ssh' && grant.level === 'read') continue
    if (held?.grants.some((own) => covers(own, grant))) continue
    // A server in the grants is always one to run commands on, whatever level is named with it.
    if (grant.kind === 'ssh') {
      need(permissions, 'ssh', 'An SSH server in a Bot’s grants')
      continue
    }
    const ceiling = await deps.ceiling(pluginId, agentId, placeOf(grant))
    if (ceiling >= FULL_ACCESS_RANK) continue
    throw new Error(
      `A grant above read lets a Bot work in Full access there. ${allowed(ceiling)} Until then ` +
        'give it the level read; grants the Bot has already may stay as get_bot gives them.',
    )
  }
  if (!held || Object.keys(input).every((key) => HOW_IT_SHOWS.has(key))) return
  const grants: readonly unknown[] = Array.isArray(input.grants) ? input.grants : held.grants
  if (entries(grants).some((grant) => grant.kind === 'ssh')) {
    need(permissions, 'ssh', 'What a Bot with an SSH server in its grants is told to do')
  }
  const wide = entries(grants).filter(
    (grant) => grant.kind !== 'ssh' && !(isPlace(grant) && grant.level === 'read'),
  )
  const targets: StandingTarget[] = wide.map(placeOf)
  if (held.fullAccessChat) targets.push({ projectPath: null })
  for (const target of targets) {
    const ceiling = await deps.ceiling(pluginId, agentId, target)
    if (ceiling >= FULL_ACCESS_RANK) continue
    throw new Error(
      'This Bot may work in Full access, which goes further than this plugin may, so a plugin ' +
        'changes only its name, handle, picture, grants and where its work shows. ' +
        allowed(ceiling),
    )
  }
}

const isPlace = (grant: ToolInput): boolean => isBotPlaceGrant(grant as unknown as BotGrant)

/** Where a grant is, for the mode the user's own session would have there. */
function placeOf(grant: ToolInput): StandingTarget {
  const hostId = named(grant.hostId)
  return hostId === null ? { projectPath: named(grant.path) } : { hostId }
}

/** Whether a Bot has a grant already, at that level or a wider one. */
function covers(own: BotGrant, grant: ToolInput): boolean {
  if (own.kind !== grant.kind || own.kind === 'mcp_tool') return false
  if (own.kind === 'ssh') return own.serverId === grant.serverId
  if (own.hostId !== (grant.hostId ?? null)) return false
  if (own.kind !== 'computer' && own.path !== grant.path) return false
  return isBotGrantLevel(grant.level) && grantLevelRank(own.level) >= grantLevelRank(grant.level)
}
