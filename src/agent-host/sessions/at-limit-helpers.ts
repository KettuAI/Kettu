// Shared types and small pure helpers for `AtLimitController`.

import { harnessOf, type AgentId } from '@shared/agents'
import type { LastTurnLimit, SessionSummary } from '@shared/agent-host'
import {
  isQuotaLimitLastTurn,
  type AtLimitSkippedStep,
  type AtLimitTakeoverChoice,
  type AtLimitTakeoverDetails,
  type SessionHome,
} from '@shared/at-limit'
import {
  normalizeCanonicalModelId,
  type PreSendAccountSwitchReason,
  type SelectedLimitBackupAccount,
} from '@shared/limit-account-fallback'
import { effectiveModeOf, type ModeRank } from '@shared/permission-modes'
import type { TurnErrorClassification } from '@shared/plan-limits'
import type { SessionEndedFailure } from '@shared/session-failure'
import type { HostSettings } from '@shared/settings'
import type {
  ConfigOption,
  InterSessionKind,
  Patch,
  SessionProviderView,
  SessionView,
  ThreadEntry,
  ThreadState,
  UserContent,
} from '@shared/thread'
import type { PortDevice } from '@shared/remote/device'
import type { PluginRoute } from '../plugin-runtime/hooks'
import type { SessionRecord } from '../storage'
import type { ThreadPage } from '../threads/model'
import type { ThreadStore } from '../threads/store'
import type { SessionManagerDeps } from './deps'
import type { Live, Turn } from './live'
import type { PluginRouting } from './plugin-routing'

export type UserEntry = Extract<ThreadEntry, { kind: 'user' }>
export type MessageFrom = UserEntry['from']

/** Maximum automatic limit relays in a single exhaustion round before waiting or stopping. */
export const MAX_LIMIT_AUTO_SWITCHES = 8

/** Whether any host setting that affects per-agent at-limit rules changed. */
export function atLimitSettingsChanged(previous: HostSettings, next: HostSettings): boolean {
  return (
    previous.continueAfterLimit !== next.continueAfterLimit ||
    previous.autoSwitchAccountOnLimit !== next.autoSwitchAccountOnLimit ||
    JSON.stringify(previous.atLimit ?? {}) !== JSON.stringify(next.atLimit ?? {}) ||
    JSON.stringify(previous.agentOrder ?? []) !== JSON.stringify(next.agentOrder ?? [])
  )
}

/** Formats an agent name for zh-CN copy where ASCII word endings take a trailing space. */
export function spacedName(name: string, locale: string | undefined): string {
  if ((locale ?? 'en').startsWith('zh') && /[\w]$/.test(name)) return `${name} `
  return name
}

export function effectiveEffortValue(
  config: readonly ConfigOption[] | undefined,
  fallback?: string | null,
): string | null {
  const opt = config?.find((o) => o.category === 'thought_level')
  if (opt && typeof opt.value === 'string' && opt.value.trim()) return opt.value.trim()
  return fallback?.trim() || null
}

export function modelLabelOf(
  config: readonly ConfigOption[] | undefined,
  fallback?: string | null,
): { value: string | null; name: string | null } {
  const opt = config?.find((o) => o.category === 'model' && o.type === 'select')
  const raw =
    (typeof opt?.value === 'string' && opt.value.trim() ? opt.value.trim() : null) ??
    fallback?.trim() ??
    null
  if (!raw) return { value: null, name: null }
  const choice = opt?.choices?.find((c) => c.value === raw || c.modelId === raw)
  return {
    value: raw,
    name: choice?.name?.trim() || choice?.modelId || raw,
  }
}

export function modeValueOf(
  agentId: AgentId,
  config: readonly ConfigOption[] | undefined,
  recordConfig?: Readonly<Record<string, string | boolean>>,
): string | null {
  const eff = config ? effectiveModeOf(agentId, config) : null
  if (eff) return eff.value
  const raw = recordConfig?.mode
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null
}

export function toSelectedBackup(choice: AtLimitTakeoverChoice): SelectedLimitBackupAccount {
  const modelValue = choice.modelValue ?? ''
  return {
    agentId: choice.agentId,
    name: choice.name,
    canonicalModelId: normalizeCanonicalModelId(modelValue) || modelValue,
    modelValue,
    modelName: choice.modelName ?? modelValue,
    remainingPercent: choice.remainingPercent,
    ...(choice.maxRank !== undefined ? { maxRank: choice.maxRank } : {}),
    options: choice.options,
  }
}

