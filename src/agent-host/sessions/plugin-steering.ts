// What a plugin does with sessions: starts one, messages, forks or switches one, and reads or
// clears what waits in its queue. Each goes the way the user's own action or an agent's session
// tool goes. A plugin reaches only the sessions the sidebar lists as the user's, never a hidden
// one or one of Kettu's own, and what it sends always carries its name.

import { harnessOf } from '@shared/agents'
import type { SessionSummary } from '@shared/agent-host'
import { widestModeRank, type PluginWidestMode } from '@shared/plugin-controls'
import { workflowPermissionForRank } from '@shared/permission-modes'
import { pluginStarter } from '@shared/plugins'
import type { AgentId, FromSession, QueuedPrompt, UserContent } from '@shared/thread'
import { startModeIn } from '../agent-options'
import { HostError, notFound } from '../errors'
import type {
  ToolDelivery,
  ToolStopResult,
  ToolSwitchAgentParams,
  ToolSwitchAgentResult,
} from '../session-tools/types'
import type { RoutineHold } from '@shared/routines'
import { askedByHeld, heldRank } from '../plugin-runtime/asked'
import type { SessionRecord } from '../storage'
import {
  defaultMode,
  inheritedMode,
  isRanked,
  modeRank,
  normalizeModeAlias,
  STARTED_MAX,
  type ModeRank,
} from '../started-mode'
import type { SessionManagerDeps } from './deps'
import type { Live, StartedModeAsk } from './live'
import { modeOptionId } from './config-values'

/** What it needs of the session manager. */
export interface PluginSteeringHost {
  readonly deps: SessionManagerDeps
  /** What holds back the plugin with this starter id in the call it makes now; null for nothing. */
  hold(starterId: string): RoutineHold | null
  readonly live: ReadonlyMap<string, Live>
  readonly records: ReadonlyMap<string, SessionRecord>
  summary(sessionId: string): SessionSummary
  rememberedModelOptions(agentId: AgentId): Record<string, string | boolean>
  allowsAgentFullAccess(agentId: AgentId): boolean
  starterRank(sessionId: string): ModeRank | null
  create(params: {
    agentId: AgentId
    projectPath: string | null
    options: Record<string, string | boolean>
    prompt: UserContent[]
    startedBy: string
    startedMode: StartedModeAsk
    from: FromSession
    title?: string
  }): Promise<SessionSummary>
  sendFromTool(
    sessionId: string,
    text: string,
    from: FromSession | undefined,
    now: boolean,
  ): Promise<ToolDelivery>
  stopFromTool(sessionId: string): Promise<ToolStopResult>
  switchAgentFromTool(
    sessionId: string,
    params: ToolSwitchAgentParams,
  ): Promise<ToolSwitchAgentResult>
  fork(sessionId: string, entryId: string | undefined): Promise<SessionSummary>
  delete(sessionId: string): Promise<void>
  saveRecord(sessionId: string): void
  resumeInterrupted(sessionId: string): Promise<{ resumed: boolean }>
  resumeQueue(sessionId: string): Promise<void>
  unqueue(sessionId: string, itemId: string): Promise<void>
  /** Puts what the user wrote back into the session's composer. */
  returnToComposer(live: Live, content: readonly UserContent[]): void
  syncPendingInterSessionView(live: Live): void
  persist(live: Live): void
  touch(sessionId: string): void
}

/** A message that waits in a session. */
export interface PluginQueueItem {
  id: string
  at: number
  /** Who it is from: the user, this or another plugin, another session or a Bot, or Kettu. */
  from: 'user' | 'plugin' | 'session' | 'kettu'
  /** Whether this plugin sent it. */
  own: boolean
  /** Its text; null for a plugin that may not read conversations. */
  text: string | null
}

export interface PluginQueue {
  paused: boolean
  items: PluginQueueItem[]
}

function sourceOf(item: QueuedPrompt): PluginQueueItem['from'] {
  if (item.from?.plugin) return 'plugin'
  if (item.kettu || item.approval || item.from?.event) return 'kettu'
  return item.from ? 'session' : 'user'
}

const textOf = (content: readonly UserContent[]): string =>
  content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')

/** What a caller is told whose plugin asked for a mode past `ceiling`. */
export function widerThanAllowed(ceiling: ModeRank, mode: string): string {
  const widest = workflowPermissionForRank(ceiling)
  return askedByHeld()
    ? `The session this plugin works for lets it go up to "${widest}", and ${mode} is wider.`
    : `The user lets this plugin set modes up to "${widest}", and ${mode} is wider. ${CHANGED_ON_PAGE}`
}

