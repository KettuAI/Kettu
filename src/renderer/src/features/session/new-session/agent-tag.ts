// The one short tag New session's agent menu writes at the end of a row: what stops the agent from
// starting a session now, or would soon.

import type { AgentStatus, PlanLimit, ProviderBalance } from '@shared/agent-host'
import { holdingLimit, windowParts } from '@shared/plan-limits'
import type { ConfigOption } from '@shared/thread'
import { harnessProblem } from '@renderer/features/agents/harness-problem'
import { usesModelProviders } from '@renderer/features/agents/readiness'
import { agentSignInEnd, signInEndSentence } from '@renderer/features/agents/sign-in-end'
import {
  limitPhrase,
  limitShort,
  limitShortScope,
  limitWindowName,
  resetDay,
  resetTime,
} from '@renderer/lib/format'
import { i18n } from '@renderer/lib/i18n'
import { limitPercent, type LimitView } from '@renderer/lib/plan-limit'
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
  /** 仅套餐限额类标签提供：第一行右侧展示的紧凑核心状态（如「剩 8%」/「8% left」/「已用完」）。 */
  compact: string | null
  /** 仅套餐限额类标签提供：第二行展示的完整窗口与模型池明细（如「5 小时 · Gemini」）。 */
  detail: string | null
  /** 第二行明细中围绕模型池名称的分段信息，极窄宽度下优先收缩模型池名而保留周期与重置时间。 */
  detailScope: TagScopeSplit | null
}

const tag = (text: string, tone: LineTone, title: string | null): AgentTag => ({
  text,
  tone,
  title,
  scope: null,
  compact: null,
  detail: null,
  detailScope: null,
})

/** 在完整文案中定位模型/模型池分段，便于窄宽度下仅截断模型池名称而保留前后周期与状态。 */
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

/** 构造第二行展示的套餐限额窗口与模型池明细基底文案。 */
function limitDetailBase(limit: PlanLimit, scope: string | null): string {
  const parts = windowParts(limit)
  if (!parts.kind) return limit.label
  const win = limitWindowName(limit)
  return scope
    ? i18n.t('common:planWindow.scoped', { window: win, scope })
    : i18n.t('session:newSession.picker.tag.limitWindow', { window: win })
}

/** A window without its OpenCode provider, whose models are the only ones it holds back. */
function plain(limit: PlanLimit): PlanLimit {
  if (!limit.window.includes(':')) return limit
  const label = limit.label.split(' · ').at(-1) ?? limit.label
  return { ...limit, window: limit.window.slice(limit.window.indexOf(':') + 1), label }
}

/** The model's provider, which an OpenCode model value starts with: `deepseek/deepseek-v4-pro`. */
function providerOf(model: ConfigOption | undefined): string | null {
  return typeof model?.value === 'string' ? (model.value.split('/')[0] ?? null) : null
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
  const provider = status.harnessId === 'opencode' ? providerOf(model) : null
  // Extra usage is no plan window: it says nothing of whether the plan lets a session start.
  return limits.filter(
    (limit) => limit.window !== 'overage' && (!provider || limit.window.startsWith(`${provider}:`)),
  )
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
  },
): AgentTag | null {
  const { now, view, model } = options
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
  if (need === 'sign-in') {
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
  if (need === 'installing')
    return tag(t('session:newSession.picker.tag.installing'), 'muted', null)
  if (need === 'setup') {
    return tag(
      t('session:newSession.picker.tag.setsUp'),
      'muted',
      t('session:newSession.agentMenu.setsUp'),
    )
  }
  if (balanceUsedUp(status, model)) {
    return tag(
      t('session:newSession.picker.tag.noBalance'),
      'danger',
      t('session:newSession.picker.balanceUsedUp'),
    )
  }
  const end = agentSignInEnd(status, now)
  if (end?.phase === 'ended') {
    return tag(t('session:newSession.picker.tag.signInEnded'), 'attention', signInEndSentence(end))
  }
  const held = holdingLimit(limitsOf(status, options.limits, model), model, now)
  if (!held) {
    return end?.phase === 'soon'
      ? tag(t('session:newSession.picker.tag.signInEnding'), 'attention', signInEndSentence(end))
      : null
  }
  const limit = plain(held.limit)
  const window = limitShort(limit)
  const scope = limitShortScope(limit)
  const phrase = limitPhrase(limit)
  const detailBase = limitDetailBase(limit, scope)
  if (held.reached && limit.extraUsage) {
    const label = t('session:newSession.picker.tag.extraUsage')
    return {
      text: label,
      tone: 'attention',
      title: t('session:newSession.picker.limitExtraUsage', { limit: phrase }),
      scope: null,
      compact: label,
      detail: detailBase,
      detailScope: splitScope(detailBase, detailBase, scope),
    }
  }
  if (held.reached) {
    const at = limit.resetsAt
    const time = at === null ? null : resetDay(at, now)
    const text =
      time === null
        ? t('session:newSession.picker.tag.usedUp', { window })
        : t('session:newSession.picker.tag.resets', { window, time })
    const detail =
      time === null
        ? detailBase
        : t('session:newSession.picker.tag.resets', { window: detailBase, time })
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
      detail,
      detailScope: splitScope(detail, detailBase, scope),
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
    detail: detailBase,
    detailScope: splitScope(detailBase, detailBase, scope),
  }
}

export interface AgentPickerRowModel {
  /** 是否启用主副双行布局（仅当存在账号徽章或限额窗口明细时启用，单账号无预警保持紧凑单行）。 */
  multiline: boolean
  /** 第二行展示的账号徽章文案；单账号或与智能体名称重名时为 null。 */
  accountLabel: string | null
  /** 第一行右侧展示的状态文案（限额类取紧凑百分比/已用完，其余取完整短标签）；无状态时为 null。 */
  primaryTagText: string | null
  /** 第二行展示的完整限额窗口与模型池明细；无明细时为 null。 */
  detailText: string | null
}

/** 计算智能体选择下拉项的单/双行分层布局数据。 */
export function agentPickerRowModel(
  status: Pick<AgentStatus, 'name' | 'harnessId' | 'account'>,
  harnessCount: number,
  tag: AgentTag | null,
): AgentPickerRowModel {
  const multiAccount = harnessCount > 1
  const rawAccount =
    multiAccount && status.account?.kind !== 'none' ? status.account?.label?.trim() || null : null
  const accountLabel =
    rawAccount !== null && rawAccount.toLowerCase() !== status.name.trim().toLowerCase()
      ? rawAccount
      : null
  const primaryTagText = tag ? (tag.compact ?? tag.text) : null
  const detailText = tag?.detail ?? null
  return {
    multiline: accountLabel !== null || detailText !== null,
    accountLabel,
    primaryTagText,
    detailText,
  }
}
