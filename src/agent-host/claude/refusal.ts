import { t } from '../i18n'
import { findMessageEntryId, type MapperContext, type MapperOutput } from '../session-updates'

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
