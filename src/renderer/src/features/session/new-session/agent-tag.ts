// The one short tag New session's agent menu writes at the end of a row: what stops the agent from
// starting a session now, or would soon.

import { accountBalances } from '@shared/account-balances'
import type { AgentStatus, PlanLimit, ProviderBalance } from '@shared/agent-host'
import { decodeProviderModelChoice } from '@shared/agent-providers'
import { holdingLimit, limitsHoldingModel, summarizeAgentPlanLimits } from '@shared/plan-limits'
import type { ConfigOption } from '@shared/thread'
import { balanceTotal } from '@renderer/features/account/model'
import { harnessProblem } from '@renderer/features/agents/harness-problem'
import { usesModelProviders } from '@renderer/features/agents/readiness'
import {
  limitPhrase,
  limitShort,
  limitShortScope,
  planBalance,
  resetDay,
  resetTime,
} from '@renderer/lib/format'
import { i18n } from '@renderer/lib/i18n'
import { limitPercent, type LimitView } from '@renderer/lib/plan-limit'
import { joinPlanTier, planTier } from '@renderer/lib/plan-tier'
import { agentNeed } from './start-options'
import type { LineTone } from './picker'

export interface TagScopeSplit {
  before: string
  name: string
  after: string
}

export interface AgentTag {
  text: string
  tone: LineTone
  /** The whole sentence, shown while the pointer rests on the tag; null where the tag says all. */
  title: string | null
  /**
   * `text` split around the model, group or pool of a window, the one part that gives way when the
   * row is tight; null where the tag names none.
   */
  scope: TagScopeSplit | null
  /** Compact status for plan limit tags (e.g. "8% left" or "Used up"); null for non-limit tags. */
  compact: string | null
}

const tag = (text: string, tone: LineTone, title: string | null): AgentTag => ({
  text,
  tone,
  title,
  scope: null,
  compact: null,
})

/** Split a limit tag around its model or pool name so tight rows can truncate only that part. */
function splitScope(text: string, anchor: string, scope: string | null): TagScopeSplit | null {
  if (!scope) return null
  const start = text.indexOf(anchor)
  if (start < 0) return null
  const end = start + anchor.length
  const scopeStart = end - scope.length
  if (scopeStart < start || text.slice(scopeStart, end) !== scope) return null
  return {
    before: text.slice(0, scopeStart),
    name: scope,
    after: text.slice(end),
  }
}

/** A window without its OpenCode provider, whose models are the only ones it holds back. */
function plain(limit: PlanLimit): PlanLimit {
  if (!limit.window.includes(':')) return limit
  const label = limit.label.split(' · ').at(-1) ?? limit.label
  return { ...limit, window: limit.window.slice(limit.window.indexOf(':') + 1), label }
}

/** The model's provider, which an OpenCode model value starts with: `deepseek/deepseek-v4-pro`. */
function providerOf(model: ConfigOption | undefined): string | null {
  if (typeof model?.value !== 'string') return null
  const slash = model.value.indexOf('/')
  return slash > 0 ? model.value.slice(0, slash) : null
}

/** Whether there are balances and none is left. */
const spent = (balances: readonly ProviderBalance[]): boolean =>
  balances.length > 0 && balances.every((balance) => balance.amount <= 0)

/**
 * Whether the agent is paid from a balance alone and it is used up: DeepSeek Harness on the
 * official key, and OpenCode on a DeepSeek or OpenRouter model. A balance beside a plan, such as
 * add-on credits, or a wallet of an account does not count.
 */
function balanceUsedUp(status: AgentStatus, model: ConfigOption | undefined): boolean {
  if (status.harnessId === 'deepseek') {
    const { balance } = status
    return (
      status.account?.kind === 'api_key' && balance?.state === 'ready' && spent(balance.balances)
    )
  }
  if (status.harnessId === 'opencode') {
    const provider = providerOf(model)
    if (provider !== 'deepseek' && provider !== 'openrouter') return false
    const usage = status.providers?.find((p) => p.id === provider)?.usage
    return usage?.state === 'ready' && spent(usage.balances)
  }
  return false
}

/** The limits that can hold back the model: an OpenCode provider's windows only its own models. */
export function limitsOf(
  status: AgentStatus,
  limits: readonly PlanLimit[],
  model: ConfigOption | undefined,
): readonly PlanLimit[] {
  if (status.harnessId === 'opencode') {
    const provider = providerOf(model)
    if (!provider) return []
    const prefix = `${provider}:`
    const overage = `${prefix}overage`
    return limits.filter((limit) => limit.window.startsWith(prefix) && limit.window !== overage)
  }
  // Extra usage is no plan window: it says nothing of whether the plan lets a session start.
  return limits.filter((limit) => limit.window !== 'overage')
}

/**
 * The tag of an agent's row, the first of these that applies: a version Kettu's checks reject,
 * what the agent needs before it starts, a used-up balance, a sign-in past its end, a used-up plan
 * window that extra usage covers, a used-up plan window, a window at 90% or more, a sign-in that
 * ends soon. `limits` are the account's newest reading and `model` the one a new session starts
 * on, since a window of another model does not hold it back. Null when nothing is wrong.
 */
