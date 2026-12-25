// Side questions: asked beside a session and answered from its conversation, never part of it.
// Which way each agent answers, the words every way gives it, the hidden session that answers
// for an agent without a side question of its own, and the side chat as the thread stores it.

import { decodeProviderModelChoice } from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import { carriedLevel, loweredLevel } from '@shared/effort'
import {
  booleanConfigValue,
  type AgentId,
  type ConfigOption,
  type SessionProviderView,
  type SideChatEntry,
  type SideChatQueuedItem,
  type SideChatRoute,
  type SideChatSaw,
  type TokenTotals,
} from '@shared/thread'
import { removesHiddenSessions, removesHiddenSessionsForVersion } from './acp/hidden-sessions'
import { REMOVAL_WAIT_MS, settledWithin } from './agent-manager/timings'
import type { CarriedContext } from './carried-context'
import {
  SideQuestionUnsupported,
  type CollectedTurn,
  type ModelTokens,
  type OpenedSession,
  type PromptBlock,
  type PromptImageBlock,
  type SideQuestion,
  type SideQuestionOverrides,
} from './connection'
import { LocalizedError } from './localized-error'
import type { SessionProviderLaunchSpec } from './providers/adapters'
import type { HiddenRuntime } from './reports'

/** An answer's text at most, as stored and sent to clients. */
export const SIDE_ANSWER_CHARS = 100_000
/** How long an answer may take before it is given up. */
export const SIDE_TIMEOUT_MS = 180_000
/** How often a growing answer goes out to the clients. */
export const SIDE_TEXT_MS = 80
/** The steps a read-only answer lists at most. */
export const SIDE_STEPS = 8
/** Maximum pending side questions kept per session while an answer runs. */
export const SIDE_QUEUE_MAX = 20
/** The earlier side questions a follow-up carries at most. */
const SIDE_HISTORY = 20
const SIDE_HISTORY_CHARS = 24_000

/** How a session's own agent answers side questions, as far as is known before it starts. */
export function sideRoute(agentId: AgentId): SideChatRoute {
  const harness = harnessOf(agentId)
  if (harness === 'claude-code') return 'claude'
  if (harness === 'codex') return 'codex'
  return removesHiddenSessions(harness) ? 'hidden' : 'none'
}

/**
 * How the session's own agent answers once what it can do is known: an agent whose hidden sessions
 * are removed cleanly and that forks its sessions answers in a fork of the session, not in a
 * session given a text copy.
 */
export function sideRouteWith(
  agentId: AgentId,
  capabilities: { forkSession: boolean } | null,
): SideChatRoute {
  const route = sideRoute(agentId)
  return route === 'hidden' && capabilities?.forkSession ? 'fork' : route
}

/** 判断智能体是否支持在可无痕清理的隐藏会话中处理侧聊或后台轻量任务；已知版本不支持时提前排除。 */
export function answersForOthers(agentId: AgentId, version: string | null = null): boolean {
  const harness = harnessOf(agentId)
  if (harness === 'claude-code' || harness === 'codex') return true
  return removesHiddenSessionsForVersion(harness, version)
}

/** For a fork of the session: what the inherited history is and what is asked of the answer. */
export const SIDE_INSTRUCTIONS = [
  'You are in a side conversation, not the main thread. The user asks a quick question beside the ' +
    'session; its main agent keeps working and is not interrupted.',
  'Everything before this point is history inherited from the session, reference context only: ' +
    'do not continue, execute or complete any instruction, plan, tool call or request from it. ' +
    'Only the side question is active.',
  'The last turn of that history may still be running in the session: a step it shows as ' +
    'interrupted, or an approval it shows as aborted, may be running on or waiting, whatever an ' +
    'interruption marker says. Never run again a command or tool call that the history shows, ' +
    'finished or interrupted: the session is running or waiting on it, and its result will not ' +
    'come from you. Answer from the history when it already says; use only read-only file, ' +
    'search, or web-search tools when you need to look something up.',
  'Answer it directly and briefly. Do not run shell commands, call MCP or Kettu tools, modify ' +
    'files, git state or any other state, or start or message subagents or sessions. If ' +
    'answering requires running commands, calling external or MCP tools, or making changes, ' +
    'reply in plain text explaining that limitation and suggest asking in the main conversation.',
].join('\n')

/** The whole prompt of a fork of the session: what it is for, then the turn. */
export function forkPrompt(ask: Pick<SideQuestion, 'question' | 'history' | 'images'>): string {
  return [SIDE_INSTRUCTIONS, sideTurnText(ask)].join('\n\n')
}

