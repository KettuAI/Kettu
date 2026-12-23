// What a failed request of Claude Code asks of the user. Behind a model gateway the CLI calls any
// 401 or 403 a failed authentication, though only the gateway's own words say what it is about.

import { classifyTurnError } from '@shared/plan-limits'
import { AgentRequestError } from '../connection'
import { hasQuotaOrRateLimitJsonError } from '../errors'
import { OUT_OF_CREDIT_DATA } from '../out-of-credit'
import { isTransientOrProxyNetworkError } from '../proxy-health'

/** How Claude Code says a request failed for want of a sign-in. */
const SIGN_IN_TEXT =
  /please run \/login|not logged in|invalid api key|oauth token (has expired|revoked)|authentication_failed/i

/** Words that can only be about the sign-in of a Claude account, whatever the request went to. */
const ACCOUNT_TEXT =
  /not logged in|oauth (?:access |refresh )?token (?:has |is |was )?(?:been )?(?:expired|revoked)/i

const REFUSED_STATUS =
  /\b(?:API Error|HTTP(?:\/[\d.]+)?|status(?:[ _]?code)?)\s*[:=]?\s*\(?(?:401|403)\b/i

/** What the CLI puts around a refusal, which is wrong advice when the key is a gateway's. */
const LOGIN_ADVICE = /^\s*please run \/login\s*·\s*|\s*·\s*please run \/login\s*$/gi

const QUOTA_TEXT = new RegExp(
  [
    'not enough (?:\\w+ )?(?:quota|balance|credits?)',
    '(?:quota|balance|credits?) (?:is |are )?(?:not enough|insufficient|too low|exhausted|exceeded|used up)',
    'insufficient[ _-](?:\\w+[ _-])?(?:quota|balance|credits?|funds)',
    '(?:exceeded|exhausted|out of|no remaining) (?:\\w+ ){0,2}(?:quota|balance|credits?)',
    'quota[_-](?:exceeded|exhausted|reached|not[_-]enough)',
    'pre[_-]?consume[_-]\\w*quota[_-]failed',
    '(?:额度|余额|配额)[^，。,.;；\\n]{0,8}(?:不足|用尽|耗尽|用完|超限)',
    '(?:剩余|可用)(?:额度|余额|配额)(?:不足|为\\s*0)',
    '预扣费额度失败|欠费',
  ].join('|'),
  'i',
)

/** `data` of the error of a request the gateway refused for its key, or for no reason it tells. */
export const PROVIDER_KEY_DATA = { reason: 'provider_key' } as const

/** Whether the gateway refused the request in a way that its key is the first thing to check. */
export function isProviderKeyError(error: unknown): boolean {
  const data = error instanceof AgentRequestError ? error.data : null
  return (data as { reason?: unknown } | null | undefined)?.reason === PROVIDER_KEY_DATA.reason
}

/** Reads the escapes a JSON body may keep its words in. */
const unescaped = (text: string): string =>
  text.replace(/\\+u([0-9a-f]{4})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)))

/**
 * Classifies whether a Claude Code turn error requires sign-in.
 * Checks structured JSON `type`/`code` for quota or rate-limit rejections first so HTTP 403
 * gateway quota errors (which the CLI may tag as `authentication_failed`) stay ordinary errors.
 */
export function isClaudeSignInError(
  failure: string | null,
  text: string,
  notice?: string | null,
): boolean {
  const said = notice && notice !== text ? [text, notice] : [text]
  if (said.some(hasQuotaOrRateLimitJsonError)) return false
  if (said.some(isTransientOrProxyNetworkError)) return false
  return failure === 'authentication_failed' || SIGN_IN_TEXT.test(text)
}

export interface FailedRequest {
  /** The kind of error the CLI gave the assistant message, such as `authentication_failed`. */
  failure: string | null
  text: string
  notice?: string | null
  /** The session's requests go to a model gateway rather than to Anthropic. */
  gateway: boolean
  /** The gateway is a provider of Kettu's, so no sign-in of Claude Code's has a part in it. */
  kettuProvider: boolean
}

/** The error a turn fails with. `code` is the JSON-RPC code when it is no sign-in. */
export function claudeRequestError(request: FailedRequest, code?: number): AgentRequestError {
  const { failure, text, notice, gateway, kettuProvider } = request
  const signIn = isClaudeSignInError(failure, text, notice)
  if (gateway) {
    const said = unescaped(notice && notice !== text ? `${text}\n${notice}` : text)
    const words = text.replace(LOGIN_ADVICE, '') || text
    const { kind } = classifyTurnError(said)
    if (kind !== 'concurrency_limit' && REFUSED_STATUS.test(said) && QUOTA_TEXT.test(said)) {
      return new AgentRequestError('agent_error', words, undefined, OUT_OF_CREDIT_DATA)
    }
    const toldApart =
      hasQuotaOrRateLimitJsonError(said) ||
      isTransientOrProxyNetworkError(said) ||
      kind === 'content_restricted' ||
      kind === 'concurrency_limit' ||
      kind === 'quota_exhausted'
    const account = !kettuProvider && ACCOUNT_TEXT.test(said)
    if (!toldApart && !account && (signIn || REFUSED_STATUS.test(said))) {
      return new AgentRequestError('agent_error', words, undefined, PROVIDER_KEY_DATA)
    }
  }
  return signIn
    ? new AgentRequestError('auth_required', text)
    : new AgentRequestError('agent_error', text, code)
}
