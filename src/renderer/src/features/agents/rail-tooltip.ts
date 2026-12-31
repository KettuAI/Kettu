import type { TFunction } from 'i18next'
import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import { supportsModelProviders, type AgentProvidersConfig } from '@shared/agent-providers'
import { modelOptionForValue, type LimitView } from '@shared/plan-limits'
import type { ModelProvider } from '@shared/providers'
import type { AgentId, ConfigOption, SessionProviderView } from '@shared/thread'
import { usesModelProviders } from '@renderer/features/agents/readiness'
import {
  agentPickerRow,
  agentQuotaLine,
  type AgentQuotaLine,
  type AgentTag,
} from '@renderer/features/session/new-session/agent-tag'
import type { LineTone } from '@renderer/features/session/new-session/picker'
import { agentNeed } from '@renderer/features/session/new-session/start-options'
import { resolveSavedModel } from '@renderer/lib/bot-ui-state'
import { usableBoundProvidersFor } from '@renderer/stores/agent-providers'

export const ROLES_SLOT = '__roles__'
export type RailSlot = AgentId | typeof ROLES_SLOT
export type TipTarget = '__back__' | typeof ROLES_SLOT | '__manage__' | AgentId

export interface RailTooltipData {
  key: string
  l1: string
  harness?: string
  l2?: string
  l3?: string
  l3Tone?: LineTone
}

export interface RailQuotaContext {
  now: number
  view: LimitView
  activeAgentId: AgentId | null
  effectiveActiveProvider: SessionProviderView | null
  isBotMode: boolean
  botModel?: string | null
  ownConfig?: readonly ConfigOption[] | null
  agentId: AgentId | null
  config?: readonly ConfigOption[] | null
  originalAgentId: AgentId | null
  originalConfig?: readonly ConfigOption[] | null
  sessionProvider?: SessionProviderView | null
}

function findModelOption(
  config: readonly ConfigOption[] | null | undefined,
): ConfigOption | undefined {
  return config?.find((o) => o.category === 'model' && o.type === 'select')
}

/**
 * Resolves the quota line for one rail agent slot across Session, New session, Bot, Assignment,
 * and pending cross-agent switch surfaces.
 */
export function resolveRailAgentQuota(
  status: AgentStatus,
  agent: {
    limits: readonly PlanLimit[]
    startModel: ConfigOption | undefined
    officialDisabled: boolean
  },
  context: RailQuotaContext,
): AgentQuotaLine | null {
  let model = agent.startModel
  if (status.id === context.activeAgentId) {
    if (context.effectiveActiveProvider !== null) return null
    if (context.isBotMode) {
      const base = findModelOption(context.ownConfig)
      const saved = typeof context.botModel === 'string' ? context.botModel.trim() || null : null
      const resolved = resolveSavedModel(base ? { config: [base] } : undefined, saved)
      model = modelOptionForValue(base ?? agent.startModel, resolved) ?? base ?? agent.startModel
    } else if (
      context.agentId === status.id &&
      !(
        context.originalAgentId !== null &&
        context.originalAgentId !== status.id &&
        context.config === context.originalConfig
      )
    ) {
      model = findModelOption(context.config) ?? agent.startModel
    }
  } else if (context.originalAgentId !== null && status.id === context.originalAgentId) {
    if ((context.sessionProvider ?? null) !== null) return null
    model = findModelOption(context.originalConfig) ?? agent.startModel
  }
  return agentQuotaLine(status, {
    now: context.now,
    view: context.view,
    limits: agent.limits,
    model,
    officialDisabled: agent.officialDisabled,
  })
}