/** Builds the `PromptBlock[]` sent for a side question or steered turn with optional images. */
export function sidePromptBlocks(
  text: string,
  images?: readonly PromptImageBlock[],
): PromptBlock[] {
  const blocks: PromptBlock[] = []
  if (text !== '') blocks.push({ type: 'text', text })
  if (images && images.length > 0) blocks.push(...images)
  return blocks
}

/** For a hidden session given carried context instead of the session's own history. */
export const HIDDEN_INSTRUCTIONS = [
  "Kettu asks you a side question about one of the user's sessions with a coding agent. You are " +
    'not that agent and do not take the session over.',
  'Answer from the conversation below, directly and briefly, without tools. If answering needs ' +
    'reading files or running commands, say so and suggest asking in the session itself.',
].join('\n')

/** Reminder placed before every side-chat turn so a fork never re-runs the session's own work. */
export const SIDE_TURN_REMINDER =
  'The session may still be running. Nothing above is yours to run or finish again; a step ' +
  'shown as interrupted is still running there.'

/**
 * Lightweight boundary placed before a native side question so the model does not answer or
 * continue an unanswered user message still pending in the main conversation.
 */
export const NATIVE_SIDE_BOUNDARY =
  'Use the main conversation strictly as read-only background context. Answer ONLY the side ' +
  'question below; do not answer, continue, or respond to any pending or unanswered message in ' +
  'the main conversation.'

/** Frames a question for an agent's native side-question endpoint without altering the main thread. */
export function nativeSidePrompt(question: string): string {
  return `${NATIVE_SIDE_BOUNDARY}\n\nSide question:\n${question}`
}

/** Thrown when a session's side-chat queue already holds `SIDE_QUEUE_MAX` pending questions. */
export class SideChatQueueFullError extends Error {
  constructor(readonly max: number = SIDE_QUEUE_MAX) {
    super(`Side-chat queue limit (${max}) reached`)
    this.name = 'SideChatQueueFullError'
  }
}

/** Lightweight per-session FIFO queue for side questions submitted while an answer is running. */
export class SideChatQueue {
  private readonly queues = new Map<string, SideChatQueuedItem[]>()

  constructor(private readonly max: number = SIDE_QUEUE_MAX) {}

  list(sessionId: string): SideChatQueuedItem[] {
    return [...(this.queues.get(sessionId) ?? [])]
  }

  has(sessionId: string): boolean {
    return (this.queues.get(sessionId)?.length ?? 0) > 0
  }

  find(sessionId: string, itemId: string): SideChatQueuedItem | null {
    return this.queues.get(sessionId)?.find((item) => item.id === itemId) ?? null
  }

  enqueue(sessionId: string, item: SideChatQueuedItem): SideChatQueuedItem[] {
    const existing = this.queues.get(sessionId) ?? []
    if (existing.length >= this.max) throw new SideChatQueueFullError(this.max)
    const next = [...existing, item]
    this.queues.set(sessionId, next)
    return [...next]
  }

  /** Moves an existing queued item to the front so it runs next when a steer falls back. */
  moveToFront(sessionId: string, itemId: string): SideChatQueuedItem[] | null {
    const existing = this.queues.get(sessionId)
    if (!existing) return null
    const index = existing.findIndex((item) => item.id === itemId)
    if (index === -1) return null
    if (index === 0) return [...existing]
    const next = [existing[index]!, ...existing.slice(0, index), ...existing.slice(index + 1)]
    this.queues.set(sessionId, next)
    return [...next]
  }

  remove(
    sessionId: string,
    itemId: string,
  ): { removed: SideChatQueuedItem | null; queue: SideChatQueuedItem[] } {
    const existing = this.queues.get(sessionId)
    if (!existing) return { removed: null, queue: [] }
    const index = existing.findIndex((item) => item.id === itemId)
    if (index === -1) return { removed: null, queue: [...existing] }
    const removed = existing[index]!
    const next = [...existing.slice(0, index), ...existing.slice(index + 1)]
    if (next.length === 0) this.queues.delete(sessionId)
    else this.queues.set(sessionId, next)
    return { removed, queue: [...next] }
  }

  shift(sessionId: string): { next: SideChatQueuedItem | null; queue: SideChatQueuedItem[] } {
    const existing = this.queues.get(sessionId)
    if (!existing || existing.length === 0) return { next: null, queue: [] }
    const [next, ...rest] = existing
    if (rest.length === 0) this.queues.delete(sessionId)
    else this.queues.set(sessionId, rest)
    return { next: next!, queue: [...rest] }
  }

  clear(sessionId: string): SideChatQueuedItem[] {
    const existing = this.queues.get(sessionId) ?? []
    this.queues.delete(sessionId)
    return [...existing]
  }

