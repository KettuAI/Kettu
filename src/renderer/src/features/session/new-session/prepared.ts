// The window's prepared session: the real session New session's first message will use, opened
// while the screen shows, so its menu shows what the agent reports for it. See prepared sessions in
// the session model.

import { useEffect, useRef } from 'react'
import type { SessionSummary } from '@shared/agent-host'
import { providerEffortOptionId } from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import { CODEX_COLLABORATION_OPTION_ID } from '@shared/permission-modes'
import { peerSpeedOptionIds } from '@shared/speed-option'
import type { SshConnectionFailure, SshConnectionProblem } from '@shared/remote/hosts'
import { isConfigValue, type AgentId, type ConfigOption } from '@shared/thread'
import { sshFailureText } from '@renderer/features/settings/host-text'
import { errorCode, errorMessage, host, hostAt } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import {
  agentKey,
  clearModePick,
  optionsLoaded,
  optionsOn,
  pickOption,
  picksOf,
  preparedFor,
  settlePick,
  useAgentOptionsStore,
  type FirstRead,
  type OptionValues,
  type PreparedState,
} from '@renderer/stores/agent-options'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { pendingHostWake, useHostsStore, wakeOnDemandHost } from '@renderer/stores/hosts'
import { useViewStore } from '@renderer/stores/view'
import { carryEffortPicks, carrySpeedPicks } from './start-options'

export interface PrepareTarget {
  /** The host the session will be on, null for this computer. */
  hostId: string | null
  agentId: AgentId
  projectPath: string | null // null: No project
  /** The project `projectPath` was chosen in, when it is an extra folder of it. */
  projectOwner?: string | null
  parentId: string | null
}

// It goes this long after New session leaves the front, and after this long untouched in front.
const LEFT_MS = 60_000
const IDLE_MS = 30 * 60_000
// Opening the agent menu replaces one older than this, since a provider's list can change.
export const STALE_MS = 5 * 60_000
// Quick switches between agents or folders open one session, for the last of them.
const SWITCH_MS = 200

// Order in which buffered picks are flushed to a prepared session: model first (its choices govern
// effort/reasoning options), then model_config, thought_level, other options, and mode last
// (switching permission mode can restart the agent process and restore the rest).
const FLUSH_ORDER: readonly ConfigOption['category'][] = [
  'model',
  'model_config',
  'thought_level',
  'other',
  'mode',
]

let target: PrepareTarget | null = null
let shown = false
let idle = false
let leftTimer: ReturnType<typeof setTimeout> | null = null
let idleTimer: ReturnType<typeof setTimeout> | null = null
// Removed on purpose, so their removal is not taken for the agent's exit.
const discarded = new Set<string>()
const sets = new Map<
  Promise<unknown>,
  { hostId: string | null; agentId: AgentId; optionId: string; gen: number }
>()
// Per-prepared-session serialization tail so config option RPCs never race one another.
const optionQueues = new Map<string, Promise<void>>()
// The latest queued value per option, avoiding duplicate flushes when a ready summary races prepare.
const queuedValues = new Map<
  string,
  { sessionId: string; gen: number; seq: number; value: string | boolean }
>()
// Draft-only option values (such as custom-provider thinking levels) kept out of native prepared RPCs.
const draftOnlyOptions = new Map<string, string | boolean>()
// Programmatic/role-driven option values that must send `remember: false` when flushed to prepared.
const nonRememberedOptions = new Map<string, string | boolean>()
// Option ids explicitly set by the user on the current draft per agentKey, so discarding or
// recreating a prepared session keeps user choices without turning untouched defaults into picks.
const touchedDraftOptions = new Map<string, Set<string>>()
// Monotonic write generation per (host, agent, option) so a completing send only clears
// draft option flags that it owned and never wipes edits made on a newer draft.
const optionWriteGen = new Map<string, number>()
let nextOptionWriteGen = 0
// The latest set of each option, so an earlier answer that lands late does not stand for it.
const latestSet = new Map<string, number>()
// 3s fallback settle callbacks deferred while a replacement prepare is opening on the same session.
const deferredSettles = new Map<string, () => void>()
// The options the agent refused, by agent and option, until a later set answers or a send reports it.
const refused = new Map<string, string>()
let nextSet = 0
// Incremented whenever the active prepared session identity changes or clears.
let preparedGen = 0
// Incremented whenever an in-flight prepare is started, replaced, or invalidated.
let prepareToken = 0
// Opens the session a switch holds back; null when none is held back.
let openHeld: (() => void) | null = null

const setKey = (hostId: string | null, agentId: AgentId, optionId: string): string =>
  `${agentKey(hostId, agentId)}\0${optionId}`

const keyOf = (t: PrepareTarget): string =>
  JSON.stringify([t.hostId, t.agentId, t.projectPath, t.projectOwner ?? null, t.parentId])

function clearRefused(hostId: string | null, agentId: AgentId): void {
  const prefix = `${agentKey(hostId, agentId)}\0`
  for (const key of refused.keys()) {
    if (key.startsWith(prefix)) refused.delete(key)
  }
}

function bumpOptionWriteGen(hostId: string | null, agentId: AgentId, optionId: string): void {
  optionWriteGen.set(setKey(hostId, agentId, optionId), ++nextOptionWriteGen)
}

function markTouchedOption(
  hostId: string | null,
  agentId: AgentId,
  optionId: string,
  bumpGen = true,
): void {
  const key = agentKey(hostId, agentId)
  let ids = touchedDraftOptions.get(key)
  if (!ids) {
    ids = new Set()
    touchedDraftOptions.set(key, ids)
  }
  ids.add(optionId)
  if (bumpGen) bumpOptionWriteGen(hostId, agentId, optionId)
}

function unmarkTouchedOption(hostId: string | null, agentId: AgentId, optionId: string): void {
  const key = agentKey(hostId, agentId)
  const ids = touchedDraftOptions.get(key)
  if (!ids) return
  ids.delete(optionId)
  if (ids.size === 0) touchedDraftOptions.delete(key)
}

function clearTouchedOptions(hostId: string | null, agentId: AgentId): void {
  touchedDraftOptions.delete(agentKey(hostId, agentId))
}

function clearDraftOptionFlags(hostId: string | null, agentId: AgentId): void {
  const prefix = `${agentKey(hostId, agentId)}\0`
  for (const map of [draftOnlyOptions, nonRememberedOptions, optionWriteGen]) {
    for (const key of map.keys()) {
      if (key.startsWith(prefix)) map.delete(key)
    }
  }
}

export type DraftOptionsSnapshot = ReadonlyMap<string, number>

