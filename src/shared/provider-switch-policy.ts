// 模型/服务商切换的共享纯策略函数：统一运行中预约、切回原模型取消预约、跨协议/跨官方拦截及有效展示值计算。

import { harnessOf } from './agents'
import {
  sameSessionProvider,
  type PendingProviderSwitch,
  type ProviderSwitchMode,
  type SessionProviderTarget,
} from './agent-providers'
import { CODEX_COLLABORATION_OPTION_ID } from './permission-modes'
import type { AgentId, ConfigOption, PendingSessionProvider, SessionProviderView } from './thread'

export type ProviderHandoffReason = 'protocol' | 'thinking-format' | 'official-boundary'

export type ProviderSelectionDecision =
  | { action: 'block-handoff'; reason: ProviderHandoffReason }
  | { action: 'cancel-pending' }
  | { action: 'queue-provider'; sameProtocol: boolean }
  | { action: 'apply-in-place' }
  | { action: 'apply-same-protocol' }
  | { action: 'stage-handoff'; reason: ProviderHandoffReason }

/**
 * 判定用户在输入框模型选择器中选中某个服务商/官方模型后的处理策略：
 * - 运行中（`turnBusy`）：
 *   1) 切回会话真实底座服务商与模型 -> 取消运行中预约；
 *   2) 跨协议 / 跨官方边界 / 思考格式不兼容（`handoff`） -> 明确拦截并提示，绝不静默丢弃或修改展示；
 *   3) 同服务商换模型或同协议跨服务商 -> 通过 `sessions.setProvider` 预约至当前回合结束后生效。
 * - 空闲态：沿用既有原地、同协议与交接新建原生会话逻辑。
 */
export function decideProviderSelection(params: {
  turnBusy: boolean
  sessionProvider: SessionProviderView | null
  nextProvider: SessionProviderView | null
  mode: ProviderSwitchMode
}): ProviderSelectionDecision {
  const { turnBusy, sessionProvider, nextProvider, mode } = params
  if (turnBusy) {
    if (sameSessionProvider(sessionProvider, nextProvider)) {
      return { action: 'cancel-pending' }
    }
    if (mode.kind === 'handoff') {
      return { action: 'block-handoff', reason: mode.reason }
    }
    return {
      action: 'queue-provider',
      sameProtocol: mode.kind === 'same-protocol',
    }
  }
  if (mode.kind === 'in-place') return { action: 'apply-in-place' }
  if (mode.kind === 'same-protocol') return { action: 'apply-same-protocol' }
  return { action: 'stage-handoff', reason: mode.reason }
}

/**
 * 按四层权威优先级计算模型选择器当前应展示的服务商：
 * 1) `optimistic`：仅在 `sessions.setProvider` RPC 飞行期间非 `undefined`，确保点击即时响应且避免乱序回包覆盖；
 * 2) `pendingProvider`：后端权威的运行中预约目标（`provider: null` 表示预约切回官方登录）；
 * 3) `localSwitch`：空闲态尚未发送的跨服务商交接/切换提示；
 * 4) `sessionProvider`：后端当前生效的会话服务商。
 */
export function resolveEffectiveProvider(params: {
  optimistic: SessionProviderView | null | undefined
  pendingProvider: PendingSessionProvider | null | undefined
  localSwitch: PendingProviderSwitch | null
  sessionProvider: SessionProviderView | null | undefined
}): SessionProviderView | null {
  if (params.optimistic !== undefined) return params.optimistic
  if (params.pendingProvider !== undefined && params.pendingProvider !== null) {
    return params.pendingProvider.provider
  }
  if (params.localSwitch) {
    return params.localSwitch.target.kind === 'provider'
      ? {
          providerId: params.localSwitch.target.providerId,
          protocol: params.localSwitch.target.protocol,
          model: params.localSwitch.target.model,
        }
      : null
  }
  return params.sessionProvider ?? null
}

export interface ProviderHandoffTarget {
  agentId: AgentId
  provider: SessionProviderView | null
  options?: Record<string, string | boolean>
}

