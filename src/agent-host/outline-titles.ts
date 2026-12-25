// Titles the message outline shows for the user messages: a small model of the session's own
// agent summarizes them in a hidden session, removed afterwards as the reports' are. A session's
// own title is written the same way, from its first message.

import type { OutlineTitle } from '@shared/agent-host'
import { loweredLevel } from '@shared/effort'
import type { ConfigOption } from '@shared/thread'
import { REMOVAL_WAIT_MS, settledWithin } from './agent-manager/timings'
import { modelRefusal } from './light-refusals'
import { LocalizedError } from './localized-error'
import type { SessionProviderLaunchSpec } from './providers/adapters'
import { REPORT_TIMEOUT_MS, type HiddenRuntime } from './reports'

/** At most this many messages go in one summary, the newest first... */
export const SUMMARY_MESSAGES = 100
/** ...each cut to this many characters. */
export const SUMMARY_CHARS = 500
export const TITLE_CHARS = 60
/** A session whose last summary failed waits this long before the next. */
export const SUMMARY_RETRY_MS = 5 * 60_000

// As words, so Gemini is not taken for a mini model.
export const SMALL_MODEL = /\b(haiku|mini|flash|nano)\b/i

const INSTRUCTION =
  "Write a title of at most six words for each message below, in the message's own language. " +
  'Answer with only a JSON object that maps each id to its title.'

const modelOption = (config: readonly ConfigOption[]): ConfigOption | undefined =>
  config.find((option) => option.category === 'model' && option.type === 'select')

/**
 * Which model a hidden session asks: a small one of the agent's when `small`, else `model`, null keeping the agent's own. A `pinned` model is the user's pick, so an agent that no
 * longer offers it fails the request rather than asking another.
 */
export interface ModelPick {
  small: boolean
  model: string | null
  pinned?: boolean
}

/** The model the pick names among the agent's, null keeping the one the session opened with. */
export function pickModel(config: readonly ConfigOption[], pick: ModelPick): string | null {
  const choices = modelOption(config)?.choices ?? []
  if (pick.pinned) {
    if (!choices.some((choice) => choice.value === pick.model)) {
      throw new LocalizedError({ key: 'light.noModel', params: { model: pick.model ?? '' } })
    }
    return pick.model
  }
  return pick.small ? (smallModels(config, pick.model)[0] ?? null) : pick.model
}

/** At most this many small models are asked for one request, before the session's own. */
export const SMALL_MODELS_ASKED = 3

/** What a choice's provider is known by: Pi and OpenCode name it before the model's id. */
function providerOf(value: string, group: string | undefined): string {
  const slash = value.indexOf('/')
  return slash > 0 ? value.slice(0, slash) : (group ?? '')
}

/**
 * The models a request for a small one may ask, in order: small ones of the provider the session's
 * `model` is of, then those of others, and last that model, null standing for the one the hidden
 * session opened with. Leaves out the small ones known to be refused, and those `tried`.
 */
function smallModels(
  config: readonly ConfigOption[],
  model: string | null,
  refused: ReadonlySet<string> = new Set(),
  tried: ReadonlySet<string> = new Set(),
): (string | null)[] {
  const option = modelOption(config)
  const choices = option?.choices ?? []
  const own = model ?? (typeof option?.value === 'string' ? option.value : null)
  const ownGroup = choices.find((choice) => choice.value === own)?.group
  const provider = own === null ? null : providerOf(own, ownGroup)
  const small = choices.filter(
    ({ name, value }) =>
      (SMALL_MODEL.test(name) || SMALL_MODEL.test(value)) &&
      !refused.has(value) &&
      !tried.has(value),
  )
  const near = small.filter((choice) => providerOf(choice.value, choice.group) === provider)
  const models: (string | null)[] = [...near, ...small.filter((choice) => !near.includes(choice))]
    .slice(0, Math.max(0, SMALL_MODELS_ASKED - tried.size))
    .map((choice) => choice.value)
  if (own === null || (!models.includes(own) && !tried.has(own))) models.push(model)
  return models
}

