// Permissions that a Bot's work asks for.

import { ALREADY_ANSWERED } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import type { BotGrantLevel } from '@shared/bots'
import { resolveBotMcpToolTarget } from '@shared/bot-mcp-grants'
import { cutText } from '@shared/whole-text'
import {
  type FromKettuEvent,
  type FromWorkAsk,
  type ToolKind,
  FROM_EVENT_LABEL_CHARS,
} from '@shared/thread'
import type { BotWorkPermissionSnapshot } from '../sessions/deps'

export interface TrackedWorkPermission {
  botId: string
  botRequestId: string
  workSessionId: string
  workSessionTitle: string
  targetHostId: string | null
  targetHostName: string
  projectPath: string
  projectName: string
  snapshot: BotWorkPermissionSnapshot
  state: 'handling' | 'escalated'
  /** The chat that handed the work out, which is woken for it and shows its card. */
  chatSessionId: string | null
  /** Where the card was added, which can be the main chat after its own chat was archived. */
  escalatedSessionId: string | null
  escalatedEntryId: string | null
  waitingTitle: string | null
  wakeDispatched: boolean
}

export const SETTLED_WORK_PERMISSIONS_KEPT = 512

export function workPermissionKey(workSessionId: string, requestId: string): string {
  return `${workSessionId}:${requestId}`
}

export function isWorkPermissionAlreadySettledError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { code?: unknown; data?: { reason?: unknown } }
  return candidate.code === 'not_found' || candidate.data?.reason === ALREADY_ANSWERED
}

function isToolKindWithinGrantLevel(toolKind: ToolKind, level: BotGrantLevel): boolean {
  if (level === 'full') return true
  if (level === 'read') return toolKind === 'read' || toolKind === 'search'
  if (level === 'write') {
    return (
      toolKind === 'read' || toolKind === 'search' || toolKind === 'edit' || toolKind === 'delete'
    )
  }
  return (
    toolKind === 'read' ||
    toolKind === 'search' ||
    toolKind === 'edit' ||
    toolKind === 'delete' ||
    toolKind === 'execute' ||
    toolKind === 'fetch'
  )
}

export function isSafeWithinWorkCeiling(
  snapshot: BotWorkPermissionSnapshot,
  ceiling: BotGrantLevel,
): boolean {
  if (snapshot.requiresUser) return false
  if (snapshot.reason !== 'other') return false
  if (snapshot.permission.risky) return false
  if (snapshot.permission.risk && snapshot.permission.risk !== 'safe') return false
  return isToolKindWithinGrantLevel(snapshot.toolKind, ceiling)
}

export function defaultWorkWaitingTitle(
  snapshot: BotWorkPermissionSnapshot,
  fallbackTitle: string,
): string {
  const firstQuestion = snapshot.permission.questions?.[0]
  if (firstQuestion?.header?.trim()) return cutText(firstQuestion.header.trim(), 120)
  if (firstQuestion?.question?.trim()) return cutText(firstQuestion.question.trim(), 120)
  if (snapshot.permission.plan !== undefined) return cutText(`Review plan · ${fallbackTitle}`, 120)
  if (snapshot.permission.elicitation) {
    return cutText(`${snapshot.permission.elicitation.server} · ${snapshot.toolTitle}`, 120)
  }
  if (snapshot.toolTitle.trim()) return cutText(snapshot.toolTitle.trim(), 120)
  return cutText(fallbackTitle, 120)
}

/** What a work session's request asks, drawn as an event line in the chat it wakes. */
export function workAskEvent(snapshot: BotWorkPermissionSnapshot): FromKettuEvent {
  const { permission } = snapshot
  let ask: FromWorkAsk = 'permission'
  let label = snapshot.toolTitle
  if (permission.questions && permission.questions.length > 0) {
    ask = 'question'
    label = permission.questions[0]!.question
  } else if (permission.plan !== undefined) {
    ask = 'plan'
    label = ''
  } else if (permission.elicitation) {
    ask = 'elicitation'
    label = permission.elicitation.message
  }
  return { kind: 'work_asks', ask, label: cutText(label.trim(), FROM_EVENT_LABEL_CHARS) }
}

export function formatWorkPermissionWakeup(tracked: TrackedWorkPermission): string {
  const { snapshot } = tracked
  const { permission } = snapshot
  const lines: string[] = [
    `[Work session request] "${tracked.workSessionTitle}" (sessionId=${tracked.workSessionId}, project=${tracked.projectName}, requestId=${snapshot.requestId}) paused and needs a decision.`,
    `Kind: ${snapshot.reason} | Tool: ${snapshot.toolTitle} (${snapshot.toolKind})`,
  ]
  if (snapshot.locations.length > 0) {
    lines.push(`Locations: ${snapshot.locations.map((loc) => loc.path).join(', ')}`)
  }
  if (permission.questions && permission.questions.length > 0) {
    lines.push('Questions:')
    permission.questions.forEach((q, idx) => {
      const opts = q.options.map((o, i) => `[${i}] ${o.label}`).join(', ')
      lines.push(`  Q${idx} (${q.header}): ${q.question}${opts ? ` — options: ${opts}` : ''}`)
    })
  } else if (permission.plan !== undefined) {
    const preview = cutText(permission.plan.markdown, 1200)
    lines.push(`Plan:\n${preview}${permission.plan.markdown.length > 1200 ? '\n…' : ''}`)
  } else if (permission.elicitation) {
    lines.push(
      `MCP elicitation from ${permission.elicitation.server} (${permission.elicitation.kind}): ${permission.elicitation.message}`,
    )
  }
  if (permission.options.length > 0) {
    const opts = permission.options.map((o) => `${o.id} (${o.kind}: ${o.name})`).join(', ')
    lines.push(`Options: ${opts}`)
  }
  if (snapshot.requiresUser) {
    lines.push(
      'This request requires explicit user approval (you cannot approve it yourself). ' +
        'Either reject it with answer_work_request if unnecessary, or write one brief sentence explaining why it needs the user and call escalate_work_request(sessionId, requestId, title).',
    )
  } else {
    lines.push(
      'If you can answer confidently based on the goal and your role, call answer_work_request(sessionId, requestId, ...). ' +
        'Otherwise write one brief sentence explaining why it needs the user and call escalate_work_request(sessionId, requestId, title).',
    )
  }
  return lines.join('\n')
}

/**
 * The MCP tool a snapshot without one names in its title. Antigravity's host resolves the server
 * itself, so none there means no single server, which the title must not stand in for.
 */
export function titleMcpToolTarget(
  snapshot: BotWorkPermissionSnapshot,
): { server: string; tool: string } | null {
  if (harnessOf(snapshot.agentId) === 'antigravity') return null
  return resolveBotMcpToolTarget({
    title: snapshot.toolTitle,
    toolKind: snapshot.toolKind,
    rawInput: snapshot.rawInput,
  })
}