/**
 * The stand-ins a plugin may route a turn to: accounts of the same agent with the same model. The
 * steps to other agents are the user's choice for a used-up quota, not for a plugin's.
 */
export function routableAccounts(
  current: { agentId: AgentId; model: string | null },
  accounts: SelectedLimitBackupAccount[],
): SelectedLimitBackupAccount[] {
  const { agentId, model } = current
  if (model === null) return []
  const canonical = normalizeCanonicalModelId(model) || model
  return accounts.filter(
    (account) =>
      harnessOf(account.agentId) === harnessOf(agentId) &&
      (account.modelValue === model || account.canonicalModelId === canonical),
  )
}

/** Merges pre-send switch target options without leaking incompatible options across harnesses. */
export function preSendSwitchOptions(
  preSendSwitch: CreateSwitch,
  callerOptions?: Record<string, string | boolean>,
): Record<string, string | boolean> {
  if (harnessOf(preSendSwitch.backup.agentId) !== harnessOf(preSendSwitch.fromAgentId)) {
    return { ...preSendSwitch.backup.options }
  }
  return { ...(callerOptions ?? {}), ...preSendSwitch.backup.options }
}

const UNRESPONSIVE_ERROR_RE =
  /\b(?:timed?\s*out|did not respond|unresponsive|deadline exceeded|etimedout)\b|没有在\s*\d+\s*秒内响应/i
const TRANSIENT_FAILURE_ERROR_RE =
  /\b(?:service unavailable|overloaded|bad gateway|gateway timeout|stream disconnected|tls handshake eof|connection refused|econnrefused|econnreset|enetunreach|socket hang up|workspace routing discovery failed)\b/i

/**
 * Decides whether a turn or connect failure should trigger an automatic handover and why.
 * Quota limits and disabled/revoked accounts follow existing swap rules; unresponsive/timeout/
 * crash/service/network failures also switch when the home rule enables `onFailure`.
 */
export function resolveAutoSwitchReason(input: {
  phase: 'turn' | 'connect'
  cancelRequested: boolean
  conversionFailure?: boolean
  contextOverflow?: boolean
  outOfCredit?: boolean
  botReportStall?: boolean
  hasProvider: boolean
  authRequired: boolean
  closed: boolean
  errorClass: TurnErrorClassification
  lastTurn:
    Pick<import('@shared/agent-host').LastTurn, 'reason' | 'failureReason'> | null | undefined
  classifiedFailure: SessionEndedFailure | null
  errorMessage?: string
  rawError?: string
  onFailure: boolean
}): PreSendAccountSwitchReason | null {
  if (
    input.cancelRequested ||
    input.conversionFailure ||
    input.contextOverflow ||
    input.outOfCredit ||
    input.botReportStall
  ) {
    return null
  }
  if (isQuotaLimitLastTurn(input.lastTurn)) return 'limit'
  if (!input.hasProvider && input.errorClass.kind === 'account_disabled_or_revoked') {
    return input.errorClass.accountIssue ?? (input.authRequired ? 'revoked' : 'disabled')
  }
  if (
    !input.onFailure ||
    input.hasProvider ||
    input.authRequired ||
    input.errorClass.kind === 'content_restricted'
  ) {
    return null
  }
  const text = [input.errorMessage, input.rawError].filter(Boolean).join('\n')
  const reason = input.classifiedFailure?.reason
  if (
    input.closed ||
    reason === 'agent_stopped' ||
    reason === 'timeout' ||
    (text !== '' && UNRESPONSIVE_ERROR_RE.test(text))
  ) {
    return 'unresponsive'
  }
  if (
    reason === 'service_unavailable' ||
    reason === 'network_error' ||
    reason === 'rate_limit' ||
    (text !== '' && TRANSIENT_FAILURE_ERROR_RE.test(text))
  ) {
    return 'failed'
  }
  if (input.phase === 'connect' && input.errorClass.kind === 'generic') {
    return 'failed'
  }
  return null
}

/** Merges skipped steps across cascading handoff failures, deduplicating by agent id. */
export function appendFailedTakeoverSkip(
  previous: readonly AtLimitSkippedStep[],
  failedTarget: Pick<AtLimitTakeoverChoice, 'agentId' | 'name'>,
  nextSkipped: readonly AtLimitSkippedStep[],
): AtLimitSkippedStep[] {
  const out: AtLimitSkippedStep[] = []
  const seen = new Set<AgentId>()
  const push = (step: AtLimitSkippedStep) => {
    if (seen.has(step.agentId)) return
    seen.add(step.agentId)
    out.push(step)
  }
  for (const step of previous) push(step)
  push({ agentId: failedTarget.agentId, agentName: failedTarget.name, reason: 'unavailable' })
  for (const step of nextSkipped) push(step)
  return out
}