/** The prompt for the newest SUMMARY_MESSAGES messages, each named by its position and cut short. */
export function summaryPrompt(
  messages: readonly { pos: number; text: string }[],
  cut: number = SUMMARY_CHARS,
  instruction: string = INSTRUCTION,
): {
  positions: number[]
  prompt: string
} {
  const picked = [...messages].sort((a, b) => b.pos - a.pos).slice(0, SUMMARY_MESSAGES)
  const list = picked.map(({ pos, text }) => ({
    id: String(pos),
    text: Array.from(text).slice(0, cut).join(''),
  }))
  return {
    positions: picked.map(({ pos }) => pos),
    prompt: `${instruction}\n\n${JSON.stringify(list)}`,
  }
}

/**
 * The titles in the agent's reply, a JSON object fenced or not, for the positions asked; null
 * when the reply holds no such object.
 */
export function parseTitles(reply: string, asked: ReadonlySet<number>): OutlineTitle[] | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(reply)?.[1]
  const text = fenced ?? reply
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end < start) return null
  let value: unknown
  try {
    value = JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const titles: OutlineTitle[] = []
  for (const [id, title] of Object.entries(value)) {
    const pos = Number(id)
    if (!/^\d+$/.test(id) || !asked.has(pos) || typeof title !== 'string') continue
    const line = title.replace(/\s+/g, ' ').trim()
    if (line) titles.push({ pos, title: Array.from(line).slice(0, TITLE_CHARS).join('') })
  }
  return titles
}

export interface SummaryRequest {
  /** The empty folder hidden sessions run in. */
  dir: string
  model: ModelPick
  messages: readonly { pos: number; text: string }[]
  /** Each message is cut to this many characters, 500 by default. */
  cut?: number
  /** What the titles are for, in its log lines: the outline's messages by default. */
  name?: string
  /**
   * What the model is asked to write for each message, ending by asking for the JSON object;
   * titles by default.
   */
  instruction?: string
  log(message: string): void
  timeoutMs?: number
  /** Optional custom model provider launch config for this hidden session. */
  providerLaunch?: SessionProviderLaunchSpec
}

export interface SmallModelRequest {
  /** The empty folder hidden sessions run in. */
  dir: string
  model: ModelPick
  prompt: string
  /** What the reply is for, in its log lines. */
  name: string
  log(message: string): void
  /**
   * Maximum time without agent activity (or fixed total wait when `maxTimeoutMs` is omitted).
   * Defaults to `REPORT_TIMEOUT_MS` (60 s).
   */
  timeoutMs?: number
  /**
   * Optional hard ceiling when incoming agent output/reasoning activity extends the inactivity
   * timer. When set, errors distinguish no initial answer (`light.noAnswer`), mid-generation stall
   * (`light.stalled`), and hitting the total ceiling (`light.timedOut`).
   */
  maxTimeoutMs?: number
  /** Optional abort signal to cancel an in-flight hidden session. */
  signal?: AbortSignal
  /** Optional custom model provider launch config for this hidden session. */
  providerLaunch?: SessionProviderLaunchSpec
}

export interface SmallModelAnswer {
  messages: string[]
  /** Display name (or id) of the model that answered, when the session reports one. */
  model: string | null
}

/**
 * Asks the model the pick names, by default the agent's small one, one prompt in a hidden session
 * of its own, then removes it, and gives the messages it answers with along with the resolved
 * model name. A small model the account cannot use gives way to the next, two at most, and then to
 * the session's own model. Rejects when the agent cannot open a session that leaves no trace, no
 * longer offers a pinned model, fails or takes longer than the timeout.
 */