/** Captures current draft-option write generations for `(hostId, agentId)` at send time. */
export function snapshotDraftOptions(
  hostId: string | null,
  agentId: AgentId,
  filter?: {
    options: OptionValues | null | undefined
    picks?: OptionValues | null
  },
): DraftOptionsSnapshot {
  const out = new Map<string, number>()
  const key = agentKey(hostId, agentId)
  const prefix = `${key}\0`
  const liveConfig = filter
    ? preparedFor(useAgentOptionsStore.getState(), hostId, agentId)?.summary?.prepared?.config
    : undefined
  const matchesFilter = (optionId: string): boolean => {
    if (!filter) return true
    if (!filter.options || !Object.prototype.hasOwnProperty.call(filter.options, optionId)) {
      return false
    }
    const currentValue =
      filter.picks?.[optionId] ?? liveConfig?.find((o) => o.id === optionId)?.value
    return currentValue === filter.options[optionId]
  }
  const touched = touchedDraftOptions.get(key)
  if (touched) {
    for (const optionId of touched) {
      if (!matchesFilter(optionId)) continue
      out.set(optionId, optionWriteGen.get(setKey(hostId, agentId, optionId)) ?? 0)
    }
  }
  for (const map of [draftOnlyOptions, nonRememberedOptions]) {
    for (const fullKey of map.keys()) {
      if (!fullKey.startsWith(prefix)) continue
      const optionId = fullKey.slice(prefix.length)
      if (!out.has(optionId) && matchesFilter(optionId)) {
        out.set(optionId, optionWriteGen.get(fullKey) ?? 0)
      }
    }
  }
  return out
}

function clearOwnedDraftOptions(
  hostId: string | null,
  agentId: AgentId,
  owned?: DraftOptionsSnapshot,
): void {
  if (owned === undefined) {
    clearTouchedOptions(hostId, agentId)
    clearDraftOptionFlags(hostId, agentId)
    return
  }
  for (const [optionId, gen] of owned) {
    const optKey = setKey(hostId, agentId, optionId)
    if ((optionWriteGen.get(optKey) ?? 0) !== gen) continue
    unmarkTouchedOption(hostId, agentId, optionId)
    draftOnlyOptions.delete(optKey)
    nonRememberedOptions.delete(optKey)
    optionWriteGen.delete(optKey)
  }
}

/** Option ids explicitly touched by the user on the current draft for `(hostId, agentId)`. */
export function touchedOptionsOf(
  hostId: string | null,
  agentId: AgentId,
): ReadonlySet<string> | undefined {
  return touchedDraftOptions.get(agentKey(hostId, agentId))
}

function clearTouchedModeOptions(
  hostId: string | null,
  agentId: AgentId,
  config?: readonly ConfigOption[],
): void {
  const key = agentKey(hostId, agentId)
  const ids = touchedDraftOptions.get(key)
  if (!ids) return
  const modeIds = new Set<string>(['mode', '__mode', CODEX_COLLABORATION_OPTION_ID])
  for (const option of config ?? []) {
    if (option.category === 'mode') modeIds.add(option.id)
  }
  for (const id of modeIds) ids.delete(id)
  if (ids.size === 0) touchedDraftOptions.delete(key)
}

function setPrepared(next: PreparedState | null): void {
  const prev = useAgentOptionsStore.getState().prepared
  const prevId = prev?.summary?.id ?? null
  const nextId = next?.summary?.id ?? null
  if (prevId !== nextId) {
    preparedGen += 1
    deferredSettles.clear()
    if (prev && prevId !== null) {
      optionQueues.delete(prevId)
      clearRefused(prev.hostId, prev.agentId)
    }
  }
  useAgentOptionsStore.setState({ prepared: next })
}

function runDeferredSettles(): void {
  for (const fn of [...deferredSettles.values()]) fn()
}

function optionRank(config: readonly ConfigOption[] | undefined, optionId: string): number {
  const category = config?.find((option) => option.id === optionId)?.category
  if (category) {
    const index = FLUSH_ORDER.indexOf(category)
    return index >= 0 ? index : FLUSH_ORDER.indexOf('other')
  }
  return optionId === 'mode' ? FLUSH_ORDER.indexOf('mode') : FLUSH_ORDER.indexOf('other')
}

function orderOptionIds(
  config: readonly ConfigOption[] | undefined,
  ids: readonly string[],
): string[] {
  return [...ids].sort((a, b) => optionRank(config, a) - optionRank(config, b))
}

function cancelQueuedOption(hostId: string | null, agentId: AgentId, optionId: string): void {
  const key = setKey(hostId, agentId, optionId)
  latestSet.set(key, ++nextSet)
  queuedValues.delete(key)
  deferredSettles.delete(key)
  refused.delete(key)
}

function isDraftOnlyPick(
  hostId: string | null,
  agentId: AgentId,
  optionId: string,
  value: string | boolean,
): boolean {
  return draftOnlyOptions.get(setKey(hostId, agentId, optionId)) === value
}