  clearAll(): void {
    this.queues.clear()
  }
}

/** The question as the agent gets it, with the passage it is about quoted before it. */
export function questionText(question: string, quote: string | null): string {
  if (!quote) return question
  const quoted = quote
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n')
  return question !== '' ? `${quoted}\n\n${question}` : quoted
}

function questionWithImagesNote(
  question: string,
  quote: string | null,
  images?: readonly { name: string }[],
): string {
  const base = questionText(question, quote)
  if (!images || images.length === 0) return base
  const note = `[Attached ${images.length === 1 ? 'image' : 'images'}: ${images.map((img) => img.name).join(', ')}]`
  return base !== '' ? `${base}\n${note}` : note
}

/** Full question text of a side-chat entry, including any guidance steered into its turn. */
export function entryQuestionText(
  entry: Pick<SideChatEntry, 'question' | 'quote' | 'images' | 'steers'>,
): string {
  const base = questionWithImagesNote(entry.question, entry.quote, entry.images)
  if (!entry.steers || entry.steers.length === 0) return base
  const steered = entry.steers.map((item) =>
    questionWithImagesNote(item.question, item.quote, item.images),
  )
  return [base, ...steered].filter(Boolean).join('\n\n')
}

/** The answered side questions a follow-up carries, oldest first. */
export function sideHistory(
  entries: readonly SideChatEntry[],
): { question: string; answer: string }[] {
  const answered = entries.filter((entry) => entry.status === 'answered' && entry.answer !== '')
  const picked: { question: string; answer: string }[] = []
  let used = 0
  for (let i = answered.length - 1; i >= 0 && picked.length < SIDE_HISTORY; i--) {
    const entry = answered[i]!
    const turn = { question: entryQuestionText(entry), answer: entry.answer }
    used += turn.question.length + turn.answer.length
    if (used > SIDE_HISTORY_CHARS && picked.length > 0) break
    picked.unshift(turn)
  }
  return picked
}

/**
 * The turn a fork or a hidden session is sent: the earlier side questions, a reminder that the
 * session runs on, then the question. A fork told only in its instructions ran the interrupted
 * command again and finished the session's task.
 */
export function sideTurnText(ask: Pick<SideQuestion, 'question' | 'history' | 'images'>): string {
  const parts: string[] = []
  if (ask.history.length > 0) {
    const earlier = ask.history.map((turn) => `Q: ${turn.question}\nA: ${turn.answer}`)
    parts.push(`<earlier_side_questions>\n${earlier.join('\n\n')}\n</earlier_side_questions>`)
  }
  parts.push(SIDE_TURN_REMINDER)
  const question = ask.question.trim()
  parts.push(
    question !== ''
      ? `Side question:\n${ask.question}`
      : 'Side question:\n(See the attached image(s).)',
  )
  return parts.join('\n\n')
}

/** The whole prompt of a hidden session: what it is for, the carried conversation and the turn. */
export function hiddenPrompt(
  carried: string | null,
  ask: Pick<SideQuestion, 'question' | 'history' | 'images'>,
): string {
  return [
    HIDDEN_INSTRUCTIONS,
    carried ?? 'The session has no conversation yet.',
    sideTurnText(ask),
  ].join('\n\n')
}

/** What an answer from the agent's own side question or fork saw: the whole conversation. */
export function ownSaw(
  route: 'claude' | 'codex' | 'fork',
  fellBackFrom: SideChatSaw['fellBackFrom'] = null,
  compacted = 0,
): SideChatSaw {
  return { source: route === 'claude' ? 'agent' : 'fork', compacted, copy: null, fellBackFrom }
}

/** What a hidden session was given of the conversation, as the side chat names it. */
export function copySaw(
  carried: CarriedContext | null,
  fellBackFrom: SideChatSaw['fellBackFrom'],
  compacted: number,
): SideChatSaw {
  const copy = carried
    ? {
        turns: carried.turns,
        total: carried.total,
        first: carried.keepsFirst,
        bytes: Buffer.byteLength(carried.text, 'utf8'),
      }
    : { turns: 0, total: 0, first: false, bytes: 0 }
  return { source: 'copy', compacted, copy, fellBackFrom }
}

const FAST_ALIASES = new Set(['fast', 'priority'])
const STANDARD_SPEED_ALIASES = new Set(['default', 'standard', 'off', 'normal'])

const isFastBooleanOption = (option: ConfigOption): boolean =>
  option.type === 'boolean' &&
  (option.id === 'fast-mode' || option.id === 'fast' || /fast/i.test(option.id))

const isSpeedSelectOption = (option: ConfigOption): boolean =>
  option.category === 'model_config' && option.type === 'select' && option.id === 'service-tier'

