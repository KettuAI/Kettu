import { t } from '../i18n'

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