function filterPreparedPicks(
  hostId: string | null,
  agentId: AgentId,
  picks: Record<string, string | boolean> | undefined,
): Record<string, string | boolean> | undefined {
  if (!picks) return undefined
  const out: Record<string, string | boolean> = {}
  for (const [optionId, value] of Object.entries(picks)) {
    if (isDraftOnlyPick(hostId, agentId, optionId, value)) continue
    out[optionId] = value
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Flushes buffered picks to the active prepared session in dependency order, one at a time. */
function flushPicks(
  hostId: string | null,
  agentId: AgentId,
  config: readonly ConfigOption[] | undefined,
): void {
  const state = useAgentOptionsStore.getState()
  const prepared = preparedFor(state, hostId, agentId)
  const sessionId = prepared?.summary?.id
  if (!sessionId) return
  const pending = filterPreparedPicks(hostId, agentId, picksOf(state, hostId, agentId))
  if (!pending) return
  const entries = Object.entries(pending)
  if (entries.length === 0) return
  const entry = optionsOn(state, hostId)[agentId]
  const sourceConfig = config ?? prepared.summary?.prepared?.config ?? entry?.config
  const modelId = sourceConfig?.find((option) => option.category === 'model')?.id
  const pickedModel = modelId ? pending[modelId] : undefined
  let reconciled = pending
  if (sourceConfig && typeof pickedModel === 'string') {
    reconciled = carrySpeedPicks(
      sourceConfig,
      entry?.speeds,
      carryEffortPicks(sourceConfig, entry?.levels ?? {}, pending, pickedModel, entry?.noLevels),
      pickedModel,
      entry?.noSpeeds,
    )
    const keys = new Set([...Object.keys(pending), ...Object.keys(reconciled)])
    for (const id of keys) {
      const prev = pending[id]
      const carried = reconciled[id]
      if (carried === prev) continue
      if (carried === undefined) {
        if (prev !== undefined) {
          unmarkTouchedOption(hostId, agentId, id)
          cancelQueuedOption(hostId, agentId, id)
          settlePick(hostId, agentId, id, prev)
        }
      } else {
        markTouchedOption(hostId, agentId, id, false)
        pickOption(hostId, agentId, id, carried)
      }
    }
  }
  const gen = preparedGen
  for (const optionId of orderOptionIds(sourceConfig, Object.keys(reconciled))) {
    const value = reconciled[optionId]
    if (value === undefined) continue
    const queued = queuedValues.get(setKey(hostId, agentId, optionId))
    if (queued && queued.sessionId === sessionId && queued.gen === gen && queued.value === value) {
      continue
    }
    const key = setKey(hostId, agentId, optionId)
    const remember = nonRememberedOptions.get(key) === value ? false : undefined
    sendOption(hostId, agentId, optionId, value, remember)
  }
}

/** The prepared session for what New session shows; one for anything else is discarded. */
export function prepareFor(next: PrepareTarget | null): void {
  const current = useAgentOptionsStore.getState().prepared
  const previousParentId = target?.parentId ?? current?.parentId ?? null
  const nextParentId = next?.parentId ?? null
  const parentChanged = previousParentId !== nextParentId
  target = next
  if (!next) {
    if (current) discardPrepared({ keepMode: !parentChanged })
    return
  }
  if (current && current.key !== keyOf(next)) discardPrepared({ keepMode: !parentChanged })
  if (parentChanged) {
    clearModePick(next.hostId, next.agentId)
    clearTouchedModeOptions(next.hostId, next.agentId)
  }
  prepareSoon(next)
}

/** Prepares once no other switch follows, or at once when `prepareNow` says it is needed. */
function prepareSoon(t: PrepareTarget): void {
  const key = keyOf(t)
  const current = useAgentOptionsStore.getState().prepared
  if (current?.key === key && (current.opening || current.summary)) return
  const token = startOpening(t, key)
  const open = (): void => {
    clearTimeout(timer)
    if (openHeld === open) openHeld = null
    if (token === prepareToken) void openPrepared(t, key, token, false)
  }
  const timer = setTimeout(open, SWITCH_MS)
  openHeld = open
}

/** Typing or a send shows the choice is made, so a session held back for switches opens now. */
export function prepareNow(): void {
  openHeld?.()
}

/** Keeps the prepared session at what New session shows, paused while Settings covers it. */
export function usePrepareFor(next: PrepareTarget | null): void {
  const settingsOpen = useViewStore((s) => s.settings.open)
  const key = next && keyOf(next)
  const latest = useRef(next)
  useEffect(() => {
    latest.current = next
  })
  useEffect(() => {
    if (settingsOpen) return
    prepareFor(latest.current)
  }, [key, settingsOpen])
}

const SSH_MANAGE_REASON_TO_PROBLEM: Record<string, SshConnectionProblem> = {
  ssh_missing: 'missing',
  ssh_unreachable: 'unreachable',
  ssh_auth: 'auth',
  ssh_host_unknown: 'host_unknown',
  ssh_host_changed: 'host_changed',
  ssh_forwarding: 'forwarding',
  ssh_not_running: 'refused',
  ssh_failed: 'failed',
}

function sshFailureFromWakeResult(result: unknown): SshConnectionFailure | null {
  if (typeof result !== 'object' || result === null) return null
  const { ok, reason, detail } = result as { ok?: unknown; reason?: unknown; detail?: unknown }
  if (ok !== false || typeof reason !== 'string') return null
  const problem = SSH_MANAGE_REASON_TO_PROBLEM[reason]
  if (!problem) return null
  const trimmed = typeof detail === 'string' ? detail.trim() : ''
  return { problem, ...(trimmed ? { detail: trimmed } : {}) }
}

function hostSshFailureMessage(hostId: string | null, wakeResult?: unknown): string | null {
  const wakeHost = hostId
    ? useHostsStore.getState().status?.hosts?.find((entry) => entry.id === hostId)
    : undefined
  const failure =
    (wakeHost?.connection.state === 'offline' ? wakeHost.connection.sshFailure : undefined) ??
    sshFailureFromWakeResult(wakeResult)
  if (!failure) return null
  return sshFailureText(i18n.getFixedT(null, 'settings'), failure)
}

/** Opens or reuses the prepared session; with `replace`, a new one in place of the one held. */
export async function prepare(t: PrepareTarget, replace = false): Promise<void> {
  const key = keyOf(t)
  const current = useAgentOptionsStore.getState().prepared
  if (!replace && current?.key === key && (current.opening || current.summary)) return
  await openPrepared(t, key, startOpening(t, key), replace)
}

/** Shows the session as opening, and gives the token that says it is still the one wanted. */
function startOpening(t: PrepareTarget, key: string): number {
  const current = useAgentOptionsStore.getState().prepared
  const token = ++prepareToken
  setPrepared({
    key,
    hostId: t.hostId,
    agentId: t.agentId,
    parentId: t.parentId,
    summary: current?.key === key ? current.summary : null,
    opening: true,
    error: null,
  })
  return token
}

async function openPrepared(
  t: PrepareTarget,
  key: string,
  token: number,
  replace: boolean,
): Promise<void> {
  const wake = pendingHostWake(t.hostId)
  if (wake) {
    const wakeResult = await wake
    const afterWake = useAgentOptionsStore.getState().prepared
    if (token !== prepareToken || afterWake?.key !== key) return
    const sshError = hostSshFailureMessage(t.hostId, wakeResult)
    if (sshError) {
      setPrepared({ ...afterWake, opening: false, error: sshError })
      runDeferredSettles()
      return
    }
  }
  const picks = filterPreparedPicks(
    t.hostId,
    t.agentId,
    picksOf(useAgentOptionsStore.getState(), t.hostId, t.agentId),
  )
  const preOpenGen = new Map<string, number>()
  for (const optionId of Object.keys(picks ?? {})) {
    preOpenGen.set(optionId, optionWriteGen.get(setKey(t.hostId, t.agentId, optionId)) ?? 0)
  }
  try {
    const prepareParams = {
      agentId: t.agentId,
      projectPath: t.projectPath,
      ...(t.projectOwner ? { projectOwner: t.projectOwner } : {}),
      ...(t.parentId ? { parentId: t.parentId } : {}),
      ...(picks && Object.keys(picks).length > 0 ? { options: picks } : {}),
      ...(replace ? { replace: true } : {}),
    }
    const summary = await (t.projectPath === null && !t.parentId && t.hostId !== null
      ? hostAt(t.hostId, 'sessions.prepare', prepareParams)
      : host('sessions.prepare', prepareParams))
    // Already adopted by a concurrent `sessions.create` before `sessions.prepare` answered.
    if (!summary.prepared) return
    if (token !== prepareToken || useAgentOptionsStore.getState().prepared?.key !== key) {
      // Left for another agent or folder meanwhile, or superseded by a newer prepare/discard.
      discard(summary.id)
      return
    }
    setPrepared({
      key,
      hostId: t.hostId,
      agentId: t.agentId,
      parentId: t.parentId,
      summary,
      opening: false,
      error: null,
    })
    runDeferredSettles()
    const latestPicks = picksOf(useAgentOptionsStore.getState(), t.hostId, t.agentId)
    const effortIds = effortOptionIdsOf(useAgentOptionsStore.getState(), t.hostId, t.agentId)
    const liveModel = summary.prepared.config.find((o) => o.category === 'model')
    const pendingModelChange =
      Boolean(summary.provider) ||
      (liveModel !== undefined &&
        latestPicks?.[liveModel.id] !== undefined &&
        latestPicks[liveModel.id] !== liveModel.value)
    for (const [optionId, value] of Object.entries(picks ?? {})) {
      if (isDraftOnlyPick(t.hostId, t.agentId, optionId, value)) continue
      const optKey = setKey(t.hostId, t.agentId, optionId)
      if ((optionWriteGen.get(optKey) ?? 0) !== (preOpenGen.get(optionId) ?? 0)) continue
      const option = summary.prepared.config.find((o) => o.id === optionId)
      const isEffort = option?.category === 'thought_level' || (!option && effortIds.has(optionId))
      if (isEffort && pendingModelChange) continue
      if (isEffort && (!option || (option.value !== value && !isConfigValue(option, value)))) {
        if (latestPicks?.[optionId] === value) {
          unmarkTouchedOption(t.hostId, t.agentId, optionId)
          if (nonRememberedOptions.get(optKey) === value) nonRememberedOptions.delete(optKey)
          optionWriteGen.delete(optKey)
        }
        settlePick(t.hostId, t.agentId, optionId, value)
        continue
      }
      if (latestPicks?.[optionId] === value) {
        markTouchedOption(t.hostId, t.agentId, optionId, false)
      }
      // Let flushPicks retry a supported effort the agent did not apply during prepare.
      if (option?.category === 'thought_level' && option.value !== value) {
        if (isConfigValue(option, value)) continue
      }
      settlePick(t.hostId, t.agentId, optionId, value)
    }
    // Picks made while it opened go to it now, serialized in dependency order.
    flushPicks(t.hostId, t.agentId, summary.prepared?.config)
  } catch (error) {
    const now = useAgentOptionsStore.getState().prepared
    if (token !== prepareToken || now?.key !== key) return
    const sshError = errorCode(error) === 'host_offline' ? hostSshFailureMessage(t.hostId) : null
    setPrepared({ ...now, opening: false, error: sshError ?? errorMessage(error) })
    runDeferredSettles()
  }
}

function discard(sessionId: string): void {
  discarded.add(sessionId)
  host('sessions.discard', { sessionId }).catch((error: unknown) =>
    console.warn(`Could not discard the prepared session: ${errorMessage(error)}`),
  )
}

/** Removes the window's prepared session; the next use of New session prepares another. */
export function discardPrepared(options?: { keepMode?: boolean }): void {
  prepareToken += 1
  const current = useAgentOptionsStore.getState().prepared
  keepDraftOptions(current, options?.keepMode ?? true)
  setPrepared(null)
  if (current?.summary) discard(current.summary.id)
}

function keepDraftOptions(current: PreparedState | null, keepMode = true): void {
  const config = current?.summary?.prepared?.config
  if (!current || !config) return
  if (!keepMode) clearTouchedModeOptions(current.hostId, current.agentId, config)
  const key = agentKey(current.hostId, current.agentId)
  const touched = touchedDraftOptions.get(key)
  if (!touched || touched.size === 0) return
  const isTouched = (option: ConfigOption): boolean =>
    touched.has(option.id) || peerSpeedOptionIds(option.id).some((peer) => touched.has(peer))
  const kept = config.filter(
    (option) =>
      (keepMode || (option.category !== 'mode' && option.id !== CODEX_COLLABORATION_OPTION_ID)) &&
      isTouched(option),
  )
  if (kept.length === 0) return
  const existing = useAgentOptionsStore.getState().picks[key]
  for (const option of kept) {
    if (existing?.[option.id] === undefined) {
      draftOnlyOptions.delete(setKey(current.hostId, current.agentId, option.id))
    }
  }
  useAgentOptionsStore.setState((s) => ({
    picks: {
      ...s.picks,
      [key]: {
        ...Object.fromEntries(kept.map((option) => [option.id, option.value])),
        ...s.picks[key],
      },
    },
  }))
}

/**
 * 发起 `sessions.create` 前，将即将由后端接管（adopt）的预热会话句柄从前端释放。
 * 不向后端发送 `sessions.discard`，从而允许用户立即切回新建会话页并发起新的预热，
 * 避免并发创建多个新会话时复用或误删同一个预热会话。
 */
export function claimPreparedForCreate(
  hostId: string | null,
  agentId: AgentId,
  preparedId: string | null,
): void {
  const current = preparedFor(useAgentOptionsStore.getState(), hostId, agentId)
  if (!current) {
    if (preparedId === null) {
      clearTouchedOptions(hostId, agentId)
      clearDraftOptionFlags(hostId, agentId)
    }
    return
  }
  if (preparedId !== null ? current.summary?.id !== preparedId : !current.opening) return
  clearTouchedOptions(hostId, agentId)
  clearDraftOptionFlags(hostId, agentId)
  prepareToken += 1
  setPrepared(null)
}

/**
 * A session started from New session: if it adopted the prepared session, drop our handle without
 * discarding it; otherwise discard any prepared session held for that agent without copying its
 * one-off options (such as permission mode) into picks for the next session.
 * 若传入了 `expectedPreparedId`，则仅在当前预热句柄仍属于本次启动请求时才清理，避免误删并发新开的预热会话。
 */
export function sessionStarted(
  hostId: string | null,
  agentId: AgentId,
  sessionId: string,
  expectedPreparedId?: string | null,
  ownedDraftOptions?: DraftOptionsSnapshot,
): void {
  const current = preparedFor(useAgentOptionsStore.getState(), hostId, agentId)
  if (!current) {
    clearOwnedDraftOptions(hostId, agentId, ownedDraftOptions)
    return
  }
  if (expectedPreparedId !== undefined) {
    const currentId = current.summary?.id ?? null
    if (
      currentId !== sessionId &&
      (expectedPreparedId === null || currentId !== expectedPreparedId)
    ) {
      if (expectedPreparedId === null || ownedDraftOptions !== undefined) {
        clearOwnedDraftOptions(hostId, agentId, ownedDraftOptions)
      }
      return
    }
  }
  clearOwnedDraftOptions(hostId, agentId, ownedDraftOptions)
  if (
    ownedDraftOptions !== undefined &&
    current.summary &&
    current.summary.id !== sessionId &&
    (touchedDraftOptions.get(agentKey(hostId, agentId))?.size ?? 0) > 0
  ) {
    keepDraftOptions(current)
  }
  prepareToken += 1
  setPrepared(null)
  if (current.summary && current.summary.id !== sessionId) {
    discard(current.summary.id)
  }
}

/**
 * A summary of a prepared session, which the host sends to this window alone: the one it holds,
 * changed, or the one that replaced it after the agent's settings changed.
 */
export function receivePrepared(summary: SessionSummary, hostId: string | null): void {
  if (summary.origin === 'bot_main' || summary.bot !== null) return
  const current = useAgentOptionsStore.getState().prepared
  if (!current || current.hostId !== hostId || current.agentId !== summary.agentId) return
  if (summary.status !== 'ready') return
  const held = current.summary
  if (
    held &&
    held.id !== summary.id &&
    (summary.prepared?.openedAt ?? 0) < (held.prepared?.openedAt ?? 0)
  ) {
    return
  }
  // A replacement that answered ends the wait; a change to the one held does not.
  const opening = held?.id === summary.id ? current.opening : false
  setPrepared({ ...current, summary, opening, error: null })
  // 若预热会话的最新配置已不再包含先前被拒绝的选项（如切换至不支持思考等级的模型），清理残留拒绝记录。
  const liveConfig = summary.prepared?.config
  const heldConfig = held?.prepared?.config
  const heldModel = heldConfig?.find((o) => o.category === 'model')?.value
  const nextModel = liveConfig?.find((o) => o.category === 'model')?.value
  if (held && liveConfig) {
    const state = useAgentOptionsStore.getState()
    const picks = picksOf(state, hostId, summary.agentId)
    const effortIds = effortOptionIdsOf(state, hostId, summary.agentId)
    for (const option of heldConfig ?? []) {
      if (option.category === 'thought_level') effortIds.add(option.id)
    }
    for (const id of effortIds) {
      if (picks?.[id] !== undefined) continue
      if (
        heldModel !== nextModel ||
        heldConfig?.find((o) => o.id === id)?.value !== liveConfig.find((o) => o.id === id)?.value
      ) {
        unmarkTouchedOption(hostId, summary.agentId, id)
      }
    }
  }
  if (liveConfig) {
    const prefix = `${agentKey(hostId, summary.agentId)}\0`
    const liveIds = new Set(liveConfig.map((o) => o.id))
    for (const key of refused.keys()) {
      if (key.startsWith(prefix) && !liveIds.has(key.slice(prefix.length))) refused.delete(key)
    }
  }
  // The host opened it again after this window's prepare failed, so the picks go to it now.
  if (!held && current.error !== null) {
    flushPicks(hostId, summary.agentId, summary.prepared?.config)
  }
  if (!liveConfig) return
  if (!summary.provider) {
    const model = liveConfig.find((o) => o.category === 'model')
    const efforts = liveConfig.filter((o) => o.category === 'thought_level')
    for (const option of [model, ...efforts]) {
      if (!option) continue
      const key = setKey(hostId, summary.agentId, option.id)
      const queued = queuedValues.get(key)
      const picks = picksOf(useAgentOptionsStore.getState(), hostId, summary.agentId)
      const picked = picks?.[option.id]
      if (picked !== undefined && isDraftOnlyPick(hostId, summary.agentId, option.id, picked)) {
        continue
      }
      if (queued?.sessionId === summary.id && queued.gen === preparedGen) continue
      if (option !== model && model && picks?.[model.id] !== undefined) continue
      settlePick(hostId, summary.agentId, option.id, option.value)
    }
  }
  // A replaced session's queued writes and confirmation timers no longer own the draft.
  if (held && held.id !== summary.id) flushPicks(hostId, summary.agentId, liveConfig)
}

/** A prepared session the window did not discard went, as with its agent's exit. */
export function preparedRemoved(sessionId: string): boolean {
  if (discarded.delete(sessionId)) return true
  const current = useAgentOptionsStore.getState().prepared
  if (current?.summary?.id !== sessionId) return false
  prepareToken += 1
  keepDraftOptions(current)
  setPrepared(null)
  if (shown && target && !idle && !useViewStore.getState().settings.open) void prepare(target)
  return true
}

export interface SetOptionOptions {
  /**
   * When false, records the pick locally and cancels any queued/refused prepared RPC without
   * dispatching `sessions.setConfigOption` to the native prepared session. Defaults to true.
   */
  sendToPrepared?: boolean
  /**
   * When false, marks the change as programmatic (such as applying a role's suggestions) so it
   * does not overwrite the user's remembered option preferences on the host.
   */
  remember?: boolean
}

export interface SettleOptionsParams {
  /** Option ids whose queued or refused native prepared RPCs should be cancelled and ignored. */
  ignoreOptionIds?: readonly string[]
}

/**
 * Cancels any queued prepared RPC and drops any recorded refusal for `(hostId, agentId, optionId)`
 * without clearing local draft picks.
 */
export function clearOptionRefused(
  hostId: string | null,
  agentId: AgentId,
  optionId: string,
): void {
  cancelQueuedOption(hostId, agentId, optionId)
}

/** Takes back the pick of an option, as the agent's own model once a provider's is picked. */
export function dropPick(hostId: string | null, agentId: AgentId, optionId: string): void {
  const value = picksOf(useAgentOptionsStore.getState(), hostId, agentId)?.[optionId]
  if (value === undefined) return
  unmarkTouchedOption(hostId, agentId, optionId)
  draftOnlyOptions.delete(setKey(hostId, agentId, optionId))
  nonRememberedOptions.delete(setKey(hostId, agentId, optionId))
  cancelQueuedOption(hostId, agentId, optionId)
  settlePick(hostId, agentId, optionId, value)
}

function effortOptionIdsOf(
  state: ReturnType<typeof useAgentOptionsStore.getState>,
  hostId: string | null,
  agentId: AgentId,
): Set<string> {
  const entry = optionsOn(state, hostId)[agentId]
  const preparedConfigList = preparedFor(state, hostId, agentId)?.summary?.prepared?.config
  const ids = new Set<string>()
  const providerEffortId = providerEffortOptionId(harnessOf(agentId))
  if (providerEffortId) ids.add(providerEffortId)
  for (const option of [
    ...(preparedConfigList ?? []),
    ...(entry?.config ?? []),
    ...Object.values(entry?.levels ?? {}),
  ]) {
    if (option.category === 'thought_level') ids.add(option.id)
  }
  return ids
}

function hasDraftOnlyEffort(hostId: string | null, agentId: AgentId): boolean {
  const state = useAgentOptionsStore.getState()
  const picks = picksOf(state, hostId, agentId)
  if (!picks) return false
  for (const id of effortOptionIdsOf(state, hostId, agentId)) {
    const picked = picks[id]
    if (picked !== undefined && isDraftOnlyPick(hostId, agentId, id, picked)) return true
  }
  return false
}

/**
 * Drops stale draft `thought_level` picks for `(hostId, agentId)` when switching to another model
 * or provider so an earlier model's effort does not override the next model's preference or default.
 */
export function dropEffortPicks(
  hostId: string | null,
  agentId: AgentId,
  keepIds?: ReadonlySet<string>,
): void {
  const ids = effortOptionIdsOf(useAgentOptionsStore.getState(), hostId, agentId)
  for (const id of ids) {
    if (keepIds?.has(id)) continue
    unmarkTouchedOption(hostId, agentId, id)
    draftOnlyOptions.delete(setKey(hostId, agentId, id))
    nonRememberedOptions.delete(setKey(hostId, agentId, id))
    dropPick(hostId, agentId, id)
    clearOptionRefused(hostId, agentId, id)
  }
}

function activeModel(hostId: string | null, agentId: AgentId) {
  const state = useAgentOptionsStore.getState()
  const entry = optionsOn(state, hostId)[agentId]
  const live = preparedFor(state, hostId, agentId)?.summary
  const model = (live?.prepared?.config ?? entry?.config)?.find((o) => o.category === 'model')
  if (!model) return
  const pick = picksOf(state, hostId, agentId)?.[model.id]
  if (pick !== undefined) return pick
  if (live) return live.provider ? undefined : model.value
  const saved = entry?.remembered[model.id]
  return saved !== undefined && isConfigValue(model, saved) ? saved : model.value
}

/**
 * Drops stale effort picks on provider/model selection:
 * - Switching to another custom provider model always clears prior effort picks.
 * - Switching to an official model clears them when the host tracks per-model `rememberedEfforts`,
 *   but preserves them for legacy hosts (`rememberedEfforts === undefined`) so `setOption` carries
 *   the picked effort across via `carryEffortPicks`.
 */
export function dropEffortPicksForSelection(params: {
  hostId: string | null
  agentId: AgentId
  selectingProvider: boolean
  sameProviderModel: boolean
  modelId?: string
  keepIds?: ReadonlySet<string>
}): void {
  const { hostId, agentId, selectingProvider, sameProviderModel, keepIds } = params
  if (selectingProvider) {
    if (sameProviderModel) return
    dropEffortPicks(hostId, agentId, keepIds)
    return
  }
  const entry = optionsOn(useAgentOptionsStore.getState(), hostId)[agentId]
  if (entry?.rememberedEfforts === undefined) return
  if (
    params.modelId &&
    params.modelId === activeModel(hostId, agentId) &&
    !hasDraftOnlyEffort(hostId, agentId)
  ) {
    return
  }
  dropEffortPicks(hostId, agentId, keepIds)
}

/**
 * Sets an option on the prepared session, showing it at once; it stays a pick until it opens. A
 * model's pick carries the effort picked before to a level the model offers, or drops it, so the
 * first message never waits for a level the model lacks.
 */
export function setOption(
  hostId: string | null,
  agentId: AgentId,
  optionId: string,
  value: string | boolean,
  options?: SetOptionOptions,
): void {
  const optKey = setKey(hostId, agentId, optionId)
  if (options?.sendToPrepared === false) {
    if (options?.remember === false) nonRememberedOptions.set(optKey, value)
    else nonRememberedOptions.delete(optKey)
    draftOnlyOptions.set(optKey, value)
    markTouchedOption(hostId, agentId, optionId)
    cancelQueuedOption(hostId, agentId, optionId)
    pickOption(hostId, agentId, optionId, value)
    return
  }
  const state = useAgentOptionsStore.getState()
  const before = picksOf(state, hostId, agentId) ?? {}
  const entry = optionsOn(state, hostId)[agentId]
  const config = preparedFor(state, hostId, agentId)?.summary?.prepared?.config ?? entry?.config
  const isModel = config?.some((o) => o.id === optionId && o.category === 'model')
  if (isModel && activeModel(hostId, agentId) === value && !hasDraftOnlyEffort(hostId, agentId)) {
    refused.delete(optKey)
    if (options?.remember !== false && nonRememberedOptions.get(optKey) === value) {
      nonRememberedOptions.delete(optKey)
      markTouchedOption(hostId, agentId, optionId)
      pickOption(hostId, agentId, optionId, value)
      sendOption(hostId, agentId, optionId, value, options?.remember)
      return
    }
    if (!preparedFor(state, hostId, agentId)?.summary) {
      if (options?.remember === false) {
        nonRememberedOptions.set(optKey, value)
        bumpOptionWriteGen(hostId, agentId, optionId)
      }
      pickOption(hostId, agentId, optionId, value)
    }
    return
  }
  if (options?.remember === false) nonRememberedOptions.set(optKey, value)
  else nonRememberedOptions.delete(optKey)
  draftOnlyOptions.delete(optKey)
  markTouchedOption(hostId, agentId, optionId)
  pickOption(hostId, agentId, optionId, value)
  sendOption(hostId, agentId, optionId, value, options?.remember)
  if (!config || !isModel || typeof value !== 'string') return
  const effortAdjusted =
    entry?.rememberedEfforts !== undefined
      ? (() => {
          const thoughtIds = effortOptionIdsOf(state, hostId, agentId)
          const next = { ...before }
          for (const id of thoughtIds) {
            unmarkTouchedOption(hostId, agentId, id)
            draftOnlyOptions.delete(setKey(hostId, agentId, id))
            nonRememberedOptions.delete(setKey(hostId, agentId, id))
            cancelQueuedOption(hostId, agentId, id)
            delete next[id]
          }
          return next
        })()
      : carryEffortPicks(config, entry?.levels ?? {}, before, value, entry?.noLevels)
  const after = carrySpeedPicks(config, entry?.speeds, effortAdjusted, value, entry?.noSpeeds)
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  for (const id of keys) {
    const prev = before[id]
    const carried = after[id]
    const wasDraftOnly = draftOnlyOptions.delete(setKey(hostId, agentId, id))
    if (carried === prev) {
      if (wasDraftOnly && carried !== undefined) {
        sendOption(hostId, agentId, id, carried)
      }
      continue
    }
    if (carried === undefined) {
      if (prev !== undefined) {
        unmarkTouchedOption(hostId, agentId, id)
        nonRememberedOptions.delete(setKey(hostId, agentId, id))
        cancelQueuedOption(hostId, agentId, id)
        settlePick(hostId, agentId, id, prev)
      }
    } else {
      markTouchedOption(hostId, agentId, id)
      pickOption(hostId, agentId, id, carried)
      sendOption(hostId, agentId, id, carried)
    }
  }
}

function sendOption(
  hostId: string | null,
  agentId: AgentId,
  optionId: string,
  value: string | boolean,
  remember?: boolean,
): void {
  const { prepared } = useAgentOptionsStore.getState()
  const summary = prepared?.summary
  if (!summary || prepared.hostId !== hostId || summary.agentId !== agentId) return
  // One on a model provider refuses the agent's own models and their levels. The pick stays for the
  // session the send creates, which does not adopt this one.
  const offered = summary.prepared?.config.find((o) => o.id === optionId)
  if (
    summary.provider &&
    offered &&
    offered.category !== 'mode' &&
    !isConfigValue(offered, value)
  ) {
    cancelQueuedOption(hostId, agentId, optionId)
    return
  }
  const sessionId = summary.id
  const gen = preparedGen
  const key = setKey(hostId, agentId, optionId)
  const seq = ++nextSet
  latestSet.set(key, seq)
  queuedValues.set(key, { sessionId, gen, seq, value })
  const previous = optionQueues.get(sessionId)
  const run = async (): Promise<void> => {
    // Drop stale or superseded updates before issuing another host RPC.
    const current = useAgentOptionsStore.getState().prepared
    if (
      gen !== preparedGen ||
      current?.summary?.id !== sessionId ||
      current.hostId !== hostId ||
      current.summary.agentId !== agentId
    ) {
      return
    }
    if (latestSet.get(key) !== seq) return
    try {
      await host('sessions.setConfigOption', {
        sessionId,
        optionId,
        value,
        ...(remember === false ? { remember: false } : {}),
      })
      if (gen === preparedGen && latestSet.get(key) === seq) refused.delete(key)
    } catch (error: unknown) {
      const message = errorMessage(error)
      console.warn(`Could not set ${optionId} on the prepared session: ${message}`)
      // A later answer or a newer prepared session owns the option now.
      if (gen !== preparedGen || latestSet.get(key) !== seq) return
      if (useAgentOptionsStore.getState().prepared?.summary?.id !== sessionId) return
      const picks = picksOf(useAgentOptionsStore.getState(), hostId, agentId)
      if (picks?.[optionId] !== value) return
      // Take the unapplied value back out, so the row shows the value the agent kept.
      unmarkTouchedOption(hostId, agentId, optionId)
      settlePick(hostId, agentId, optionId, value)
      // 若最新预热配置已移除该选项（例如刚切到无思考等级的模型），不再保留失效的拒绝报错。
      const liveConfig = useAgentOptionsStore.getState().prepared?.summary?.prepared?.config
      if (liveConfig && !liveConfig.some((o) => o.id === optionId)) return
      refused.set(key, message)
    }
  }
  const setting = (previous ? previous.then(run) : run()).finally(() => {
    sets.delete(setting)
    if (optionQueues.get(sessionId) === setting) optionQueues.delete(sessionId)
    if (queuedValues.get(key)?.seq === seq) queuedValues.delete(key)
    const state = useAgentOptionsStore.getState()
    if (
      gen !== preparedGen ||
      latestSet.get(key) !== seq ||
      state.prepared?.summary?.id !== sessionId ||
      picksOf(state, hostId, agentId)?.[optionId] !== value
    ) {
      return
    }
    const makeSettle = (fromFallback: boolean): (() => void) => {
      const runner = (): void => {
        const latest = useAgentOptionsStore.getState().prepared
        if (
          gen !== preparedGen ||
          latestSet.get(key) !== seq ||
          latest?.summary?.id !== sessionId
        ) {
          if (deferredSettles.get(key) === runner) deferredSettles.delete(key)
          return
        }
        if (latest.opening) {
          deferredSettles.set(key, runner)
          return
        }
        if (deferredSettles.get(key) === runner) deferredSettles.delete(key)
        if (fromFallback && latest.summary?.prepared?.config) {
          const latestLive = latest.summary.prepared.config.find((o) => o.id === optionId)
          if (!latestLive || latestLive.value !== value) {
            unmarkTouchedOption(hostId, agentId, optionId)
            if (nonRememberedOptions.get(key) === value) nonRememberedOptions.delete(key)
            optionWriteGen.delete(key)
          }
        }
        settlePick(hostId, agentId, optionId, value)
      }
      return runner
    }
    // The RPC returns void. Bound the wait for a summary if the agent silently clamps a pick.
    const config = state.prepared?.summary?.prepared?.config
    const model = config?.find((o) => o.category === 'model')
    const live = config?.find((o) => o.id === optionId)
    const target = model && picksOf(state, hostId, agentId)?.[model.id]
    const entry = optionsOn(state, hostId)[agentId]
    const level = typeof target === 'string' ? entry?.levels[target] : undefined
    const effort = (live ?? offered)?.category === 'thought_level' || level?.id === optionId
    if (
      (live?.category === 'model' && live.value !== value) ||
      (effort && (target !== undefined || live?.value !== value))
    ) {
      setTimeout(makeSettle(true), 3000)
    } else makeSettle(false)()
  })
  optionQueues.set(sessionId, setting)
  sets.set(setting, { hostId, agentId, optionId, gen })
}

/**
 * Waits for the options being set, so the first message goes with them. Rejects with the agent's
 * reasons when it refused a value, so the send does not go on without one the user chose.
 */
export async function settleOptions(
  hostId: string | null,
  agentId: AgentId,
  options?: SettleOptionsParams,
): Promise<void> {
  const ignored = options?.ignoreOptionIds?.length ? new Set(options.ignoreOptionIds) : null
  if (ignored) {
    for (const optionId of ignored) {
      cancelQueuedOption(hostId, agentId, optionId)
    }
  }
  for (;;) {
    const active = [...sets.entries()]
      .filter(
        ([, meta]) =>
          meta.gen === preparedGen &&
          meta.hostId === hostId &&
          meta.agentId === agentId &&
          (!ignored || !ignored.has(meta.optionId)),
      )
      .map(([promise]) => promise)
    if (active.length === 0) break
    await Promise.allSettled(active)
  }
  const prefix = `${agentKey(hostId, agentId)}\0`
  const reasons = [...refused]
    .filter(([key]) => {
      if (!key.startsWith(prefix)) return false
      return !ignored || !ignored.has(key.slice(prefix.length))
    })
    .map(([, message]) => message)
  if (reasons.length === 0) return
  for (const key of refused.keys()) {
    if (key.startsWith(prefix) && (!ignored || !ignored.has(key.slice(prefix.length)))) {
      refused.delete(key)
    }
  }
  throw new Error([...new Set(reasons)].join('\n'))
}

/** New session is in front: it keeps the prepared session, and has one again after being idle. */
export function enterNewSession(): void {
  shown = true
  if (leftTimer) clearTimeout(leftTimer)
  leftTimer = null
  noteActivity(true)
}

/** New session left the front: its prepared session goes a minute later unless it comes back. */
export function leaveNewSession(): void {
  shown = false
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = null
  if (leftTimer) clearTimeout(leftTimer)
  leftTimer = setTimeout(() => {
    leftTimer = null
    if (!shown) discardPrepared()
  }, LEFT_MS)
}

/**
 * Typing, focus or a menu: an idle screen's prepared session comes back, and the idle wait
 * restarts. Focus and menus come with every switch, so they do not count as `prepareNow` does.
 */
export function noteActivity(looksOnly = false): void {
  if (!shown) return
  if (!looksOnly) prepareNow()
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    idleTimer = null
    idle = true
    discardPrepared()
  }, IDLE_MS)
  if (idle) {
    idle = false
    if (target) void prepare(target)
  }
}

