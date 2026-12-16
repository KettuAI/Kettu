// Detector and localized formatter for Google Antigravity's per-request inline media budget
// errors (24 MiB / 25,165,824 base64 bytes). Prior to agy 1.5.32, exceeding this budget also
// blocks follow-up text turns and /compact; agy 1.5.32+ degrades older media to text descriptors.

import { t } from '../i18n'
import { compareVersions, normalizeVersion } from '../versions'
import { formatRpcErrorMessage } from './rpc-error'

/** Minimum Antigravity CLI version that degrades older inline media past the per-request budget. */
export const AGY_MEDIA_BUDGET_DEGRADE_VERSION = '1.5.32'

const DEFAULT_AGENT_NAME = 'Google Antigravity'
const DEFAULT_MEDIA_LIMIT = '24 MiB'
const BYTES_PER_KIB = 1024
const BYTES_PER_MIB = 1024 * 1024

const AGY_INLINE_MEDIA_BUDGET_RE =
  /mediaresolve:\s*request\s+inline\s+media\s+budget\s+exceeded|request\s+inline\s+media\s+budget\s+exceeded|request\s+media\s+exceeds\s+limit\s+\d+/i

const AGY_MEDIA_LIMIT_BYTES_RE = /request\s+media\s+exceeds\s+limit\s+(\d+)\b/i

/** Whether a raw error or warning text reports Antigravity's inline media budget limit. */
export function isAgyInlineMediaBudgetError(text: string): boolean {
  return AGY_INLINE_MEDIA_BUDGET_RE.test(text)
}

/** Formats the byte limit reported by an inline media budget error, falling back to `24 MiB`. */
export function formatAgyMediaLimit(text: string): string {
  const match = AGY_MEDIA_LIMIT_BYTES_RE.exec(text)
  if (!match) return DEFAULT_MEDIA_LIMIT
  const bytes = Number(match[1])
  if (!Number.isFinite(bytes) || bytes <= 0) return DEFAULT_MEDIA_LIMIT
  if (bytes % BYTES_PER_MIB === 0) return `${bytes / BYTES_PER_MIB} MiB`
  const mib = bytes / BYTES_PER_MIB
  if (mib >= 0.1) return `${Number(mib.toFixed(1))} MiB`
  if (bytes >= BYTES_PER_KIB) return `${Math.round(bytes / BYTES_PER_KIB)} KiB`
  return `${bytes} B`
}

/** Whether the detected Antigravity CLI version degrades older inline media past the budget. */
export function agyVersionDegradesInlineMedia(version: string | null | undefined): boolean {
  const normalized = normalizeVersion(version)
  if (!normalized) return false
  return compareVersions(normalized, AGY_MEDIA_BUDGET_DEGRADE_VERSION) >= 0
}

/** Builds localized user-facing guidance for an Antigravity inline media budget error. */
export function formatAgyInlineMediaBudgetError(params: {
  agent?: string | null
  version?: string | null
  rawMessage: string
}): string {
  const agent = params.agent?.trim() || DEFAULT_AGENT_NAME
  const limit = formatAgyMediaLimit(params.rawMessage)
  if (agyVersionDegradesInlineMedia(params.version)) {
    return t('agent.antigravityMediaBudgetExceeded', { agent, limit })
  }
  const normalized = normalizeVersion(params.version)
  if (normalized) {
    return t('agent.antigravityMediaBudgetUpgradeVersion', {
      agent,
      limit,
      version: normalized,
      minVersion: AGY_MEDIA_BUDGET_DEGRADE_VERSION,
    })
  }
  return t('agent.antigravityMediaBudgetUpgrade', {
    agent,
    limit,
    minVersion: AGY_MEDIA_BUDGET_DEGRADE_VERSION,
  })
}

/** Extracts and formats an Antigravity inline media budget error from a JSON-RPC error payload. */
export function agyInlineMediaBudgetErrorText(
  error: { message: string; data?: unknown },
  options: { agent?: string | null; version?: string | null } = {},
): string | null {
  const details = (error.data as { details?: unknown } | null)?.details
  const formatted = formatRpcErrorMessage(error)
  const candidates = [...(typeof details === 'string' ? [details] : []), formatted, error.message]
  for (const text of candidates) {
    if (typeof text === 'string' && isAgyInlineMediaBudgetError(text)) {
      return formatAgyInlineMediaBudgetError({
        agent: options.agent,
        version: options.version,
        rawMessage: text,
      })
    }
  }
  return null
}

/** Rewrites an Antigravity error notice carrying a raw inline media budget error into friendly text. */
export function rewriteAgyMediaBudgetNotice(
  notice: { title: string; description?: string | null },
  options: { agent?: string | null; version?: string | null } = {},
): { title: string; description: string | undefined; message: string } | null {
  const description = typeof notice.description === 'string' ? notice.description : ''
  const combined = description ? `${notice.title}\n${description}` : notice.title
  if (!isAgyInlineMediaBudgetError(combined)) return null
  const friendly = formatAgyInlineMediaBudgetError({
    agent: options.agent,
    version: options.version,
    rawMessage: combined,
  })
  if (description && !isAgyInlineMediaBudgetError(notice.title)) {
    return { title: notice.title, description: friendly, message: friendly }
  }
  return { title: friendly, description: undefined, message: friendly }
}