const CHANGED_ON_PAGE = "They can change it on the plugin's page."

/** How far the plugin may go in the call it makes now, and who can change that. */
export function upTo(ceiling: ModeRank): string {
  const widest = workflowPermissionForRank(ceiling)
  return askedByHeld()
    ? `The session this plugin works for lets it go up to "${widest}".`
    : `The user lets this plugin go up to "${widest}". ${CHANGED_ON_PAGE}`
}

export class PluginSteering {
  constructor(private readonly host: PluginSteeringHost) {}

  /** The summary of a session the plugin may reach; throws for any other, as for one not there. */
  reach(sessionId: string): SessionSummary {
    if (!this.reachable(sessionId)) throw notFound(`No session ${sessionId.slice(0, 200)}`)
    return this.host.summary(sessionId)
  }

  /** What a Bot, a Routine or a task started is theirs, whoever it says it is for. */
  private reachable(sessionId: string): boolean {
    const seen = new Set<string>()
    let next: string | null = sessionId
    while (next !== null && !seen.has(next)) {
      seen.add(next)
      const live = this.host.live.get(next)
      const record: SessionRecord | undefined = live?.record ?? this.host.records.get(next)
      // A session stands alone once the one that started it is gone.
      if (!record) return seen.size > 1
      if (live?.prepared || record.origin !== 'user') return false
      next = record.parentId
    }
    return true
  }

  /** Who a plugin's message is from, as the thread names it. */
  private from(pluginId: string): FromSession {
    return {
      sessionId: pluginStarter(pluginId),
      title: this.host.deps.plugins?.title(pluginId) ?? pluginId,
      report: false,
      plugin: pluginId,
    }
  }

  /** What every session a plugin starts has: its name on it, and how far the session may go. */
  started(
    pluginId: string,
    agentId: AgentId,
    wanted: string | null,
  ): { startedBy: string; startedMode: StartedModeAsk; from: FromSession } {
    return {
      startedBy: pluginStarter(pluginId),
      startedMode: this.startedMode(pluginId, agentId, wanted),
      from: this.from(pluginId),
    }
  }

  /**
   * Starts a top-level session for a plugin in `projectPath`, or in a scratch folder of its own
   * when that is null. It starts in the mode the user's own new session would, or the one asked
   * for, and never past what the user lets this plugin's sessions have.
   */
  async start(
    pluginId: string,
    params: {
      prompt: string
      projectPath: string | null
      agentId: AgentId
      mode?: string
      title?: string
    },
  ): Promise<string> {
    const summary = await this.host.create({
      agentId: params.agentId,
      projectPath: params.projectPath,
      options: this.host.rememberedModelOptions(params.agentId),
      prompt: [{ type: 'text', text: params.prompt }],
      ...this.started(pluginId, params.agentId, params.mode ?? null),
      ...(params.title === undefined ? {} : { title: params.title }),
    })
    return summary.id
  }

  /**
   * Messages a session as an agent's send_message does: `any` of the user's when the plugin may
   * control them, else only one it started. It never settles what the session asks the user: one
   * that waits for an answer gets the message after it.
   */
  async send(
    pluginId: string,
    sessionId: string,
    text: string,
    how: { any: boolean; now: boolean },
  ): Promise<ToolDelivery> {
    this.reach(sessionId)
    if (!how.any && this.recordOf(sessionId).startedBy !== pluginStarter(pluginId)) {
      throw new HostError(
        'restricted',
        'This plugin can message only the sessions it started. ' +
          'Any other session needs the permission "sessions.control".',
      )
    }
    return this.host.sendFromTool(sessionId, text, this.from(pluginId), how.now)
  }

  /** Stops what the session runs; what the user had queued goes back to the composer first. */
  async stop(pluginId: string, sessionId: string): Promise<boolean> {
    this.reach(sessionId)
    await this.clearQueue(pluginId, sessionId)
    const result = await this.host.stopFromTool(sessionId)
    return !result.alreadyIdle
  }

  /** Carries on a session a restart cut off, or one whose queue is paused; false for neither. */
  async resume(sessionId: string): Promise<boolean> {
    this.reach(sessionId)
    if (this.recordOf(sessionId).interrupted) {
      return (await this.host.resumeInterrupted(sessionId)).resumed
    }
    if (this.queued(sessionId).paused) {
      await this.host.resumeQueue(sessionId)
      return true
    }
    return false
  }

