// Linking the steps of a plan and workflow calls to their sessions.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { Patch, PlanEntry, PlanItem, ThreadState, ToolEntry } from '@shared/thread'
import { WORKFLOW_CARD_TOOLS, type WorkflowCardTool, workflowToolOfCall } from '@shared/mcp-call'
import {
  mergePlanStepSessions,
  latestPlanInThread,
  attachSessionToPlanItems,
} from '@shared/plan-subagents'
import { workflowToolStructured } from '../workflow/tools'
import type { SessionRecord } from '../storage'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { changesPlan } from './limit-windows'
import { PlanNotes } from './plan-notes'

/** What it needs of the session manager. */
export interface PlanLinksHost {
  readonly now: () => number
  readonly deps: SessionManagerDeps
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  blockingWaitingCount(live: Live): number
  apply(live: Live, patch: Patch): boolean
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  nextId(live: Live, prefix?: string): string
}

/** Adds to plans and workflow calls the sessions that work on them. */
export class PlanLinks {
  private readonly planNotes = new PlanNotes({
    now: () => this.host.now(),
    waits: (live) =>
      live.thread.session.waitingBackground === true || this.host.blockingWaitingCount(live) > 0,
    quiet: ({ record }) =>
      this.host.deps.agents.runtime(record.agentId)?.init.capabilities.quietSteering === true,
    log: (message) => this.host.deps.diagnostics.log('warn', message),
  })

  constructor(private readonly host: PlanLinksHost) {}

  /** Applies `patch` while maintaining step-to-child session links on plan entries. */
  applyWithPlanLinks(live: Live, patch: Patch): { applied: boolean; changedPlan: boolean } {
    const normalized = this.planNotes.timed(live, this.enrichPlanPatch(live, patch))
    if (this.host.apply(live, normalized) === false) return { applied: false, changedPlan: false }
    this.planNotes.applied(live, normalized)
    let changedPlan = changesPlan(live.thread, normalized)
    if (
      normalized.op === 'entry.add' &&
      (normalized.entry.kind === 'subagent' || normalized.entry.kind === 'session_started')
    ) {
      if (this.linkChildToActivePlan(live, normalized.entry.sessionId)) {
        changedPlan = true
      }
    }
    if (changedPlan) live.planProgressDirty = true
    return { applied: true, changedPlan }
  }

  /** Preserves and attaches linked child session ids when a plan entry is added or updated. */
  private enrichPlanPatch(live: Live, patch: Patch): Patch {
    if (patch.op === 'entry.update') {
      const existing = live.thread.byId[patch.id]
      if (existing?.kind === 'plan') {
        const incoming = (patch.changes as Partial<PlanEntry>).items
        if (Array.isArray(incoming)) {
          let merged = mergePlanStepSessions(existing.items, incoming, { mode: 'update' })
          if (live.replayPlanItems) {
            merged = mergePlanStepSessions(live.replayPlanItems, merged, {
              mode: 'new_turn',
              allowedSessionIds: this.knownPlanSessionIds(live.id, live.replayPlanItems),
            })
          }
          return { ...patch, changes: { ...patch.changes, items: merged } }
        }
      }
      return patch
    }

    if (patch.op === 'entry.add' && patch.entry.kind === 'plan') {
      let merged = patch.entry.items
      const previous = latestPlanInThread(live.thread)
      if (previous) {
        merged = mergePlanStepSessions(previous.entry.items, merged, { mode: 'new_turn' })
      }
      if (live.replayPlanItems) {
        merged = mergePlanStepSessions(live.replayPlanItems, merged, {
          mode: 'new_turn',
          allowedSessionIds: this.knownPlanSessionIds(live.id, live.replayPlanItems),
        })
      }
      if (!live.replaying && (!previous || !previous.ownTurn)) {
        const order = live.thread.order
        let turnStart = 0
        for (let i = order.length - 1; i >= 0; i--) {
          const entry = live.thread.byId[order[i]!]
          if (entry?.kind === 'user' && !entry.steered && !entry.from && !entry.approval) {
            turnStart = i + 1
            break
          }
        }
        for (let i = turnStart; i < order.length; i++) {
          const entry = live.thread.byId[order[i]!]
          if (!entry || (entry.kind !== 'subagent' && entry.kind !== 'session_started')) continue
          if (!this.isSessionActiveInHost(entry.sessionId)) continue
          const linked = attachSessionToPlanItems(merged, entry.sessionId, {
            allowPendingFallback: false,
            childText: this.childTextHint(entry.sessionId),
          })
          if (linked) merged = linked
        }
      }
      return merged === patch.entry.items
        ? patch
        : { op: 'entry.add', entry: { ...patch.entry, items: merged } }
    }

    return patch
  }

