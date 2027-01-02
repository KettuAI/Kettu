import { t } from '../i18n'
import { findMessageEntryId, type MapperContext, type MapperOutput } from '../session-updates'
import type { ResultMessage, UserMessage } from './sdk'

export interface RetryState {
  failedCalls?: Set<string>
  beforeRetry?: Set<string>
}

/** A tool result or a retry starts a new attempt. Only a subsequent reply can complete it. */
export function noteRetry(turn: RetryState & { lastReply: unknown }, user: UserMessage): void {
  if (user.parent_tool_use_id || user.agent_id) return
  if (user.refusal_retry === true && !user.isReplay) {
    turn.lastReply = null
    // The final result can include denials from every attempt in this segment.
    if (turn.failedCalls) {
      const previous = (turn.beforeRetry ??= new Set())
      for (const id of turn.failedCalls) previous.add(id)
    }
    turn.failedCalls = undefined
  }
  if (!Array.isArray(user.message.content)) return
  for (const block of user.message.content) {
    if (block.type !== 'tool_result') continue
    turn.lastReply = null
    if (user.isReplay || !('is_error' in block) || block.is_error !== true) continue
    const id = block.tool_use_id
    if (typeof id === 'string' && id) (turn.failedCalls ??= new Set()).add(id)
  }
}

// Claude Code can carry an unchecked call from the stopped attempt into the retry's result.
// Consume the evidence even for a pre-steer result so it cannot excuse a later failure.
export function takeUncheckedRetry(turn: RetryState, result: ResultMessage): string | null {
  const calls = turn.beforeRetry
  turn.beforeRetry = turn.failedCalls = undefined
  const { errors, permission_denials: denials } = result
  if (
    !calls ||
    !result.is_error ||
    result.stop_reason !== 'end_turn' ||
    result.terminal_reason !== 'completed' ||
    !Array.isArray(errors) ||
    errors.length !== 1 ||
    typeof errors[0] !== 'string' ||
    !errors[0].trimEnd().endsWith('[auto_mode_unchecked]') ||
    !Array.isArray(denials) ||
    !denials.length
  )
    return null
  const tools = new Set<string>()
  for (const d of denials) {
    if (
      !calls.has(d?.tool_use_id) ||
      (d.auto_mode_unchecked !== 'no_verdict' && d.auto_mode_unchecked !== 'no_check_in_session') ||
      typeof d.tool_name !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(d.tool_name)
    )
      return null
    tools.add(d.tool_name)
  }
  return [...tools].join(', ')
}

const REPLIES_LIMIT = 200

/** The API message behind each of Claude Code's own message ids, for the replies it takes back. */
export class RepliesByUuid {
  private readonly messageIds = new Map<string, string>()

  note(uuid: unknown, messageId: string | null): void {
    if (typeof uuid !== 'string' || uuid === '' || messageId === null) return
    this.messageIds.set(uuid, messageId)
    if (this.messageIds.size > REPLIES_LIMIT) {
      this.messageIds.delete(this.messageIds.keys().next().value!)
    }
  }

  /** Takes the replies and thoughts of the messages with these ids off the thread. */
  retract(ctx: MapperContext, uuids: unknown): MapperOutput {
    const entryIds = (Array.isArray(uuids) ? uuids : []).flatMap((uuid) => {
      const messageId = this.messageIds.get(String(uuid))
      return [
        findMessageEntryId(ctx, 'agent', messageId),
        findMessageEntryId(ctx, 'thought', messageId),
      ].filter((id) => id !== null)
    })
    return { patches: [], effects: entryIds.length > 0 ? [{ kind: 'retract', entryIds }] : [] }
  }
}

/** Why safeguards refused, in Kettu's words, then in the API's when it explains itself. */
export function refusalReasons(message: Readonly<Record<string, unknown>>): string[] {
  const raw = message.api_refusal_explanation
  const explanation = typeof raw === 'string' && raw !== '' ? raw.trim() : null
  return [refusalReason(message.api_refusal_category), ...(explanation ? [explanation] : [])]
}

/** The API may name categories added after this version, or none. */
function refusalReason(category: unknown): string {
  switch (category) {
    case 'cyber':
      return t('claude.refusal.reason.cyber')
    case 'cryptanalysis':
      return t('claude.refusal.reason.cryptanalysis')
    case 'bio':
      return t('claude.refusal.reason.bio')
    case 'frontier_llm':
      return t('claude.refusal.reason.frontierLlm')
    case 'reasoning_extraction':
      return t('claude.refusal.reason.reasoningExtraction')
    default:
      return t('claude.refusal.reason.other')
  }
}

export function refusalDetails(reasons: readonly string[], text: string | null): string {
  const said = text?.trim()
  return [...reasons, ...(said ? [said] : [])].join('\n\n')
}