export interface CreateSwitch {
  fromAgentId: AgentId
  fromName: string
  home: SessionHome
  backup: SelectedLimitBackupAccount
  takeover?: AtLimitTakeoverChoice
  skipped?: AtLimitSkippedStep[]
  why:
    | PluginRoute
    | {
        reason: PreSendAccountSwitchReason
        limit: LastTurnLimit | null
        preSend: true
      }
}

export interface AtLimitHost {
  readonly deps: SessionManagerDeps
  readonly records: Map<string, SessionRecord>
  readonly live: Map<string, Live>
  readonly nonLimitFailedTurns: Set<string>
  readonly pluginRouting: () => PluginRouting
  isStopped(): boolean
  now(): number
  isArchived(record: SessionRecord): boolean
  isLiveCurrent(sessionId: string, live: Live): boolean
  hasActiveTransition(live: Live): boolean
  isTeardownPending(sessionId: string): boolean
  blockingWaitingCount(live: Live): number
  recordOf(sessionId: string): SessionRecord
  assertRegistered(sessionId: string): void
  knownOptionsOf(agentId: AgentId): ConfigOption[]
  startModeOf(agentId: AgentId): Record<string, string>
  resolveInitialProvider(
    agentId: AgentId,
    provider: SessionProviderView | null | undefined,
    options?: Record<string, string | boolean>,
  ): {
    provider: SessionProviderView | null
    options: Record<string, string | boolean>
    explicitOfficial: boolean
  }
  modelOptionOf(
    config: readonly ConfigOption[],
    summaryModel: string | null | undefined,
  ): ConfigOption | undefined
  allowsAgentFullAccess(agentId: AgentId): boolean
  titleOf(liveOrRecord: Live | SessionRecord): string
  summary(sessionId: string): SessionSummary
  nextId(live: Live): string
  emit(live: Live, patches: Patch[]): void
  update(live: Live, changes: Partial<SessionView>): void
  persist(live: Live): void
  saveIndex(sessionId?: string): void
  touch(sessionId: string): void
  tellStepLimit(record: SessionRecord): void
  beginHandoff(live: Live): { token: symbol; generation: number }
  isHandoffOwned(live: Live, token: symbol, generation: number): boolean
  applyRewind(live: Live, options?: { skipDanglingProvider?: boolean }): Promise<void>
  handOver(
    live: Live,
    agentId: AgentId,
    values: Record<string, string | boolean>,
    summarize: boolean,
    provider?: SessionProviderView | null,
    handoff?: { token: symbol; generation: number },
    roleTransition?: undefined,
    maxRank?: ModeRank,
    atLimit?: AtLimitTakeoverDetails,
  ): Promise<void>
  applyBotChatLevelToTakeover(live: Live): void
  refreshRelease(live: Live): void
  resumeDeferredDispatch(live: Live): void
  startTurn(
    live: Live,
    content: UserContent[],
    startedAt: number,
    entryId: string | null,
    portId: string | null,
    interSession: false | InterSessionKind,
  ): void
  sendPrompt(
    live: Live,
    content: UserContent[],
    from?: MessageFrom,
    portId?: string,
    device?: PortDevice,
    approval?: true,
    kettu?: true,
  ): void
  sendFromKettu(sessionId: string, text: string, guard: () => boolean): Promise<unknown>
  drainQueue(live: Live, chosen?: boolean): void
  pauseQueue(live: Live): void
  cancelInterSessionTimer(live: Live): void
  giveBack(live: Live, turn: Turn): void
  reportRun(
    live: Live,
    result: {
      stopReason: null
      error: { message: string; detail?: string }
      usage: null
      turn: Turn
    },
  ): boolean
  reportStep(live: Live, turn: Turn, ok: boolean, error: string): boolean
  resolveAutoFixTurn(sessionId: string, result: { ok: boolean; error: string | null }): void
  revive(sessionId: string): Promise<Live>
  readPage(
    record: SessionRecord,
    fn: (store: ThreadStore) => Promise<ThreadPage | null>,
  ): Promise<ThreadPage | null>
  interSessionKindOfEntry(thread: ThreadState, entry: UserEntry): false | InterSessionKind
  descendantSubagentCount(sessionId: string): number
}