  /** Attaches a newly spawned child/subagent session to the active step of the session's plan. */
  private linkChildToActivePlan(live: Live, childId: string): boolean {
    const child = this.host.live.get(childId)?.record ?? this.host.records.get(childId)
    if (
      child &&
      child.origin === 'user' &&
      child.parentId === null &&
      child.startedBy === undefined &&
      child.remoteStartedBy === undefined
    ) {
      return false
    }
    const latest = latestPlanInThread(live.thread)
    if (!latest) return false
    if (!latest.ownTurn && !latest.hasActiveStep) return false
    const nextItems = attachSessionToPlanItems(latest.entry.items, childId, {
      allowPendingFallback: latest.ownTurn,
      childText: this.childTextHint(childId),
    })
    if (!nextItems) return false
    return this.host.apply(live, {
      op: 'entry.update',
      id: latest.entry.id,
      changes: { items: nextItems },
    })
  }

  private childTextHint(childId: string): string | null {
    const childLive = this.host.live.get(childId)
    const record = childLive?.record ?? this.host.records.get(childId)
    if (!record) return null
    const title = childLive?.thread.session.title ?? record.title
    const parts = [title, record.description].filter((part): part is string =>
      Boolean(part?.trim()),
    )
    return parts.length > 0 ? parts.join(' ') : null
  }

  private isSessionActiveInHost(childId: string): boolean {
    const childLive = this.host.live.get(childId)
    if (!childLive) return false
    const { status } = childLive.thread.session
    return status === 'running' || status === 'starting' || status === 'awaiting_permission'
  }

  private knownPlanSessionIds(parentId: string, items: readonly PlanItem[]): ReadonlySet<string> {
    const allowed = new Set<string>()
    for (const item of items) {
      for (const id of item.sessionIds ?? []) {
        if (id !== parentId && (this.host.live.has(id) || this.host.records.has(id))) {
          allowed.add(id)
        }
      }
    }
    return allowed
  }

  /**
   * 记录 Kettu 内置 MCP 服务端刚完成的工作流卡片工具结果：
   * 当部分 ACP 客户端（如 agy）在 MCP 工具完成帧中省略 `content` / `rawOutput` 时，
   * 可在对应 `ToolEntry` 进入终态时兜底回填 `structured` 与文本输出，确保交互卡片正常渲染。
   */
  workflowToolCalled(sessionId: string, toolName: string, result: CallToolResult): void {
    const entry = Object.entries(WORKFLOW_CARD_TOOLS).find(([, name]) => name === toolName)
    if (!entry) return
    const live = this.host.live.get(sessionId)
    if (!live) return
    const text = (result.content ?? [])
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n')
      .trim()
    const structured = workflowToolStructured(toolName, result.structuredContent)
    if (text === '' && structured === undefined) return
    live.pendingWorkflowResults.push({
      tool: entry[0] as WorkflowCardTool,
      text,
      ...(structured ? { structured } : {}),
    })
    if (live.pendingWorkflowResults.length > 16) live.pendingWorkflowResults.shift()
  }

  /** 收集重放前线程内已具备输出或结构化数据的工作流卡片工具条目，供重放时按 ID 兜底恢复。 */
  snapshotWorkflowToolResults(
    thread: ThreadState,
  ): Map<string, { content: ToolEntry['content']; structured?: Record<string, unknown> }> | null {
    const kept = new Map<
      string,
      { content: ToolEntry['content']; structured?: Record<string, unknown> }
    >()
    for (const id of thread.order) {
      const entry = thread.byId[id]
      if (entry?.kind !== 'tool') continue
      if (!workflowToolOfCall(entry.title, entry.rawInput)) continue
      if (entry.structured === undefined && entry.content.length === 0) continue
      kept.set(entry.id, {
        content: entry.content,
        ...(entry.structured !== undefined ? { structured: entry.structured } : {}),
      })
    }
    return kept.size > 0 ? kept : null
  }