export async function askSmallModelWithModel(
  runtime: HiddenRuntime,
  request: SmallModelRequest,
): Promise<SmallModelAnswer> {
  // A provider's launch names its one model; `runLightLaunch` is where that one gives way.
  if (!request.model.small || request.providerLaunch) return askOnce(runtime, request)
  const refused = runtime.refusedModels?.() ?? new Set<string>()
  const tried = new Set<string>()
  const startedAt = Date.now()
  for (;;) {
    let models: (string | null)[] = []
    const choose = (config: readonly ConfigOption[]): string | null => {
      models = smallModels(config, request.model.model, refused, tried)
      return models[0] ?? null
    }
    // The hard ceiling covers every model asked.
    const left =
      request.maxTimeoutMs === undefined
        ? {}
        : { maxTimeoutMs: request.maxTimeoutMs - (Date.now() - startedAt) }
    try {
      return await askOnce(runtime, { ...request, ...left }, choose)
    } catch (error) {
      const [model, next] = models
      const reason = modelRefusal(error)
      if (reason === null || typeof model !== 'string' || next === undefined) throw error
      if (request.signal?.aborted) throw error
      tried.add(model)
      refused.add(model)
      const instead = next === null ? "the agent's own model" : `"${next}"`
      request.log(
        `The lightweight model "${model}" was refused for ${request.name} (${reason}); asking ${instead} instead`,
      )
    }
  }
}