/**
 * Opening the agent menu of the host named: a stale prepared session is replaced, and the other
 * agents of that host read again.
 */
export function refreshOnMenu(hostId: string | null, runningAgents: readonly AgentId[]): void {
  noteActivity(true)
  const current = useAgentOptionsStore.getState().prepared
  const openedAt = current?.summary?.prepared?.openedAt
  if (target && current && !current.opening && openedAt && Date.now() - openedAt > STALE_MS) {
    void prepare(target, true)
  }
  const folder = target?.hostId === hostId ? (target?.projectPath ?? null) : null
  for (const agentId of runningAgents) {
    if (current && target?.hostId === hostId && agentId === target.agentId) continue
    hostAt(hostId, 'agents.readOptions', { agentId, projectPath: folder }).catch((error: unknown) =>
      console.warn(`Could not read ${agentId}'s options: ${errorMessage(error)}`),
    )
  }
}

/** The host came back: what it held went with it, so New session in front prepares again. */
export function hostRestarted(hostId: string | null = null): void {
  // Only the host New session's folder is on lost the prepared session.
  if ((target?.hostId ?? null) !== hostId) return
  prepareToken += 1
  keepDraftOptions(useAgentOptionsStore.getState().prepared)
  setPrepared(null)
  discarded.clear()
  if (shown && target && !idle && !useViewStore.getState().settings.open) void prepare(target)
}

