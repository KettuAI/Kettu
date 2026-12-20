// Context-window overflow detection and compaction capability helpers shared across harnesses.
// Harnesses signal context overflow either directly via usage (used >= size) or through provider
// error codes and messages (Anthropic, OpenAI/Codex, Google/Antigravity, and ACP adapters).

import {
  harnessOf,
  type AgentId,
  type SessionUsage,
  type SlashCommand,
  type UserContent,
} from '@shared/thread'
import { compactsAgy } from './acp/agy-compact'
import type { PromptBlock } from './connection'
import { supportsDshQuery } from './dsh/commands'
import type { HostError } from './errors'

const STRUCTURED_OVERFLOW_CODES = new Set([
  'context_length_exceeded',
  'context_window_exceeded',
  'contextwindowexceeded',
])

const NON_CONTEXT_LIMIT =
  /\b(?:rate[\s_-]?limit|tokens?\s+per\s+minute|tpm|rpm|requests?\s+per\s+minute|usage[\s_-]?limit|quota\s+exceeded|too\s+many\s+requests|insufficient_quota|over\s+10\s*mb|mediaresolve|request\s+inline\s+media\s+budget\s+exceeded|request\s+media\s+exceeds\s+limit\s+\d+|inline\s+media\s+limit)\b|内联媒体上限/i

const OVERFLOW_PATTERNS: readonly RegExp[] = [
  /\bcontext[_\s-]length[_\s-]exceeded\b/i,
  /\bcontext[_\s-]window[_\s-]exceeded\b/i,
  /\bcontextwindowexceeded\b/i,
  /\bmaximum\s+context\s+length\b/i,
  /\bcontext\s+window\s+(?:is\s+full|exceeded|limit)\b/i,
  /\bcontext\s+limit\s+(?:exceeded|reached)\b/i,
  /\bexceeds?\s+(?:the\s+)?(?:model'?s?\s+)?(?:maximum\s+)?context(?:\s+window|\s+length|\s+limit)?\b/i,
  /\bexceeded\s+(?:the\s+)?(?:model'?s?\s+)?(?:maximum\s+)?context(?:\s+window|\s+length|\s+limit)?\b/i,
  /\bprompt\s+is\s+too\s+long\b/i,
  /\binput\s+is\s+too\s+long\b/i,
  /\bconversation\s+is\s+too\s+long\b/i,
  /\bprompt\s+exceeds\s+(?:the\s+)?(?:maximum|max|limit|context|token)/i,
  /\binput\s+length\s+and\s+max_tokens\s+exceed\b/i,
  /\binput\s+token\s+count\b[\s\S]{0,80}\b(?:exceeds?|maximum|limit)\b/i,
  /\bexceeds?\s+the\s+maximum\s+number\s+of\s+tokens\b/i,
  /\btoken\s+count\s+exceeds\b/i,
  /\btokens?\s+exceeds?\s+(?:the\s+)?(?:maximum|max|limit|context)\b/i,
  /\brequest\s+exceeds\s+the\s+maximum\b[\s\S]{0,40}\btokens?\b/i,
  /\btoo\s+many\s+(?:input\s+)?tokens\b/i,
  /\bmaximum\s+prompt\s+length\b/i,
]

const COMPACT_COMMAND = /^\s*\/compact(?:\s|$)/i

/** Whether a session's reported context usage has reached or exceeded 100% of its window. */
export function isContextWindowFull(
  usage: Pick<SessionUsage, 'used' | 'size' | 'pending'> | null | undefined,
): boolean {
  if (!usage || usage.pending === true) return false
  return (
    Number.isFinite(usage.size) &&
    usage.size > 0 &&
    Number.isFinite(usage.used) &&
    usage.used >= usage.size
  )
}

/** Whether a prompt opens with `/compact` (alone or with summarization instructions). */
export function isCompactCommand(content: readonly (UserContent | PromptBlock)[]): boolean {
  const first = content[0]
  return first?.type === 'text' && COMPACT_COMMAND.test(first.text)
}

/** Whether the session's harness supports an agent-native `/compact` slash command. */
export function supportsCompactCommand(
  agentId: AgentId,
  commands: readonly SlashCommand[],
  version?: string | null,
): boolean {
  if (
    commands.some(
      (command) =>
        !command.source && command.kind !== 'skill' && command.name.toLowerCase() === 'compact',
    )
  ) {
    return true
  }
  if (harnessOf(agentId) === 'deepseek') return supportsDshQuery(version)
  return harnessOf(agentId) === 'antigravity' && compactsAgy(version ?? null)
}

/** Whether an error from a harness or model provider indicates context-window overflow. */
export function isContextOverflowError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as Partial<HostError> & {
    kind?: unknown
    message?: unknown
    data?: unknown
  }
  if (
    record.code === 'auth_required' ||
    record.code === 'agent_unavailable' ||
    record.kind === 'auth_required' ||
    record.kind === 'closed'
  ) {
    return false
  }
  if (hasStructuredOverflowCode(record.data)) return true
  const message = typeof record.message === 'string' ? record.message : ''
  const dataText = textOf(record.data)
  const combined = dataText ? `${message}\n${dataText}` : message
  if (!combined.trim()) return false
  if (NON_CONTEXT_LIMIT.test(combined)) return false
  return OVERFLOW_PATTERNS.some((pattern) => pattern.test(combined))
}

function hasStructuredOverflowCode(value: unknown, depth = 0): boolean {
  if (depth > 4 || value === null || value === undefined) return false
  if (typeof value === 'string') {
    return STRUCTURED_OVERFLOW_CODES.has(value.trim().toLowerCase())
  }
  if (typeof value !== 'object') return false
  if (Array.isArray(value)) {
    return value.some((item) => hasStructuredOverflowCode(item, depth + 1))
  }
  const obj = value as Record<string, unknown>
  for (const key of ['codexErrorInfo', 'code', 'type', 'reason', 'error', 'data']) {
    if (key in obj && hasStructuredOverflowCode(obj[key], depth + 1)) return true
  }
  return false
}

function textOf(data: unknown): string {
  if (data === undefined || data === null) return ''
  if (typeof data === 'string') return data
  try {
    return JSON.stringify(data) ?? ''
  } catch {
    return ''
  }
}
