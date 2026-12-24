// What Muse waits for the user to allow: a request its assistant wants to make to the outside.
// The rules follow mused 0.2.2 (MIT, Copyright (c) 2026 yodeput),
// https://github.com/yodeput/mused/blob/v0.2.2/crates/mused-acp/src/streaming.rs

import { list, record, text, type ExternalAsk, type ExternalAskOption, type Json } from '../types'

const OPTIONS: ExternalAskOption[] = [
  { id: 'allow_once', name: null, kind: 'allow_once' },
  { id: 'allow_always', name: null, kind: 'allow_always' },
  { id: 'reject_once', name: null, kind: 'reject_once' },
]

const DECISIONS: Readonly<Record<string, Json>> = {
  allow_once: { decision: 'allow_once' },
  allow_always: { decision: 'allow_always', scope: 'domain' },
  reject_once: { decision: 'reject_once' },
}

/** What to send for the option the user picked; a refusal for one that was never offered. */
export function approvalDecision(optionId: string): Json {
  return DECISIONS[optionId] ?? { decision: 'reject_once' }
}

function idOf(approval: Json): string | null {
  for (const value of [approval.approval_id, approval.id]) {
    if (typeof value === 'number') return String(value)
    if (text(value)) return (value as string).trim()
  }
  return null
}

const traceOf = (value: unknown): Json => {
  if (typeof value !== 'string') return record(value)
  try {
    return record(JSON.parse(value))
  } catch {
    return {}
  }
}

/** The conversation an approval belongs to; null when it names none. */
export function approvalSession(approval: Json): string | null {
  for (const place of [
    traceOf(approval.runtime_request_trace),
    approval,
    traceOf(approval.metadata),
  ]) {
    const id = text(place.thread_id) ?? text(place.session_id) ?? text(place.chat_id)
    if (id) return id.trim()
  }
  return null
}

/** The approvals still open whose conversation `belongs`. */
export function pendingApprovals(
  answer: unknown,
  belongs: (session: string | null) => boolean,
): ExternalAsk[] {
  const body = record(answer)
  const items = Array.isArray(answer)
    ? list(answer)
    : ([body.approvals, body.pending, body.items].map(list).find((found) => found.length > 0) ?? [])
  return items.flatMap((item): ExternalAsk[] => {
    const id = idOf(item)
    const status = text(item.status)?.trim().toLowerCase() ?? 'pending'
    if (!id || status !== 'pending' || !belongs(approvalSession(item))) return []
    const method = (text(item.method) ?? text(item.http_method))?.trim().toUpperCase()
    const place = text(item.url) ?? text(item.domain) ?? text(item.host) ?? text(item.target)
    const detail = text(item.reason) ?? text(item.description) ?? ''
    const title = [method, place].filter(Boolean).join(' ')
    return [{ id, title: title || id, detail, options: OPTIONS }]
  })
}