/** Tries the failed prepare again, waking an on-demand host when needed. */
export function retryPrepare(): void {
  if (!target) return
  wakeOnDemandHost(target.hostId)
  void prepare(target, true)
}

/**
 * Replaces the window's prepared session when it targets `projectPath`, keeping any already
 * applied draft options so switching local branches refreshes the agent's workspace context.
 */
export function refreshPreparedForProject(projectPath: string): void {
  const current = useAgentOptionsStore.getState().prepared
  if (!target || target.projectPath !== projectPath || !current) return
  keepDraftOptions(current)
  void prepare(target, true)
}

/** The agent's models were read again, so a prepared session with the older list is replaced. */
export function refreshPreparedForAgent(hostId: string | null, agentId: AgentId): void {
  const current = useAgentOptionsStore.getState().prepared
  if (!shown || !target || !current?.summary) return
  if (target.hostId !== hostId || target.agentId !== agentId) return
  if (useViewStore.getState().settings.open) {
    discardPrepared()
    return
  }
  keepDraftOptions(current)
  void prepare(target, true)
}

const setFirstRead = (hostId: string | null, agentId: AgentId, read: FirstRead | null): void =>
  useAgentOptionsStore.setState((s) => {
    const firstReads = { ...s.firstReads }
    const key = agentKey(hostId, agentId)
    if (read) firstReads[key] = read
    else delete firstReads[key]
    return { firstReads }
  })