  /** 在 `session/load` 重放期间，为省略输出的工作流卡片工具条目按 ID 恢复之前保留的 `structured` 与 `content`。 */
  restoreReplayedWorkflowToolPatch(live: Live, patch: Patch): Patch {
    const saved = live.replayWorkflowResults
    if (!saved) return patch
    if (patch.op === 'entry.add') {
      const entry = patch.entry
      if (entry.kind !== 'tool' || (entry.status !== 'completed' && entry.status !== 'failed')) {
        return patch
      }
      if (!workflowToolOfCall(entry.title, entry.rawInput)) return patch
      const prior = saved.get(entry.id)
      if (!prior) return patch
      const needStructured = entry.structured === undefined && prior.structured !== undefined
      const needContent = entry.content.length === 0 && prior.content.length > 0
      if (!needStructured && !needContent) return patch
      return {
        op: 'entry.add',
        entry: {
          ...entry,
          ...(needStructured ? { structured: prior.structured } : {}),
          ...(needContent ? { content: prior.content } : {}),
        },
      }
    }
    if (patch.op === 'entry.update') {
      const existing = live.thread.byId[patch.id]
      if (existing?.kind !== 'tool') return patch
      const changes = patch.changes as Partial<Omit<ToolEntry, 'id' | 'kind'>>
      const nextStatus = changes.status ?? existing.status
      if (nextStatus !== 'completed' && nextStatus !== 'failed') return patch
      const title = typeof changes.title === 'string' ? changes.title : existing.title
      const rawInput = changes.rawInput ?? existing.rawInput
      if (!workflowToolOfCall(title, rawInput)) return patch
      const prior = saved.get(patch.id)
      if (!prior) return patch
      const effectiveStructured = changes.structured ?? existing.structured
      const effectiveContent = changes.content ?? existing.content
      const needStructured = effectiveStructured === undefined && prior.structured !== undefined
      const needContent = effectiveContent.length === 0 && prior.content.length > 0
      if (!needStructured && !needContent) return patch
      return {
        op: 'entry.update',
        id: patch.id,
        changes: {
          ...changes,
          ...(needStructured ? { structured: prior.structured } : {}),
          ...(needContent ? { content: prior.content } : {}),
        },
      }
    }
    return patch
  }

  /** 为终态工作流工具条目按 FIFO 补齐缺失的 `structured` 与 `content`，不覆盖已有输出。 */
  enrichWorkflowToolPatch(live: Live, patch: Patch): Patch {
    const take = (tool: WorkflowCardTool) => {
      const index = live.pendingWorkflowResults.findIndex((item) => item.tool === tool)
      if (index < 0) return null
      return live.pendingWorkflowResults.splice(index, 1)[0]!
    }
    if (patch.op === 'entry.add') {
      const entry = patch.entry
      if (entry.kind !== 'tool' || (entry.status !== 'completed' && entry.status !== 'failed')) {
        return patch
      }
      const cardTool = workflowToolOfCall(entry.title, entry.rawInput)
      if (!cardTool) return patch
      const pending = take(cardTool)
      if (!pending) return patch
      const needStructured = entry.structured === undefined && pending.structured !== undefined
      const needContent = entry.content.length === 0 && pending.text !== ''
      if (!needStructured && !needContent) return patch
      return {
        op: 'entry.add',
        entry: {
          ...entry,
          ...(needStructured ? { structured: pending.structured } : {}),
          ...(needContent ? { content: [{ type: 'markdown', markdown: pending.text }] } : {}),
        },
      }
    }
    if (patch.op === 'entry.update') {
      const existing = live.thread.byId[patch.id]
      if (existing?.kind !== 'tool') return patch
      const nextStatus = (patch.changes as Partial<ToolEntry>).status
      if (
        (nextStatus !== 'completed' && nextStatus !== 'failed') ||
        existing.status === 'completed' ||
        existing.status === 'failed'
      ) {
        return patch
      }
      const changes = patch.changes as Partial<Omit<ToolEntry, 'id' | 'kind'>>
      const title = typeof changes.title === 'string' ? changes.title : existing.title
      const rawInput = changes.rawInput ?? existing.rawInput
      const cardTool = workflowToolOfCall(title, rawInput)
      if (!cardTool) return patch
      const pending = take(cardTool)
      if (!pending) return patch
      const effectiveStructured = changes.structured ?? existing.structured
      const effectiveContent = changes.content ?? existing.content
      const needStructured = effectiveStructured === undefined && pending.structured !== undefined
      const needContent = effectiveContent.length === 0 && pending.text !== ''
      if (!needStructured && !needContent) return patch
      return {
        op: 'entry.update',
        id: patch.id,
        changes: {
          ...changes,
          ...(needStructured ? { structured: pending.structured } : {}),
          ...(needContent ? { content: [{ type: 'markdown', markdown: pending.text }] } : {}),
        },
      }
    }
    return patch
  }

  /**
   * The plan an agent set through the plan tool: the turn's plan entry takes it, as an agent's own
   * todo list would, or a new entry goes in. False for a session that is not in memory.
   */
  planSet(sessionId: string, items: PlanItem[]): boolean {
    const live = this.host.live.get(sessionId)
    if (!live) return false
    const current = live.scope.planId ? live.thread.byId[live.scope.planId] : undefined
    if (current?.kind === 'plan') {
      this.host.emit(live, [{ op: 'entry.update', id: current.id, changes: { items } }])
      return true
    }
    const id = this.host.nextId(live)
    live.scope.planId = id
    this.host.emit(live, [{ op: 'entry.add', entry: { kind: 'plan', id, items } }])
    return true
  }
}