/** One request to one model, which `choose` picks from what the hidden session offers. */
async function askOnce(
  runtime: HiddenRuntime,
  request: SmallModelRequest,
  choose = (config: readonly ConfigOption[]) => pickModel(config, request.model),
): Promise<SmallModelAnswer> {
  const { connection } = runtime
  if (!connection.hiddenSessions) {
    request.providerLaunch?.bridgeLease?.release()
    throw new LocalizedError({ key: 'light.noRemoval' })
  }
  if (request.signal?.aborted) {
    request.providerLaunch?.bridgeLease?.release()
    throw new LocalizedError({ key: 'light.cancelled' })
  }
  const activityAware = request.maxTimeoutMs !== undefined
  const requestedIdleMs = Math.max(1, request.timeoutMs ?? REPORT_TIMEOUT_MS)
  const maxTimeoutMs = activityAware ? Math.max(1, request.maxTimeoutMs!) : requestedIdleMs
  const idleTimeoutMs = activityAware ? Math.min(requestedIdleMs, maxTimeoutMs) : requestedIdleMs
  const toSeconds = (ms: number): number => {
    const raw = ms / 1000
    return Number.isInteger(raw) ? raw : Math.max(1, Math.round(raw))
  }
  const remove = (sessionId: string): Promise<void> =>
    connection.removeHidden(sessionId, (message) =>
      request.log(`Could not remove the session of ${request.name}: ${message}`),
    )
  const releaseHidden = runtime.beginHiddenSession?.()
  const opening = connection.newSession(request.dir, {
    hidden: 'titles',
    ...(request.providerLaunch ? { providerLaunch: request.providerLaunch } : {}),
  })
  let sessionId: string | null = null
  let settled = false
  let timedOutOrAborted = false
  let sawActivity = false
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let totalTimer: ReturnType<typeof setTimeout> | null = null
  let failGuard!: (error: Error) => void

  const clearTimers = (): void => {
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    if (totalTimer) {
      clearTimeout(totalTimer)
      totalTimer = null
    }
  }

  const abortWith = (error: Error): void => {
    if (settled) return
    settled = true
    timedOutOrAborted = true
    clearTimers()
    if (sessionId) void connection.cancel(sessionId).catch(() => {})
    failGuard(error)
  }

  const armIdleTimer = (): void => {
    if (settled) return
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      if (activityAware && sawActivity) {
        abortWith(
          new LocalizedError({
            key: 'light.stalled',
            params: { seconds: toSeconds(idleTimeoutMs) },
          }),
        )
        return
      }
      abortWith(
        new LocalizedError({
          key: 'light.noAnswer',
          params: { seconds: toSeconds(idleTimeoutMs) },
        }),
      )
    }, idleTimeoutMs)
  }

  const onActivity = (): void => {
    if (settled) return
    sawActivity = true
    if (activityAware) armIdleTimer()
  }

  const onAbort = (): void => {
    abortWith(new LocalizedError({ key: 'light.cancelled' }))
  }

  const work = async (): Promise<SmallModelAnswer> => {
    const setup = await opening
    sessionId = setup.sessionId
    if (settled) return { messages: [], model: null }
    const option = modelOption(setup.config)
    // When launching with a Kettu-managed model provider, providerLaunch already binds the
    // provider endpoint and model; do not let pickModel switch to an official catalog model.
    const model = request.providerLaunch ? null : choose(setup.config)
    let activeConfig: readonly ConfigOption[] = setup.config
    if (option && model !== null && model !== option.value) {
      const updated = await connection.setConfigOption(setup.sessionId, option.id, model)
      if (Array.isArray(updated) && updated.length > 0) activeConfig = updated
    }
    if (settled) return { messages: [], model: null }
    // Lower thinking effort for lightweight single-turn utility requests so titles/translations do
    // not inherit high reasoning tiers and burn extra reasoning tokens.
    const effortOption = activeConfig.find(
      (item) => item.category === 'thought_level' && item.type === 'select',
    )
    const minimalEffort = loweredLevel(effortOption)
    if (effortOption && minimalEffort !== null) {
      try {
        await connection.setConfigOption(setup.sessionId, effortOption.id, minimalEffort)
      } catch (error) {
        request.log(
          `Could not lower thinking effort for ${request.name}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    if (settled) return { messages: [], model: null }
    const optionValue = typeof option?.value === 'string' ? option.value : null
    const effectiveValue = model ?? optionValue
    const resolvedModel =
      effectiveValue !== null
        ? (option?.choices?.find((choice) => choice.value === effectiveValue)?.name ??
          effectiveValue)
        : null
    const options = activityAware ? { onActivity } : undefined
    if (!connection.collectWithUsage) {
      const messages = await connection.collect(setup.sessionId, request.prompt, options)
      return { messages, model: resolvedModel }
    }
    const turn = await connection.collectWithUsage(setup.sessionId, request.prompt, options)
    runtime.used?.({ ...turn, model: turn.model ?? effectiveValue }, setup.sessionId)
    return { messages: turn.texts, model: resolvedModel }
  }
  const guard = new Promise<never>((_, reject) => {
    failGuard = reject
    armIdleTimer()
    if (activityAware) {
      totalTimer = setTimeout(() => {
        abortWith(
          new LocalizedError({
            key: sawActivity ? 'light.timedOut' : 'light.noAnswer',
            params: { seconds: toSeconds(maxTimeoutMs) },
          }),
        )
      }, maxTimeoutMs)
    }
    request.signal?.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([work(), guard])
  } finally {
    settled = true
    clearTimers()
    request.signal?.removeEventListener('abort', onAbort)
    try {
      if (sessionId) {
        const removing = remove(sessionId).catch(() => {})
        if (timedOutOrAborted) await settledWithin(removing, REMOVAL_WAIT_MS)
        else await removing
      }
      // One that opens after the timeout goes the same way.
      else
        void opening.then(
          (setup) => remove(setup.sessionId),
          () => {},
        )
    } finally {
      releaseHidden?.()
      request.providerLaunch?.bridgeLease?.release()
    }
  }
}

/**
 * Asks the model the pick names, by default the agent's small one, one prompt in a hidden session
 * of its own, then removes it, and gives the messages it answers with. Rejects when the agent
 * cannot open one that leaves no trace, no longer offers a pinned model, fails or takes longer
 * than the timeout.
 */
export async function askSmallModel(
  runtime: HiddenRuntime,
  request: SmallModelRequest,
): Promise<string[]> {
  return (await askSmallModelWithModel(runtime, request)).messages
}

/**
 * Asks the agent for the messages' titles in a hidden session of its own, then removes it.
 * Rejects when the agent cannot open one that leaves no trace, fails, takes longer than the
 * timeout or answers with nothing that parses.
 */
export async function writeTitles(
  runtime: HiddenRuntime,
  request: SummaryRequest,
): Promise<OutlineTitle[]> {
  const { positions, prompt } = summaryPrompt(request.messages, request.cut, request.instruction)
  const messages = await askSmallModel(runtime, {
    dir: request.dir,
    model: request.model,
    prompt,
    name: request.name ?? 'the outline titles',
    log: request.log,
    ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    ...(request.providerLaunch ? { providerLaunch: request.providerLaunch } : {}),
  })
  const titles = parseTitles(messages.join('\n'), new Set(positions))
  if (!titles) throw new Error('its reply holds no JSON object of titles')
  return titles
}