/** Builds the `sessions.switchAgent` / `sessions.retry` target for a staged provider handoff. */
export function providerHandoffTarget(params: {
  agentId: AgentId
  providerSwitch: PendingProviderSwitch | null
  modelOptionId: string | undefined
  sessionConfig?: readonly ConfigOption[]
}): ProviderHandoffTarget | null {
  const { agentId, providerSwitch, modelOptionId, sessionConfig } = params
  if (providerSwitch?.mode !== 'handoff') return null
  const provider: SessionProviderView | null =
    providerSwitch.target.kind === 'provider'
      ? {
          providerId: providerSwitch.target.providerId,
          protocol: providerSwitch.target.protocol,
          model: providerSwitch.target.model,
        }
      : null
  const preservedModeOptions: Record<string, string> = {}
  const modeOption = sessionConfig?.find(
    (option) => option.category === 'mode' && typeof option.value === 'string',
  )
  if (modeOption && typeof modeOption.value === 'string') {
    const displayedMode =
      modeOption.pending && typeof modeOption.pending.value === 'string'
        ? modeOption.pending.value
        : modeOption.value
    preservedModeOptions[modeOption.id] = displayedMode
  }
  if (harnessOf(agentId) === 'codex') {
    const collabOption = sessionConfig?.find(
      (option) => option.id === CODEX_COLLABORATION_OPTION_ID && typeof option.value === 'string',
    )
    if (collabOption && typeof collabOption.value === 'string') {
      const displayedCollab =
        collabOption.pending && typeof collabOption.pending.value === 'string'
          ? collabOption.pending.value
          : collabOption.value
      preservedModeOptions[collabOption.id] = displayedCollab
    }
  }
  const optionId = providerSwitch.targetModelOptionId ?? modelOptionId
  const modelValue = providerSwitch.targetModelValue
  const options: Record<string, string | boolean> =
    provider === null
      ? {
          ...preservedModeOptions,
          ...(providerSwitch.targetOptions ?? {}),
          ...(optionId && modelValue ? { [optionId]: modelValue } : {}),
        }
      : { ...preservedModeOptions }
  return {
    agentId,
    provider,
    ...(Object.keys(options).length > 0 ? { options } : {}),
  }
}

export type RunningHandoffTitleKey =
  | 'providers.runningHandoffBlocked.officialBoundaryTitle'
  | 'providers.runningHandoffBlocked.protocolTitle'
  | 'providers.runningHandoffBlocked.thinkingFormatTitle'

export type RunningHandoffBodyKey =
  | 'providers.runningHandoffBlocked.officialBoundaryBody'
  | 'providers.runningHandoffBlocked.protocolBody'
  | 'providers.runningHandoffBlocked.thinkingFormatBody'

/** 根据跨协议/跨官方拦截原因返回对应的双语提示文案 key。 */
export function runningHandoffToastKeys(reason: ProviderHandoffReason): {
  titleKey: RunningHandoffTitleKey
  bodyKey: RunningHandoffBodyKey
} {
  if (reason === 'protocol') {
    return {
      titleKey: 'providers.runningHandoffBlocked.protocolTitle',
      bodyKey: 'providers.runningHandoffBlocked.protocolBody',
    }
  }
  if (reason === 'thinking-format') {
    return {
      titleKey: 'providers.runningHandoffBlocked.thinkingFormatTitle',
      bodyKey: 'providers.runningHandoffBlocked.thinkingFormatBody',
    }
  }
  return {
    titleKey: 'providers.runningHandoffBlocked.officialBoundaryTitle',
    bodyKey: 'providers.runningHandoffBlocked.officialBoundaryBody',
  }
}

/** 将服务端运行中预约的同协议服务商切换映射为既有 `ProviderSwitchNotice` 的展示数据。 */
export function buildRunningPendingProviderNotice(params: {
  pendingProvider: PendingSessionProvider | null | undefined
  sessionProvider: SessionProviderView | null | undefined
  officialLabel: string
  providerNameOf: (providerId: string) => string
  modelNameOf: (providerId: string, modelId: string) => string
  officialModelLabel: string
  previousModelValue: string
}): PendingProviderSwitch | null {
  const { pendingProvider, sessionProvider } = params
  if (!pendingProvider || !pendingProvider.sameProtocol) return null
  const previousTarget: SessionProviderTarget = sessionProvider
    ? {
        kind: 'provider',
        providerId: sessionProvider.providerId,
        protocol: sessionProvider.protocol ?? 'anthropic',
        model: sessionProvider.model,
      }
    : { kind: 'official' }
  if (pendingProvider.provider) {
    return {
      target: {
        kind: 'provider',
        providerId: pendingProvider.provider.providerId,
        protocol: pendingProvider.provider.protocol ?? 'anthropic',
        model: pendingProvider.provider.model,
      },
      targetProviderName: params.providerNameOf(pendingProvider.provider.providerId),
      targetModel: params.modelNameOf(
        pendingProvider.provider.providerId,
        pendingProvider.provider.model,
      ),
      mode: 'same-protocol',
      previousTarget,
      previousModelValue: params.previousModelValue,
    }
  }
  return {
    target: { kind: 'official' },
    targetProviderName: params.officialLabel,
    targetModel: params.officialModelLabel,
    mode: 'same-protocol',
    previousTarget,
    previousModelValue: params.previousModelValue,
  }
}