/** Locates the mounted rail button DOM element matching `target`, or null if unmounted. */
export function findRailTipButton(
  rail: Pick<ParentNode, 'querySelector'> | null,
  target: TipTarget | null,
): HTMLElement | null {
  if (!rail || target === null) return null
  if (target === '__back__' || target === '__manage__') {
    return rail.querySelector<HTMLElement>(`[data-tip-target="${target}"]`)
  }
  const escaped =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(target)
      : target.replace(/["\\]/g, '\\$&')
  return rail.querySelector<HTMLElement>(`[data-slot-id="${escaped}"]`)
}

export function railTooltipForTarget(
  target: TipTarget | null,
  context: {
    viewed: RailSlot
    switchLocked: boolean
    lockedAgentId: AgentId | null
    hasBack: boolean
    hasRoles: boolean
    activeRoleTitle: string | null
    agents: readonly AgentStatus[]
    tags: ReadonlyMap<AgentId, AgentTag | null>
    quotas: ReadonlyMap<AgentId, AgentQuotaLine | null>
    hostProviders: readonly ModelProvider[]
    hostProviderConfigs: Partial<Record<AgentId, AgentProvidersConfig>>
    t: TFunction<'composer'>
    tSession: TFunction<'session'>
  },
): RailTooltipData | null {
  if (target === null) return null
  const {
    viewed,
    switchLocked,
    lockedAgentId,
    hasBack,
    hasRoles,
    activeRoleTitle,
    agents,
    tags,
    quotas,
    hostProviders,
    hostProviderConfigs,
    t,
    tSession,
  } = context
  if (target === '__back__') {
    return hasBack ? { key: '__back_to_at__', l1: t('mentions.browseFilesBack') } : null
  }
  if (target === '__manage__') {
    return {
      key: viewed === ROLES_SLOT ? '__manage_roles__' : '__manage__',
      l1: viewed === ROLES_SLOT ? t('agentPicker.manageRoles') : t('agentPicker.manage'),
    }
  }
  if (target === ROLES_SLOT) {
    if (!hasRoles) return null
    return switchLocked
      ? {
          key: `disabled:${ROLES_SLOT}`,
          l1: tSession('newSession.role.group'),
          l2: t('agentPicker.switchAfterTurn'),
        }
      : {
          key: ROLES_SLOT,
          l1: tSession('newSession.role.group'),
          ...(activeRoleTitle
            ? { l2: t('agentPicker.roleActiveTooltip', { role: activeRoleTitle }) }
            : {}),
        }
  }
  const status = agents.find((a) => a.id === target)
  if (!status) return null
  const disabled = switchLocked && status.id !== lockedAgentId
  const quota = quotas.get(status.id) ?? null
  if (disabled) {
    return {
      key: `disabled:${status.id}`,
      l1: status.name,
      ...(status.name !== status.harnessName ? { harness: status.harnessName } : {}),
      l2: t('agentPicker.switchAfterTurn'),
      ...(quota ? { l3: quota.text, l3Tone: quota.tone } : {}),
    }
  }
  const row = agentPickerRow(status)
  const need = agentNeed(status)
  const tag = tags.get(status.id) ?? null
  const cfg = hostProviderConfigs[status.id]
  const officialDisabled =
    supportsModelProviders(status.harnessId) && cfg?.officialDisabled === true
  const usable = usableBoundProvidersFor(status.harnessId, cfg, hostProviders)
  const signedOut = need === 'sign-in' && usable.length === 0 && !officialDisabled
  const l2 = officialDisabled
    ? usable.length > 0
      ? usable.map((u) => u.provider.name).join(' · ')
      : (tag?.title ?? tag?.text)
    : signedOut
      ? usesModelProviders(status)
        ? tSession('newSession.picker.noProvider')
        : tSession('newSession.picker.notSignedIn')
      : [row.tier, row.account].filter(Boolean).join(' · ') || undefined
  const nonQuotaTag = need !== null || Boolean(status.versionWarning) ? tag : null
  const l3Source =
    !signedOut && !officialDisabled
      ? nonQuotaTag
        ? { text: nonQuotaTag.title ?? nonQuotaTag.text, tone: nonQuotaTag.tone }
        : quota
      : null
  return {
    key: `agent:${status.id}`,
    l1: status.name,
    ...(status.name !== status.harnessName ? { harness: status.harnessName } : {}),
    ...(l2 ? { l2 } : {}),
    ...(l3Source ? { l3: l3Source.text, l3Tone: l3Source.tone } : {}),
  }
}