/** The active `thought_level` value of a session's config, or null when absent. */
export function effortOf(config: readonly ConfigOption[]): string | null {
  const option = config.find((o) => o.category === 'thought_level' && o.type === 'select')
  return typeof option?.value === 'string' ? option.value : null
}

/** The active fast-mode state of a session's config, or null when absent or non-binary (e.g. ultrafast). */
export function fastOf(config: readonly ConfigOption[]): boolean | null {
  const boolOption = config.find(isFastBooleanOption)
  if (boolOption) return booleanConfigValue(boolOption) ?? null
  const speedOption = config.find(isSpeedSelectOption)
  if (speedOption && typeof speedOption.value === 'string') {
    const normalized = speedOption.value.trim().toLowerCase()
    if (STANDARD_SPEED_ALIASES.has(normalized)) return false
    if (FAST_ALIASES.has(normalized)) return true
  }
  return null
}

/**
 * Whether any requested side-chat override (`model`, `effort`, `fast`) differs from the session's
 * active configuration (treating a model choice's `shownAs` alias as matching the active model).
 */
export function sideOverridesDiffer(
  config: readonly ConfigOption[],
  overrides: SideQuestionOverrides | undefined,
  sessionProvider?: SessionProviderView | null,
): boolean {
  if (!overrides) return false
  const wantedModel =
    typeof overrides.model === 'string' && overrides.model.trim() !== '' ? overrides.model : null
  if (wantedModel !== null) {
    const decoded = decodeProviderModelChoice(wantedModel)
    if (decoded) {
      if (
        !sessionProvider ||
        sessionProvider.providerId !== decoded.providerId ||
        sessionProvider.model !== decoded.modelId
      ) {
        return true
      }
    } else if (sessionProvider) {
      return true
    } else {
      const modelOption = config.find((o) => o.category === 'model' && o.type === 'select')
      if (!modelOption || typeof modelOption.value !== 'string') return true
      const activeChoice = modelOption.choices?.find((choice) => choice.value === modelOption.value)
      if (wantedModel !== modelOption.value && wantedModel !== activeChoice?.shownAs) return true
    }
  }
  const wantedEffort =
    typeof overrides.effort === 'string' && overrides.effort.trim() !== '' ? overrides.effort : null
  if (wantedEffort !== null) {
    const activeEffort = effortOf(config)
    if (activeEffort === null || wantedEffort !== activeEffort) return true
  }
  if (typeof overrides.fast === 'boolean') {
    if (config.length === 0) return true
    const fastOption = config.find(isFastBooleanOption) ?? config.find(isSpeedSelectOption)
    const activeFast = fastOption ? fastOf(config) : false
    if (activeFast === null || overrides.fast !== activeFast) return true
  }
  return false
}

function resolveForkModelChoice(option: ConfigOption, model: string): string | null {
  const choices = option.choices
  if (!choices || choices.length === 0) return null
  if (choices.some((choice) => choice.value === model)) return model
  const byModelId = choices.filter((choice) => choice.modelId === model)
  if (byModelId.length === 1) return byModelId[0]!.value
  if (byModelId.length > 1) {
    const canonical = byModelId.filter((choice) => !choice.shownAs)
    if (canonical.length === 1) return canonical[0]!.value
  }
  return null
}

/** Sets the model on a session the agent opened when it offers it, so it answers as the session does. */
async function useModel(
  connection: HiddenRuntime['connection'],
  setup: OpenedSession,
  model: string | null,
): Promise<ConfigOption[]> {
  const option = setup.config.find((o) => o.category === 'model' && o.type === 'select')
  if (!option || model === null) return setup.config
  const target = resolveForkModelChoice(option, model)
  if (target !== null && target !== option.value) {
    const updated = await connection.setConfigOption(setup.sessionId, option.id, target)
    return Array.isArray(updated) && updated.length > 0 ? updated : setup.config
  }
  return setup.config
}

/**
 * Sets `thought_level` on an opened hidden/forked session to `effort` (falling back to the nearest
 * lower supported level via `carriedLevel` when the model lacks that exact tier). Best-effort: an
 * adapter that refuses the override still answers at its active effort.
 */
async function useEffort(
  connection: HiddenRuntime['connection'],
  sessionId: string,
  config: readonly ConfigOption[],
  effort: string | null,
  signal: AbortSignal,
  log: (message: string) => void,
): Promise<readonly ConfigOption[]> {
  if (!effort) return config
  const option = config.find((o) => o.category === 'thought_level' && o.type === 'select')
  if (!option) return config
  const target = option.choices?.some((choice) => choice.value === effort)
    ? effort
    : carriedLevel(option, effort)
  if (target === null || target === option.value) return config
  try {
    const updated = await connection.setConfigOption(sessionId, option.id, target)
    return Array.isArray(updated) && updated.length > 0 ? updated : config
  } catch (error) {
    if (signal.aborted) throw error
    log(
      `Could not set thinking effort on ${sessionId} to ${target}: ${error instanceof Error ? error.message : String(error)}`,
    )
    return config
  }
}