export function agentTag(
  status: AgentStatus,
  options: {
    now: number
    view: LimitView
    limits: readonly PlanLimit[]
    model: ConfigOption | undefined
    officialDisabled?: boolean
    hasBoundProvider?: boolean
  },
): AgentTag | null {
  const { now, view, model, officialDisabled = false, hasBoundProvider = false } = options
  const t = i18n.t.bind(i18n)
  const need = agentNeed(status)
  // An outdated program is told to update before its version is called unsupported.
  const warning = need === 'update' ? null : status.versionWarning
  if (warning) {
    return tag(
      t('session:newSession.picker.tag.unsupported'),
      'attention',
      t(
        warning.broken || !warning.supported
          ? 'session:newSession.picker.versionBroken'
          : 'session:newSession.picker.versionUnsupported',
        { version: warning.version },
      ),
    )
  }
  if (need === 'update') {
    const task = status.task?.kind === 'update' ? status.task : null
    if (task?.state === 'running')
      return tag(t('session:newSession.picker.tag.updating'), 'muted', null)
    const failed = task?.state === 'failed' && task.error ? task.error : null
    return tag(
      t('session:newSession.picker.tag.update'),
      failed ? 'danger' : 'attention',
      failed ?? t('session:newSession.picker.needsUpdate', { problem: t('agents:problem.tooOld') }),
    )
  }
  if (need === 'blocked') {
    const problem = harnessProblem(status)
    return tag(
      t('session:newSession.picker.tag.fix'),
      'danger',
      t('session:newSession.picker.needsFix', { problem: problem?.text ?? '' }),
    )
  }
  if (need === 'failed') {
    return tag(
      t('session:newSession.picker.tag.failed'),
      'danger',
      t('session:newSession.picker.failed'),
    )
  }
  if (need === 'installing')
    return tag(t('session:newSession.picker.tag.installing'), 'muted', null)
  if (need === 'setup') {
    return tag(
      t('session:newSession.picker.tag.setsUp'),
      'muted',
      t('session:newSession.agentMenu.setsUp'),
    )
  }
  if (officialDisabled) {
    if (!hasBoundProvider) {
      return tag(
        t('session:newSession.picker.tag.noModelSources'),
        'attention',
        t('session:newSession.picker.noModelSources'),
      )
    }
    return null
  }
  if (need === 'sign-in') {
    if (hasBoundProvider) return null
    const modelProviders = usesModelProviders(status)
    return tag(
      t(
        modelProviders
          ? 'session:newSession.picker.tag.addProvider'
          : 'session:newSession.picker.tag.signIn',
      ),
      'attention',
      t(
        modelProviders
          ? 'session:newSession.picker.noProvider'
          : 'session:newSession.picker.signedOut',
      ),
    )
  }
  if (balanceUsedUp(status, model)) {
    return tag(
      t('session:newSession.picker.tag.noBalance'),
      'danger',
      t('session:newSession.picker.balanceUsedUp'),
    )
  }
  const held = holdingLimit(limitsOf(status, options.limits, model), model, now)
  return held ? heldLimitTag(held, now, view) : null
}

function heldLimitTag(
  held: { limit: PlanLimit; reached: boolean },
  now: number,
  view: LimitView,
): AgentTag {
  const t = i18n.t.bind(i18n)
  const limit = plain(held.limit)
  const window = limitShort(limit)
  const scope = limitShortScope(limit)
  const phrase = limitPhrase(limit)
  if (held.reached && limit.extraUsage) {
    const label = t('session:newSession.picker.tag.extraUsage')
    return {
      text: label,
      tone: 'attention',
      title: t('session:newSession.picker.limitExtraUsage', { limit: phrase }),
      scope: null,
      compact: label,
    }
  }
  if (held.reached) {
    const at = limit.resetsAt
    const time = at === null ? null : resetDay(at, now)
    const text =
      time === null
        ? t('session:newSession.picker.tag.usedUp', { window })
        : t('session:newSession.picker.tag.resets', { window, time })
    return {
      text,
      tone: 'danger',
      title:
        at === null
          ? t('session:newSession.picker.limitUsedUp', { limit: phrase })
          : t('session:newSession.picker.limitReachedResets', {
              limit: phrase,
              time: resetTime(at, now),
            }),
      scope: splitScope(text, window, scope),
      compact: t('session:newSession.picker.tag.compactUsedUp'),
    }
  }
  const percent = limitPercent(limit, view)
  const key = view === 'left' ? 'left' : 'used'
  const compactKey = view === 'left' ? 'compactLeft' : 'compactUsed'
  const text = t(`session:newSession.picker.tag.${key}`, { window, percent })
  return {
    text,
    tone: 'attention',
    title: t(`session:newSession.picker.limit.${key}`, { limit: phrase, percent }),
    scope: splitScope(text, window, scope),
    compact: t(`session:newSession.picker.tag.${compactKey}`, { percent }),
  }
}