  /** A fork the plugin made is a session it started, held to the mode the user allows it. */
  async fork(pluginId: string, sessionId: string, entryId: string | undefined): Promise<string> {
    this.reach(sessionId)
    const { id, agentId } = await this.host.fork(sessionId, entryId)
    this.recordOf(id).startedBy = pluginStarter(pluginId)
    this.host.saveRecord(id)
    const harness = harnessOf(agentId)
    const rank = this.host.starterRank(id)
    const ceiling = await this.ceiling(pluginId, agentId, this.recordOf(id).projectPath)
    if (!isRanked(harness) || rank === null || rank <= ceiling) return id
    try {
      await this.host.switchAgentFromTool(id, {
        agentId,
        mode: inheritedMode(harness, ceiling, {
          allowFullAccess: this.host.allowsAgentFullAccess(agentId),
        }),
        maxRank: ceiling,
      })
    } catch (error) {
      await this.host.delete(id).catch(() => {})
      throw error
    }
    return id
  }

  /**
   * Switches a session's agent, model, effort or mode. The mode it ends in is no wider than the
   * user lets this plugin's sessions have, or than the one the session is in already.
   */
  async setAgent(
    pluginId: string,
    sessionId: string,
    change: { agentId: AgentId; mode?: string; options: Record<string, string | boolean> },
  ): Promise<ToolSwitchAgentResult> {
    const { agentId } = change
    const harness = harnessOf(agentId)
    const ceiling = await this.ceilingOn(pluginId, sessionId, agentId)
    if (change.mode !== undefined && isRanked(harness)) {
      const rank = modeRank(harness, normalizeModeAlias(harness, change.mode))
      if (rank !== null && rank > ceiling) {
        throw new HostError('forbidden', widerThanAllowed(ceiling, change.mode))
      }
    }
    return this.host.switchAgentFromTool(sessionId, {
      agentId,
      ...(Object.keys(change.options).length > 0 ? { options: change.options } : {}),
      ...(change.mode === undefined ? {} : { mode: change.mode }),
      maxRank: ceiling,
    })
  }

  /**
   * The widest rank the plugin may put a session in that is there already, on `agentId`: what the
   * user lets the plugin have, or the rank the session has itself. Throws for one out of reach.
   */
  async ceilingOn(pluginId: string, sessionId: string, agentId: AgentId): Promise<ModeRank> {
    const { projectPath } = this.reach(sessionId)
    const live = this.host.live.get(sessionId)
    if (live?.outsideTurn) {
      throw new HostError(
        'busy',
        `Session ${sessionId} still works on a message from a chat channel. ` +
          'Change what it runs on once it is ready.',
      )
    }
    // A mode lent to such a message and not put back yet is not the session's own.
    const lent = this.recordOf(sessionId).botTurnRestore !== undefined
    const own = lent ? 1 : (this.host.starterRank(sessionId) ?? 1)
    return Math.max(own, await this.ceiling(pluginId, agentId, projectPath)) as ModeRank
  }

  /** What waits in the session: the user's queue, and what plugins and sessions sent it. */
  queue(pluginId: string, sessionId: string, mayRead: boolean): PluginQueue {
    this.reach(sessionId)
    const { paused, items } = this.queued(sessionId)
    return {
      paused,
      items: items.map((item) => ({
        id: item.id,
        at: item.at,
        from: sourceOf(item),
        own: item.from?.plugin === pluginId,
        text: mayRead ? textOf(item.content) : null,
      })),
    }
  }

  /**
   * Takes messages out of the queue, all but Kettu's own or the ones named, and says how many went.
   * What the user wrote is not lost: it goes back to the session's composer.
   */
  async clearQueue(pluginId: string, sessionId: string, only?: readonly string[]): Promise<number> {
    this.reach(sessionId)
    let cleared = 0
    for (const item of this.queued(sessionId).items) {
      if (sourceOf(item) === 'kettu' || (only && !only.includes(item.id))) continue
      if (await this.take(sessionId, item)) cleared++
    }
    if (cleared > 0) {
      this.host.deps.diagnostics.log(
        'info',
        `The plugin ${pluginId} took ${cleared} messages out of the queue of session ${sessionId}`,
      )
    }
    return cleared
  }