/** Clears any recorded first-read state so a newly added or reconfigured agent can probe again. */
export function clearFirstRead(hostId: string | null, agentId: AgentId): void {
  setFirstRead(hostId, agentId, null)
}

/**
 * Reads the options of an agent whose own defaults are not cached, while New session has no
 * folder or another agent is picked to take a session over, so its menu lists the models and its
 * modes before it starts: once per agent, and after a failure only on a retry. The options reach
 * the cache as any the host sees do.
 */
export async function readFirstOptions(
  hostId: string | null,
  agentId: AgentId,
  retry = false,
): Promise<void> {
  const state = useAgentOptionsStore.getState()
  const current = state.firstReads[agentKey(hostId, agentId)]
  const cached = optionsOn(state, hostId)[agentId]
  const known = cached && !cached.provisional
  if (!optionsLoaded(state, hostId) || known || current?.reading || (current && !retry)) return
  setFirstRead(hostId, agentId, { reading: true, error: null })
  try {
    await hostAt(hostId, 'agents.readFirstOptions', { agentId })
    // An agent that turned out to need signing in read nothing, so it reads once signed in.
    const signIn = agentsOn(useAgentsStore.getState(), hostId).byId[agentId]?.signIn === 'required'
    setFirstRead(hostId, agentId, signIn ? null : { reading: false, error: null })
  } catch (error) {
    setFirstRead(hostId, agentId, { reading: false, error: errorMessage(error) })
  }
}