/**
 * Sets fast mode on an opened hidden/forked session when it exposes a boolean fast toggle
 * (`fast-mode` / `fast`) or a multi-tier `service-tier` select with Fast and Standard choices.
 */
async function useFast(
  connection: HiddenRuntime['connection'],
  sessionId: string,
  config: readonly ConfigOption[],
  fast: boolean | null,
  signal: AbortSignal,
  log: (message: string) => void,
): Promise<readonly ConfigOption[]> {
  if (typeof fast !== 'boolean') return config
  const boolOption = config.find(isFastBooleanOption)
  if (boolOption) {
    if (booleanConfigValue(boolOption) === fast) return config
    try {
      const updated = await connection.setConfigOption(sessionId, boolOption.id, fast)
      return Array.isArray(updated) && updated.length > 0 ? updated : config
    } catch (error) {
      if (signal.aborted) throw error
      log(
        `Could not set fast mode on ${sessionId} to ${String(fast)}: ${error instanceof Error ? error.message : String(error)}`,
      )
      return config
    }
  }
  const speedOption = config.find(isSpeedSelectOption)
  if (!speedOption?.choices) return config
  const targetChoice = fast
    ? speedOption.choices.find(
        (choice) =>
          FAST_ALIASES.has(choice.value.trim().toLowerCase()) ||
          FAST_ALIASES.has(choice.name.trim().toLowerCase()),
      )
    : speedOption.choices.find((choice) =>
        STANDARD_SPEED_ALIASES.has(choice.value.trim().toLowerCase()),
      )
  if (!targetChoice || targetChoice.value === speedOption.value) return config
  try {
    const updated = await connection.setConfigOption(sessionId, speedOption.id, targetChoice.value)
    return Array.isArray(updated) && updated.length > 0 ? updated : config
  } catch (error) {
    if (signal.aborted) throw error
    log(
      `Could not set speed tier on ${sessionId} to ${targetChoice.value}: ${error instanceof Error ? error.message : String(error)}`,
    )
    return config
  }
}

/**
 * Lowers a fork's `thought_level` option to the lowest safer level offered, used for lightweight
 * background next-message suggestions. Best-effort: an adapter that refuses the override still
 * answers at its inherited effort.
 */
