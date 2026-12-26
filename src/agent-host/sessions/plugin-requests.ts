// What plugins say of the tools an agent wants to use: refuse or approve a permission request, stop
// a tool before it runs or have the user asked first. Each answer is written in the thread with the
// plugin's name. A plugin approves only what Kettu would otherwise ask the user about, and never a
// question, a plan, a form or a sign-in, one of Kettu's own tools, or what the user's own rules or
// its risk want asked.

import { KETTU_SERVER, mcpCallsOf } from '@shared/mcp-call'
import type { SessionSummary } from '@shared/agent-host'
import type { PermissionOption, ThreadEntry, ToolEntry } from '@shared/thread'
import {
  optionAnswer,
  type PermissionAnswer,
  type PermissionRequest,
  type ToolStop,
} from '../connection'
import { agentEntryBefore } from '../artifacts/entries'
import { t } from '../i18n'
import {
  denialAnswer,
  requestFacts,
  type PluginApproval,
  type PluginDenial,
  type RequestFacts,
} from '../plugin-runtime/hooks'
import type { MapperOutput } from '../session-updates'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'

export interface PluginRequestsHost {
  readonly deps: Pick<SessionManagerDeps, 'plugins'>
  readonly live: ReadonlyMap<string, Live>
  readonly records: ReadonlyMap<string, SessionRecord>
  summary(sessionId: string): SessionSummary
  applyOutput(live: Live, output: MapperOutput): void
  emit(live: Live, patches: MapperOutput['patches']): void
  nextId(live: Live): string
  touch(sessionId: string): void
  /** Whether the open turn is held to what someone outside may do, which no standing yes widens. */
  isHeld(live: Live): boolean
  /** Asks as the agent's own request does: the other plugins may still refuse it first. */
  ask(live: Live, request: PermissionRequest, signal: AbortSignal): Promise<PermissionAnswer>
}

/** The tool entry a request belongs to, with what the request itself adds to it. */
export function requestedTool(live: Live, request: PermissionRequest): ToolEntry | undefined {
  const { patches } = request.output
  const added = patches.find(
    (patch) => patch.op === 'entry.add' && patch.entry.id === request.toolEntryId,
  )
  const base =
    live.thread.byId[request.toolEntryId] ??
    (added?.op === 'entry.add' ? (added.entry as ThreadEntry) : undefined)
  if (base?.kind !== 'tool') return undefined
  const updated = patches.find(
    (patch) => patch.op === 'entry.update' && patch.id === request.toolEntryId,
  )
  return updated?.op === 'entry.update'
    ? { ...base, ...(updated.changes as Partial<ToolEntry>) }
    : base
}

/** Whether a request is for one of Kettu's own tools, whose confirmations are the user's alone. */
function asksForKettu(request: PermissionRequest, tool: ToolEntry): boolean {
  // Null: the call names no single server, so it may well be one of Kettu's.
  if (request.mcpTool === null || request.mcpTool?.server === KETTU_SERVER) return true
  return (
    mcpCallsOf(tool.title)?.some((call) => call.server === KETTU_SERVER) === true ||
    (tool.toolKind === 'other' && /(?:^|[^a-z0-9])kettu(?:[^a-z0-9]|$)/i.test(tool.title))
  )
}

const once = (request: PermissionRequest, kind: 'allow_once' | 'reject_once') =>
  request.options.find((option): option is PermissionOption => option.kind === kind)

export class PluginRequests {
  /** What a plugin approved of a session's requests, by tool entry, until the request is settled. */
  private readonly approved = new WeakMap<
    Live,
    Map<string, { approval: PluginApproval; facts: RequestFacts }>
  >()

  constructor(private readonly host: PluginRequestsHost) {}

  /** Whether a plugin looks at the session's permission requests. */
  listening(live: Live): boolean {
    return (
      live.record.origin === 'user' &&
      this.host.deps.plugins?.wants('session.permissionRequested') === true
    )
  }