function balanceUnit(unit: string): string {
  if (unit === 'credits') return i18n.t('usage:limits.units.credits')
  if (unit === 'requests') return i18n.t('usage:limits.units.premiumRequests')
  return unit
}

function quotaBalances(
  status: AgentStatus,
  model: ConfigOption | undefined,
): readonly ProviderBalance[] {
  if (status.harnessId === 'opencode') {
    const provider = providerOf(model)
    if (!provider) return []
    const usage = status.providers?.find((p) => p.id === provider)?.usage
    return usage?.state === 'ready' ? usage.balances : []
  }
  return accountBalances(status)
}

export interface AgentQuotaLine {
  text: string
  tone: LineTone
}

/**
 * Current plan-limit or pay-as-you-go balance summary line for the rail hover tooltip, shown at
 * every usage level: warning tone at >= 90% or exhausted, muted tone otherwise.
 */
export function agentQuotaLine(
  status: AgentStatus,
  options: {
    now: number
    view: LimitView
    limits: readonly PlanLimit[]
    model: ConfigOption | undefined
    officialDisabled?: boolean
  },
): AgentQuotaLine | null {
  const { now, view, model, officialDisabled = false } = options
  const need = agentNeed(status)
  const hasNativeProviders = usesModelProviders(status) || Boolean(status.providers?.length)
  const isProviderModel =
    typeof model?.value === 'string' && decodeProviderModelChoice(model.value) !== null
  if (
    officialDisabled ||
    isProviderModel ||
    Boolean(status.versionWarning) ||
    need !== null ||
    (!hasNativeProviders && (!status.account || status.account.kind === 'none'))
  ) {
    return null
  }
  const t = i18n.t.bind(i18n)
  if (balanceUsedUp(status, model)) {
    return { text: t('session:newSession.picker.balanceUsedUp'), tone: 'danger' }
  }
  const applicable = limitsOf(status, options.limits, model)
  const held = holdingLimit(applicable, model, now)
  if (held) {
    const heldTag = heldLimitTag(held, now, view)
    return { text: heldTag.title ?? heldTag.text, tone: heldTag.tone }
  }
  const hasModel = typeof model?.value === 'string' && model.value.trim() !== ''
  const scoped = hasModel ? limitsHoldingModel(applicable, model) : applicable
  const primary = summarizeAgentPlanLimits(scoped, {
    harnessId: status.harnessId,
    now,
    model,
  }).primary
  if (primary) {
    const limit = plain(primary)
    const percent = limitPercent(limit, view)
    if (percent !== null) {
      const key = view === 'left' ? 'left' : 'used'
      return {
        text: t(`session:newSession.picker.limit.${key}`, { limit: limitPhrase(limit), percent }),
        tone: 'muted',
      }
    }
    if (limit.amount) {
      const { amount } = limit
      const showLeft = view === 'left' && amount.total > 0
      const value = Math.max(0, showLeft ? amount.total - amount.used : amount.used)
      const key = showLeft ? 'amountLeft' : 'amountUsed'
      return {
        text: t(`session:newSession.picker.limit.${key}`, {
          limit: limitPhrase(limit),
          amount: planBalance(value, amount.unit, balanceUnit(amount.unit)),
        }),
        tone: 'muted',
      }
    }
  }
  const balance = balanceTotal(quotaBalances(status, model))
  if (!balance) return null
  return {
    text: t('composer:providers.balanceShort', {
      amount: planBalance(balance.amount, balance.currency, balanceUnit(balance.currency)),
    }),
    tone: 'muted',
  }
}

export interface AgentPickerRow {
  /** Short plan tier from `planTier`, e.g. "Max", "Ultra", "AI Ultra", "Plus". */
  tier: string | null
  /** Account text for line two: email for subscriptions, label for API key/gateway/external. */
  account: string | null
  /** True when no account is set and sign-in is required. */
  signedOut: boolean
  /** Full account and plan name shown in line two's tooltip; null when nothing is shown. */
  tooltip: string | null
}

/** Secondary-line data for an agent row in New session's agent menu. */
export function agentPickerRow(
  status: Pick<AgentStatus, 'account' | 'signIn' | 'modelProviders'>,
): AgentPickerRow {
  const account = status.account
  if (!account || account.kind === 'none') {
    return {
      tier: null,
      account: null,
      signedOut: status.signIn === 'required' && !usesModelProviders(status),
      tooltip: null,
    }
  }
  const label = account.label.trim() || null
  const email = account.email?.trim() || null
  if (account.kind === 'account') {
    const tier = planTier(account)
    const fullPlan = label ? joinPlanTier(label, account.tier) : null
    const parts = [email, fullPlan].filter((part): part is string => Boolean(part))
    return {
      tier,
      account: email,
      signedOut: false,
      tooltip: tier !== null || email !== null ? parts.join(' · ') || null : null,
    }
  }
  const parts =
    email && label && email !== label
      ? [email, label]
      : [label ?? email].filter((part): part is string => Boolean(part))
  return {
    tier: null,
    account: label,
    signedOut: false,
    tooltip: label !== null ? parts.join(' · ') || null : null,
  }
}