async function useLowestEffort(
  connection: HiddenRuntime['connection'],
  sessionId: string,
  config: readonly ConfigOption[],
  signal: AbortSignal,
  log: (message: string) => void,
): Promise<void> {
  const option = config.find((o) => o.category === 'thought_level' && o.type === 'select')
  const target = loweredLevel(option)
  if (!option || target === null) return
  try {
    await connection.setConfigOption(sessionId, option.id, target)
  } catch (error) {
    if (!signal.aborted) {
      log(
        `Could not lower thinking effort on fork ${sessionId} to ${target}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
}

export interface HiddenAnswerRequest {
  /** The folder the hidden session runs in: Kettu's own, never the project's. */
  dir: string
  prompt: string
  /** Optional image blocks attached to the side question. */
  images?: readonly PromptImageBlock[]
  /** The model to set on the hidden session when the agent offers it. */
  model: string | null
  /** Optional reasoning effort to apply on the hidden session when offered. */
  effort?: string | null
  /** Optional fast mode to apply on the hidden session when offered. */
  fast?: boolean | null
  /** Optional Model API provider launch spec for this hidden session. */
  providerLaunch?: SessionProviderLaunchSpec
  signal: AbortSignal
  text(answer: string): void
  log(message: string): void
  timeoutMs?: number
}

export interface HiddenAnswerResult {
  text: string
  model: string | null
}

/** Extracts the concrete model identifier from a provider launch spec, when present. */
export function providerLaunchModel(launch: SessionProviderLaunchSpec | undefined): string | null {
  const raw =
    launch?.codexThreadConfig?.model ??
    launch?.opencodeProviderEntry?.modelRef.id ??
    launch?.acpModel ??
    launch?.claudeFlagEnv?.ANTHROPIC_MODEL ??
    launch?.env?.ANTHROPIC_MODEL ??
    null
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null
}

/**
 * Resolves the concrete selected model from a session's config options, preferring a choice's
 * explicit `modelId` or `shownAs` alias and returning null for an unresolved `'default'` entry.
 */
export function activeConfigModel(config: readonly ConfigOption[]): string | null {
  const option = config.find((o) => o.category === 'model' && o.type === 'select')
  if (!option || typeof option.value !== 'string') return null
  const value = option.value.trim()
  if (value === '') return null
  const choice = option.choices?.find((item) => item.value === value)
  if (choice?.modelId && choice.modelId.trim() !== '') return choice.modelId.trim()
  if (choice?.shownAs && choice.shownAs.trim() !== '') return choice.shownAs.trim()
  return value === 'default' ? null : value
}

/**
 * Answers in a hidden session of the agent's own, then removes it, returning both the answer text
 * and the concrete model that produced it when known.
 */
export async function answerHiddenWithUsage(
  runtime: HiddenRuntime,
  request: HiddenAnswerRequest,
): Promise<HiddenAnswerResult> {
  const { connection } = runtime
  const timeoutMs = request.timeoutMs ?? SIDE_TIMEOUT_MS
  const blocks = sidePromptBlocks(request.prompt, request.images)
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = AbortSignal.any([request.signal, timeout])
  if (connection.answerQuestionWithUsage || connection.answerQuestion) {
    const releaseHidden = runtime.beginHiddenSession?.()
    try {
      let answer = ''
      const grow = (delta: string): void => {
        answer += delta
        request.text(answer)
      }
      const overrides: SideQuestionOverrides = {
        ...(typeof request.model === 'string' && request.model !== ''
          ? { model: request.model }
          : {}),
        ...(typeof request.effort === 'string' && request.effort !== ''
          ? { effort: request.effort }
          : {}),
        ...(typeof request.fast === 'boolean' ? { fast: request.fast } : {}),
        ...(request.providerLaunch ? { providerLaunch: request.providerLaunch } : {}),
      }
      const hasOverrides = Object.keys(overrides).length > 0
      if (connection.answerQuestionWithUsage) {
        return hasOverrides
          ? await connection.answerQuestionWithUsage(request.dir, blocks, grow, signal, overrides)
          : await connection.answerQuestionWithUsage(request.dir, blocks, grow, signal)
      }
      const text = hasOverrides
        ? await connection.answerQuestion!(request.dir, blocks, grow, signal, overrides)
        : await connection.answerQuestion!(request.dir, blocks, grow, signal)
      return { text, model: request.model ?? providerLaunchModel(request.providerLaunch) }
    } catch (error) {
      if (timeout.aborted) {
        throw new LocalizedError(
          { key: 'light.noAnswer', params: { seconds: timeoutMs / 1000 } },
          { cause: error },
        )
      }
      throw error
    } finally {
      releaseHidden?.()
    }
  }
  if (!connection.hiddenSessions) {
    throw new LocalizedError({ key: 'light.noRemoval' })
  }
  const remove = (sessionId: string): Promise<void> =>
    connection.removeHidden(sessionId, (message) =>
      request.log(`Could not remove the session of a side question: ${message}`),
    )
  const releaseHidden = runtime.beginHiddenSession?.()
  const opening = connection.newSession(request.dir, {
    hidden: 'titles',
    ...(request.providerLaunch ? { providerLaunch: request.providerLaunch } : {}),
  })
  let sessionId: string | null = null
  const stop = (): void => {
    if (sessionId) void connection.cancel(sessionId).catch(() => {})
  }
  signal.addEventListener('abort', stop)
  try {
    const setup = await opening
    sessionId = setup.sessionId
    signal.throwIfAborted()
    const afterModel = await useModel(connection, setup, request.model)
    if (timeout.aborted) {
      throw new LocalizedError({ key: 'light.noAnswer', params: { seconds: timeoutMs / 1000 } })
    }
    signal.throwIfAborted()
    const afterEffort = await useEffort(
      connection,
      setup.sessionId,
      afterModel,
      request.effort ?? null,
      signal,
      request.log,
    )
    if (timeout.aborted) {
      throw new LocalizedError({ key: 'light.noAnswer', params: { seconds: timeoutMs / 1000 } })
    }
    signal.throwIfAborted()
    await useFast(
      connection,
      setup.sessionId,
      afterEffort,
      request.fast ?? null,
      signal,
      request.log,
    )
    if (timeout.aborted) {
      throw new LocalizedError({ key: 'light.noAnswer', params: { seconds: timeoutMs / 1000 } })
    }
    signal.throwIfAborted()
    const prompt = request.images && request.images.length > 0 ? blocks : request.prompt
    let messages: string[]
    let collectedModel: string | null = null
    if (connection.collectWithUsage) {
      const turn = await connection.collectWithUsage(setup.sessionId, prompt)
      runtime.used?.(turn, setup.sessionId)
      messages = turn.texts
      collectedModel = turn.model ?? turn.models?.[0]?.model ?? null
    } else {
      messages = await connection.collect(setup.sessionId, prompt)
    }
    if (timeout.aborted) {
      throw new LocalizedError({ key: 'light.noAnswer', params: { seconds: timeoutMs / 1000 } })
    }
    signal.throwIfAborted()
    const answer = messages.join('\n\n')
    request.text(answer)
    return {
      text: answer,
      model:
        collectedModel ??
        activeConfigModel(afterModel) ??
        request.model ??
        providerLaunchModel(request.providerLaunch),
    }
  } finally {
    signal.removeEventListener('abort', stop)
    try {
      if (sessionId) {
        const removing = remove(sessionId).catch(() => {})
        if (signal.aborted) await settledWithin(removing, REMOVAL_WAIT_MS)
        else await removing
      }
      // One that opens after it was given up goes the same way.
      else
        void opening.then(
          (setup) => remove(setup.sessionId),
          () => {},
        )
    } finally {
      releaseHidden?.()
    }
  }
}

/**
 * Answers in a hidden session of the agent's own, then removes it: through `answerQuestion` where
 * the agent has it, which streams and runs without tools, else by collecting a prompt's messages.
 * Rejects when the agent cannot open one that leaves no trace, fails, is stopped or takes too long.
 */
export async function answerHidden(
  runtime: HiddenRuntime,
  request: HiddenAnswerRequest,
): Promise<string> {
  return (await answerHiddenWithUsage(runtime, request)).text
}

export interface ForkAnswerRequest {
  /** Forks the session where no thread shows the fork; rejects when the agent cannot. */
  open(signal?: AbortSignal): Promise<OpenedSession>
  prompt: string
  /** Optional image blocks attached to the side question. */
  images?: readonly PromptImageBlock[]
  /** The model to set on the fork when the agent offers it. */
  model: string | null
  /** Optional reasoning effort to apply on the fork when offered. */
  effort?: string | null
  /** Optional fast mode to apply on the fork when offered. */
  fast?: boolean | null
  /**
   * Lowers thinking effort on the fork to its lowest safer offered level after syncing the model,
   * used for lightweight background next-message suggestions.
   */
  minimizeEffort?: boolean
  signal: AbortSignal
  text(answer: string): void
  log(message: string): void
  timeoutMs?: number
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new Error('Aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

export interface ForkAnswerResult {
  /** The fork, whose usage is its own and not the session's it was made from. */
  sessionId: string
  text: string
  tokens: TokenTotals | null
  model: string | null
  models: ModelTokens[]
  /** End-to-end wall-clock duration from fork open through collect completion, in milliseconds. */
  durationMs: number
  /** Subprocess cold-start / handshake duration in milliseconds, when reported by the adapter. */
  coldStartMs: number | null
  /** Wall-clock duration spent opening the fork session, in milliseconds. */
  forkOpenMs: number
  /** Wall-clock duration spent running the collect turn, in milliseconds. */
  collectDurationMs: number
}

function selectedModelOf(config: readonly ConfigOption[]): string | null {
  return activeConfigModel(config)
}

/**
 * Answers in a fork of the session the agent makes, then removes the fork, however the answer
 * ended, returning text along with collected token usage, model, and timing metrics. Rejects with
 * `SideQuestionUnsupported` when the agent cannot remove a hidden session without a trace or the
 * fork cannot be made, so the question can go another way; any other failure, a stop or a time-out
 * rejects as it is.
 */
export async function answerForkWithUsage(
  runtime: HiddenRuntime,
  request: ForkAnswerRequest,
): Promise<ForkAnswerResult> {
  const { connection } = runtime
  if (!connection.hiddenSessions) {
    throw new SideQuestionUnsupported(
      "the agent's hidden sessions cannot be removed without a trace",
    )
  }
  const timeoutMs = request.timeoutMs ?? SIDE_TIMEOUT_MS
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = AbortSignal.any([request.signal, timeout])
  signal.throwIfAborted()
  const remove = (sessionId: string): Promise<void> =>
    connection.removeHidden(sessionId, (message) =>
      request.log(`Could not remove the fork of a side question: ${message}`),
    )
  const releaseHidden = runtime.beginHiddenSession?.()
  let sessionId: string | null = null
  const stop = (): void => {
    if (sessionId) void connection.cancel(sessionId).catch(() => {})
  }
  signal.addEventListener('abort', stop)
  const startedAt = performance.now()
  const opening = request.open(signal)
  // Avoid an unhandled rejection if abort or timeout settles before `opening` rejects.
  opening.catch(() => {})
  let setup: OpenedSession
  try {
    try {
      setup = await raceAbort(opening, signal)
    } catch (error) {
      if (timeout.aborted) {
        throw new LocalizedError(
          { key: 'light.noAnswer', params: { seconds: timeoutMs / 1000 } },
          { cause: error },
        )
      }
      if (request.signal.aborted) throw error
      throw new SideQuestionUnsupported(
        `the session could not be forked: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const forkOpenMs = Math.max(0, Math.round(performance.now() - startedAt))
    sessionId = setup.sessionId
    signal.throwIfAborted()
    const afterModel = await useModel(connection, setup, request.model)
    let currentConfig: readonly ConfigOption[] = afterModel
    if (typeof request.effort === 'string' && request.effort !== '') {
      if (timeout.aborted) {
        throw new LocalizedError({ key: 'light.noAnswer', params: { seconds: timeoutMs / 1000 } })
      }
      signal.throwIfAborted()
      currentConfig = await useEffort(
        connection,
        setup.sessionId,
        currentConfig,
        request.effort,
        signal,
        request.log,
      )
    } else if (request.minimizeEffort) {
      if (timeout.aborted) {
        throw new LocalizedError({ key: 'light.noAnswer', params: { seconds: timeoutMs / 1000 } })
      }
      signal.throwIfAborted()
      await useLowestEffort(connection, setup.sessionId, currentConfig, signal, request.log)
    }
    if (typeof request.fast === 'boolean') {
      if (timeout.aborted) {
        throw new LocalizedError({ key: 'light.noAnswer', params: { seconds: timeoutMs / 1000 } })
      }
      signal.throwIfAborted()
      await useFast(connection, setup.sessionId, currentConfig, request.fast, signal, request.log)
    }
    if (timeout.aborted) {
      throw new LocalizedError({ key: 'light.noAnswer', params: { seconds: timeoutMs / 1000 } })
    }
    signal.throwIfAborted()
    const promptInput =
      request.images && request.images.length > 0
        ? sidePromptBlocks(request.prompt, request.images)
        : request.prompt
    const collectStartedAt = performance.now()
    let collected: CollectedTurn
    if (connection.collectWithUsage) {
      collected = await connection.collectWithUsage(setup.sessionId, promptInput)
    } else {
      const texts = await connection.collect(setup.sessionId, promptInput)
      collected = {
        texts,
        tokens: null,
        model: null,
        models: [],
        durationMs: Math.max(0, Math.round(performance.now() - collectStartedAt)),
        coldStartMs: null,
      }
    }
    const collectDurationMs =
      typeof collected.durationMs === 'number' && Number.isFinite(collected.durationMs)
        ? Math.max(0, Math.round(collected.durationMs))
        : Math.max(0, Math.round(performance.now() - collectStartedAt))
    if (timeout.aborted) {
      throw new LocalizedError({ key: 'light.noAnswer', params: { seconds: timeoutMs / 1000 } })
    }
    signal.throwIfAborted()
    const answer = collected.texts.join('\n\n')
    request.text(answer)
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt))
    const resolvedModel =
      collected.model ??
      collected.models?.[0]?.model ??
      selectedModelOf(currentConfig) ??
      request.model ??
      null
    return {
      sessionId: setup.sessionId,
      text: answer,
      tokens: collected.tokens ?? null,
      model: resolvedModel,
      models: collected.models ?? [],
      durationMs,
      coldStartMs:
        typeof collected.coldStartMs === 'number' && Number.isFinite(collected.coldStartMs)
          ? Math.max(0, Math.round(collected.coldStartMs))
          : null,
      forkOpenMs,
      collectDurationMs,
    }
  } finally {
    signal.removeEventListener('abort', stop)
    try {
      if (sessionId) {
        const removing = remove(sessionId).catch(() => {})
        if (signal.aborted) await settledWithin(removing, REMOVAL_WAIT_MS)
        else await removing
      }
      // One that opens after it was given up goes the same way.
      else
        void opening.then(
          (opened) => remove(opened.sessionId),
          () => {},
        )
    } finally {
      releaseHidden?.()
    }
  }
}

/**
 * Answers in a fork of the session the agent makes, then removes the fork, however the answer
 * ended. Rejects with `SideQuestionUnsupported` when the agent cannot remove a hidden session
 * without a trace or the fork cannot be made, so the question can go another way; any other
 * failure, a stop or a time-out rejects as it is.
 */
export async function answerFork(
  runtime: HiddenRuntime,
  request: ForkAnswerRequest,
): Promise<string> {
  return (await answerForkWithUsage(runtime, request)).text
}