  /**
   * Lets the plugins look at a request to use a tool before anything else answers or shows it. The
   * answer that refuses it, when one does; null to go on. An approval is kept for `approval` to
   * give if the request comes to the user. A question, a plan or a request of an MCP server asks
   * for no authorization, so it is not checked.
   */
  async check(
    live: Live,
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionAnswer | null> {
    const { plugins } = this.host.deps
    const deny = once(request, 'reject_once')
    this.approved.get(live)?.delete(request.toolEntryId)
    if (
      !plugins ||
      !this.listening(live) ||
      request.questions ||
      request.plan !== undefined ||
      request.elicitation ||
      !deny
    ) {
      return null
    }
    const tool = requestedTool(live, request)
    const facts = requestFacts(tool)
    const { turn, connection } = live
    const verdict = await plugins.check(this.host.summary(live.id), facts, {
      approve: tool !== undefined && this.mayApprove(live, request, tool),
    })
    if (signal.aborted) throw signal.reason
    if (live.closing || live.turn?.cancelRequested) return 'cancelled'
    // Nothing waits for the answer once the session let go of its agent or the asking turn ended.
    if (this.host.live.get(live.id) !== live || live.connection !== connection) {
      return 'cancelled'
    }
    if (turn && live.turn !== turn && !request.nonBlocking) return 'cancelled'
    if (!verdict) return null
    if ('allow' in verdict) {
      const kept = this.approved.get(live) ?? new Map()
      this.approved.set(live, kept.set(request.toolEntryId, { approval: verdict.allow, facts }))
      return null
    }
    this.showTool(live, request)
    this.host.emit(live, [
      {
        op: 'entry.update',
        id: request.toolEntryId,
        changes: {
          permission: null,
          permissionResult: { optionId: deny.id, kind: 'reject_once' },
        },
      },
    ])
    this.addDenial(live, verdict.deny, facts)
    // The agent hears who denied it and why, where its option takes a note.
    return denialAnswer(deny, verdict.deny)
  }

  /** Only a plain request to use a tool, once, and one nothing marks as the user's to answer. */
  private mayApprove(live: Live, request: PermissionRequest, tool: ToolEntry): boolean {
    return (
      !this.host.isHeld(live) &&
      once(request, 'allow_once') !== undefined &&
      !request.questions &&
      request.plan === undefined &&
      !request.elicitation &&
      !request.mustAsk &&
      !request.nonBlocking &&
      request.risk !== 'destructive' &&
      tool.question === undefined &&
      !asksForKettu(request, tool)
    )
  }

  /**
   * The answer a plugin gave in place of the user, for a request that would now be shown to them;
   * null when none did. The thread says which plugin approved it.
   */
  approval(live: Live, request: PermissionRequest): PermissionAnswer | null {
    const found = this.approved.get(live)?.get(request.toolEntryId)
    if (!found) return null
    this.approved.get(live)?.delete(request.toolEntryId)
    const tool = requestedTool(live, request)
    const allow = once(request, 'allow_once')
    const { plugins } = this.host.deps
    // The user may have turned the switch off since, and the request may have grown riskier.
    if (
      !allow ||
      !tool ||
      !this.mayApprove(live, request, tool) ||
      plugins?.controls(found.approval.pluginId).approves !== true
    ) {
      return null
    }
    plugins.approved(found.approval, found.facts)
    this.showTool(live, request)
    // No `permissionResult`: that is the user's own answer, and the line below is the plugin's.
    this.host.emit(live, [
      { op: 'entry.update', id: request.toolEntryId, changes: { permission: null } },
      {
        op: 'entry.add',
        entry: {
          kind: 'plugin_approval',
          id: this.host.nextId(live),
          pluginId: found.approval.pluginId,
          plugin: found.approval.plugin,
          request: found.facts.command ?? found.facts.tool,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    this.host.touch(live.id)
    return { optionId: allow.id }
  }

  /** Whether a plugin looks at every tool of the session, or of the session its subagent is in. */
  watching(live: Live): boolean {
    return this.host.deps.plugins?.wants('session.beforeTool') === true && this.owner(live) !== null
  }

  /**
   * Shows a tool about to run to the plugins that may stop it. One of them can stop it, or have the
   * user asked first whatever the session's permission mode; null lets it go on as it would.
   */
  async beforeTool(
    live: Live,
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<ToolStop | null> {
    const { plugins } = this.host.deps
    const owner = this.owner(live)
    if (!plugins || !owner) return null
    const facts = requestFacts(requestedTool(live, request))
    const verdict = await plugins.beforeTool(this.host.summary(owner), facts)
    if (signal.aborted) throw signal.reason
    if (!verdict || live.closing || live.turn?.cancelRequested) return null
    if ('stop' in verdict) {
      const { plugin, reason } = verdict.stop
      this.showTool(live, request)
      this.addDenial(live, verdict.stop, facts)
      return { stop: `Stopped by the plugin "${plugin}": ${reason}` }
    }
    const { plugin, reason } = verdict.ask
    const answer = optionAnswer(
      await this.host.ask(
        live,
        {
          ...request,
          options: request.options.filter(
            ({ kind }) => kind === 'allow_once' || kind === 'reject_once',
          ),
          mustAsk: true,
          askedByPlugin: true,
          reason: t('permission.pluginAsks', { plugin, reason }),
        },
        signal,
      ),
    )
    if (answer !== 'cancelled' && answer.optionId === once(request, 'allow_once')?.id) {
      return { approved: true }
    }
    const note = answer === 'cancelled' ? '' : (answer.note?.trim() ?? '')
    return {
      stop: `The user declined this tool, which the plugin "${plugin}" had them asked about.${note ? ` Their note: ${note}` : ''}`,
    }
  }

  /** The user's session a tool runs for: the session itself, or the one its subagents are in. */
  private owner(live: Live): string | null {
    let record: SessionRecord | undefined = live.record
    const seen = new Set<string>()
    while (record?.origin === 'subagent' && record.parentId !== null && !seen.has(record.id)) {
      seen.add(record.id)
      const parentId: string = record.parentId
      record = this.host.live.get(parentId)?.record ?? this.host.records.get(parentId)
    }
    return record?.origin === 'user' ? record.id : null
  }

  private showTool(live: Live, request: PermissionRequest): void {
    if (!live.thread.byId[request.toolEntryId]) this.host.applyOutput(live, request.output)
  }

  private addDenial(live: Live, denial: PluginDenial, facts: RequestFacts): void {
    this.host.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'plugin_denial',
          id: this.host.nextId(live),
          pluginId: denial.pluginId,
          plugin: denial.plugin,
          request: facts.command ?? facts.tool,
          reason: denial.reason,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    this.host.touch(live.id)
  }
}
