// A model provider refusing a request because the account has no credit left. ACP has no error
// for it: the adapters pass the provider's reply on as an internal error, so its words decide.

import type { HostError } from './errors'

/** Each provider's words for it, compared without case; one added needs a real error from it. */
const PHRASES = [
  'insufficient balance', // DeepSeek
  'credit balance is too low', // Anthropic
  'ai credits balance is too low', // Antigravity
  'insufficient_quota', // OpenAI
  'exceeded your current quota', // OpenAI
]

const PAYMENT_REQUIRED = 402

/** `data` of an error whose agent has already read the reply as want of credit. */
export const OUT_OF_CREDIT_DATA = { reason: 'out_of_credit' } as const

export function isOutOfCredit(error: Pick<HostError, 'code' | 'message' | 'data'>): boolean {
  if (error.code !== 'agent_error') return false
  const data = (error.data as { data?: unknown } | undefined)?.data
  if (statusOf(data) === PAYMENT_REQUIRED) return true
  if ((data as { reason?: unknown } | null | undefined)?.reason === OUT_OF_CREDIT_DATA.reason) {
    return true
  }
  const text = `${error.message}\n${textOf(data)}`.toLowerCase()
  return PHRASES.some((phrase) => text.includes(phrase))
}

function statusOf(data: unknown): unknown {
  if (typeof data !== 'object' || data === null) return undefined
  const { status, statusCode } = data as { status?: unknown; statusCode?: unknown }
  return status ?? statusCode
}

function textOf(data: unknown): string {
  if (data === undefined) return ''
  if (typeof data === 'string') return data
  try {
    return JSON.stringify(data) ?? ''
  } catch {
    return ''
  }
}