  private async take(sessionId: string, item: QueuedPrompt): Promise<boolean> {
    const pending = this.host.live.get(sessionId)
    if (pending?.pendingInterSession.some((waiting) => waiting.id === item.id)) {
      // One being handed to the agent right now is no longer waiting.
      if (pending.deliveringInterSession) return false
      pending.pendingInterSession = pending.pendingInterSession.filter(({ id }) => id !== item.id)
      this.host.syncPendingInterSessionView(pending)
      this.host.persist(pending)
      this.host.touch(sessionId)
      return true
    }
    try {
      await this.host.unqueue(sessionId, item.id)
    } catch {
      return false
    }
    const live = this.host.live.get(sessionId)
    if (live && sourceOf(item) === 'user') this.host.returnToComposer(live, item.content)
    return true
  }

  private queued(sessionId: string): { paused: boolean; items: QueuedPrompt[] } {
    const live = this.host.live.get(sessionId)
    const record = this.recordOf(sessionId)
    const queue = live ? live.thread.session.queue : (record.queue ?? [])
    const pending = live ? live.pendingInterSession : (record.pendingInterSession ?? [])
    return {
      // A session that is not open keeps its queue until it is resumed.
      paused: live ? live.thread.session.queuePaused : queue.length > 0,
      items: [...queue, ...pending.filter((item) => item.interSessionKind !== 'notification')],
    }
  }

  private recordOf(sessionId: string): SessionRecord {
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    if (!record) throw notFound(`No session ${sessionId.slice(0, 200)}`)
    return record
  }

  /** What the user lets the plugin's sessions have; one Kettu no longer knows has the least. */
  private widest(pluginId: string): PluginWidestMode {
    return this.host.deps.plugins?.controls(pluginId).widestMode ?? 'ask'
  }

  /** The mode the user's own next session of the agent starts in, where Kettu knows of one. */
  private usersMode(agentId: AgentId): string | null {
    const optionId = modeOptionId(agentId)
    const remembered =
      optionId === null ? undefined : this.host.deps.options?.rememberedOf(agentId)?.[optionId]
    return (
      startModeIn(this.host.deps.settings(), agentId) ??
      (typeof remembered === 'string' ? remembered : null)
    )
  }

  /**
   * The same on another computer, whose own settings Kettu does not read here: past Auto only
   * where the user chose a mode for the plugin.
   */
  async ceilingElsewhere(pluginId: string, agentId: AgentId): Promise<ModeRank> {
    const ceiling = await this.ceiling(pluginId, agentId, null)
    const chosen = widestModeRank(this.widest(pluginId)) !== null
    return chosen ? ceiling : (Math.min(ceiling, STARTED_MAX) as ModeRank)
  }

  private startedMode(pluginId: string, agentId: AgentId, wanted: string | null): StartedModeAsk {
    const own = this.ownStartedMode(pluginId, agentId, wanted)
    const hold = this.host.hold(pluginStarter(pluginId))
    if (!hold || hold.level === 'full') return own
    // An agent without modes to rank is held to asking, as where the user set the plugin to ask.
    return { starter: heldRank(own.starter ?? STARTED_MAX, hold), wanted }
  }

  private ownStartedMode(
    pluginId: string,
    agentId: AgentId,
    wanted: string | null,
  ): StartedModeAsk {
    const widest = this.widest(pluginId)
    if (widest !== 'default-to-auto') return { starter: widestModeRank(widest), wanted }
    const harness = harnessOf(agentId)
    const mode = this.usersMode(agentId)
    const starter = mode !== null && isRanked(harness) ? (modeRank(harness, mode) ?? 1) : null
    return { starter, wanted, toAuto: true }
  }

  /**
   * The widest rank the plugin may put a session of the agent in, in a project or in none; what
   * else runs an agent for it, such as a Routine, is held to the same.
   */
  async ceiling(pluginId: string, agentId: AgentId, projectPath: string | null): Promise<ModeRank> {
    const own = await this.ownCeiling(pluginId, agentId, projectPath)
    return heldRank(own, this.host.hold(pluginStarter(pluginId)))
  }

  private async ownCeiling(
    pluginId: string,
    agentId: AgentId,
    projectPath: string | null,
  ): Promise<ModeRank> {
    const harness = harnessOf(agentId)
    const widest = this.widest(pluginId)
    const allowed = widestModeRank(widest)
    // Modes Kettu cannot rank against the user's own default count as asking ones only.
    if (allowed !== null || !isRanked(harness)) return allowed ?? STARTED_MAX
    const mode =
      this.usersMode(agentId) ??
      (await this.host.deps.agents.defaultMode?.(agentId, projectPath)) ??
      defaultMode(harness)
    const own = modeRank(harness, mode) ?? 1
    return widest === 'default-to-auto' ? (Math.min(own, STARTED_MAX) as ModeRank) : own
  }
}
