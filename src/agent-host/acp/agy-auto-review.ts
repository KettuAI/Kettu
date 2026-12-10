// Antigravity CLI (agy 1.5.25+) ACP `autoReview` approval metadata parser and policy helpers.
//
// Wire shape attached on `tool_call` updates (`update._meta`) and `session/request_permission`
// requests (`params._meta` and/or `params.toolCall._meta`):
//   {
//     antigravity: {
//       autoReview: {
//         decision: 'approved' | 'escalated',
//         mode?: 'auto' | 'accept-edits' | 'default' | string,
//         trigger?: {
//           type:
//             | 'effective_grant'
//             | 'default_grant'
//             | 'cross_project_isolation'
//             | 'secure_mode'
//             | 'default_fallback'
//             | 'force_ask_hook'
//             | string,
//           detail?: string,
//         },
//       },
//     },
//   }

import type { ToolAutoReview, ToolAutoReviewTrigger } from '@shared/thread'

/** Known trigger types reported by agy 1.5.25+ `autoReview`. */
export const KNOWN_AUTO_REVIEW_TRIGGERS = new Set([
  'effective_grant',
  'default_grant',
  'cross_project_isolation',
  'secure_mode',
  'default_fallback',
  'force_ask_hook',
])

/**
 * Upstream escalation triggers that represent an explicit policy, hook, or security boundary.
 * Kettu's managed Auto mode runs agy in `default` mode, where ordinary edits/commands report
 * `default_grant` / `default_fallback`; those soft defaults remain subject to Kettu's Auto
 * policy, whereas hard upstream escalations are never silently auto-allowed.
 */
const HARD_ESCALATION_TRIGGERS = new Set([
  'force_ask_hook',
  'secure_mode',
  'cross_project_isolation',
  'effective_grant',
])

/** Triggers that must not synthesize a reusable "Allow in this session" grant button. */
const NO_SESSION_GRANT_TRIGGERS = new Set(['force_ask_hook', 'secure_mode', 'effective_grant'])

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed !== '' ? trimmed : undefined
}

function parseTrigger(raw: unknown): ToolAutoReviewTrigger | undefined {
  const obj = record(raw)
  if (!obj) return undefined
  const type = nonEmptyString(obj.type)
  if (!type) return undefined
  const detail = nonEmptyString(obj.detail)
  return detail !== undefined ? { type, detail } : { type }
}

/** Extracts `_meta.antigravity.autoReview` from an ACP update or request `_meta` object. */
export function parseAutoReview(meta: unknown): ToolAutoReview | null {
  const antigravity = record(record(meta)?.antigravity)
  const raw = record(antigravity?.autoReview)
  if (!raw) return null
  const decision = raw.decision
  if (decision !== 'approved' && decision !== 'escalated') return null
  const mode = nonEmptyString(raw.mode)
  const trigger = parseTrigger(raw.trigger)
  return {
    decision,
    ...(mode !== undefined ? { mode } : {}),
    ...(trigger !== undefined ? { trigger } : {}),
  }
}

/**
 * Reads `autoReview` from `session/request_permission` params, preferring top-level `params._meta`
 * and falling back to (or filling omitted `mode`/`trigger` from) `params.toolCall._meta`.
 */
export function readPermissionAutoReview(params: {
  _meta?: unknown
  toolCall?: { _meta?: unknown } | null
}): ToolAutoReview | null {
  const primary = parseAutoReview(params._meta)
  const secondary = parseAutoReview(params.toolCall?._meta)
  if (!primary) return secondary
  if (!secondary) return primary
  const mode = primary.mode ?? secondary.mode
  const trigger = primary.trigger ?? secondary.trigger
  return {
    decision: primary.decision,
    ...(mode !== undefined ? { mode } : {}),
    ...(trigger !== undefined ? { trigger } : {}),
  }
}

/**
 * Whether `review` represents a hard upstream escalation (hook, secure mode, project isolation,
 * or explicit grant/ask rule) that Kettu's managed Auto mode must never auto-allow.
 */
export function isHardAutoReviewEscalation(review: ToolAutoReview | null | undefined): boolean {
  return (
    review?.decision === 'escalated' &&
    review.trigger !== undefined &&
    HARD_ESCALATION_TRIGGERS.has(review.trigger.type)
  )
}

/** Whether `review` forbids offering a session-wide allow shortcut on the permission card. */
export function forbidsAutoReviewSessionGrant(review: ToolAutoReview | null | undefined): boolean {
  return (
    review?.decision === 'escalated' &&
    review.trigger !== undefined &&
    NO_SESSION_GRANT_TRIGGERS.has(review.trigger.type)
  )
}
