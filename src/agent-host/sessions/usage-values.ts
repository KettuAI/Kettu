// Tokens, models and prompt cache of a turn.

import { decodeProviderModelChoice } from '@shared/agent-providers'
import type { ContextBreakdown } from '@shared/agent-host'
import { contextKey } from '@shared/context'
import { harnessOf } from '@shared/thread'
import type { ConfigOption, SessionView, TokenTotals } from '@shared/thread'
import type { ModelTokens } from '../connection'
import type { LastRequest as SessionLastRequest } from '@shared/model-requests'
import type { OutputSpeed } from '@shared/output-speed'
import { addTokenTotals } from '../session-updates'
import {
  cacheHitOf,
  cacheSampleOf,
  type CacheSample,
  type TurnCacheTotals,
} from '@shared/prompt-cache'
import { normalizeModel } from '../usage/model'
import type { Live, Turn } from './live'
import { CACHE_TTL_MS } from './constants'

/** Whether what a request names are counts: anything else would stay in the session's tokens. */
const hasCounts = ({ input, output, cacheRead, cacheWrite }: SessionLastRequest): boolean =>
  [input, output, cacheRead, cacheWrite].every((n) => n === null || (Number.isFinite(n) && n >= 0))

/** When the session's prompt cache expires, from its main thread's latest request, if any. */
export function cacheExpiresAt(live: Live): number | null {
  const cache = live.thread.session.usage?.cache
  return cache ? cache.lastRequestAt + (cache.ttl ?? CACHE_TTL_MS) : null
}

/** 非 claude-code 会话仅在显式携带正数 `usage.cache.ttl` 时才返回缓存过期时间，避免无显式 TTL 的会话被默认 5 分钟兜底拖住空闲释放。 */
export function explicitCacheExpiresAt(live: Live): number | null {
  const cache = live.thread.session.usage?.cache
  return cache && cache.ttl !== null && cache.ttl > 0 ? cache.lastRequestAt + cache.ttl : null
}

export function storedContext(breakdown: ContextBreakdown | null): Pick<SessionView, 'context'> {
  if (!breakdown) return {}
  return { context: { key: contextKey(breakdown), breakdown, loading: false, error: null } }
}

export function storedMetrics(
  speed: OutputSpeed | null,
  lastRequest: SessionLastRequest | null,
  turnCache: TurnCacheTotals | null = null,
): Pick<SessionView, 'speed' | 'lastRequest' | 'turnCache'> {
  return {
    ...(speed ? { speed } : {}),
    ...(lastRequest ? { lastRequest } : {}),
    ...(turnCache ? { turnCache } : {}),
  }
}

/**
 * A turn's totals from its counts per model, which hold Claude Code's subagents where its
 * `usage` does not. Reasoning comes from `usage`, since only Codex reports it in both.
 */
export function sumModelTokens(models: ModelTokens[], usage: TokenTotals | null): TokenTotals {
  let sum: TokenTotals | null = null
  for (const { tokens } of models) sum = addTokenTotals(sum, { ...tokens, thought: null })
  return { ...sum!, thought: usage?.thought ?? null }
}

/**
 * Keeps the session's tokens up with the turn that runs. An agent counts a turn only as it ends, so
 * in a long one the session would show fewer tokens than its latest request alone. Each request is
 * added as it ends, and a new count of the same one replaces it.
 */
export function countRequest<P extends { changes: Partial<SessionView> }>(live: Live, patch: P): P {
  const { turn } = live
  const { lastRequest: request, usage: given } = patch.changes
  // Tokens that are cleared take what was counted into them along.
  if (given === null) delete live.untold
  if (given === null && turn) delete turn.counted
  // The host itself keeps up the tokens of a subagent.
  const counts = turn && !turn.ended && !live.replaying && live.record.origin !== 'subagent'
  if (!counts || given === null) return patch
  const { usage, lastRequest: last } = live.thread.session
  const tokens = usage?.tokens ?? null
  const { counted } = turn
  // One of a turn before is counted already, whether it comes late or once more.
  const known = request?.id !== undefined && request.id === last?.id ? last : request
  const old = known && known.at < turn.startedAt
  if (typeof request?.output === 'number' && !old && hasCounts(request)) {
    const { id, output, cacheRead, cacheWrite } = request
    const input = request.input ?? 0
    const total = input + output + (cacheRead ?? 0) + (cacheWrite ?? 0)
    const latest = { total, input, output, thought: null, cacheRead, cacheWrite }
    const base = id !== undefined && id === counted?.id ? counted.base : tokens
    turn.counted = { before: tokens, ...counted, id, base, all: addTokenTotals(base, latest) }
  } else if (!given || !turn.counted) return patch
  // While a turn runs, a connection gives the tokens it read, maybe from before this count.
  const next = { ...(given ?? usage ?? { used: 0, size: 0, cost: null }), tokens: turn.counted.all }
  return { ...patch, changes: { ...patch.changes, usage: next } }
}

/**
 * The session's tokens after a turn: the agent's own count, in place of the requests counted. That
 * of Claude Code also holds stopped turns before it, unless they were lost with their process. So
 * it goes on top of the first start with which it holds all that is shown. When it holds less, the
 * rest of this turn is still to be told.
 */
export function tokensAfterTurn(live: Live, turn: Turn, own: TokenTotals | null) {
  const shown = live.thread.session.usage?.tokens ?? null
  const starts = [...(live.untold ?? []), turn.counted ? turn.counted.before : shown]
  // An agent that was stopped or failed may report zeros, though its requests went out.
  const sums = own?.total ? starts.map((before) => addTokenTotals(before, own)) : []
  const late = harnessOf(live.record.agentId) === 'claude-code'
  const least = late && (turn.cancelRequested || starts.length > 1) ? (shown?.total ?? 0) : 0
  const less = sums.filter((sum) => sum.total < least)
  // One that was stopped may be told in part, which a later start must not be taken for.
  const all = turn.cancelRequested && less.length > 0 ? undefined : sums[less.length]
  live.untold = all || !late ? undefined : sums.length > 0 ? less : starts
  return all ?? shown ?? own
}

/** The session's model option, for an agent that names no model per turn. */
export function modelOf(config: readonly ConfigOption[]): string | null {
  const option = config.find((o) => o.category === 'model' && typeof o.value === 'string')
  return typeof option?.value === 'string' ? option.value : null
}

/** Returns confirmed token usage for `turnStartUsed`, omitting pending post-compaction zeroes. */
export function knownUsed(usage: SessionView['usage'] | undefined): number | null {
  return usage && !usage.pending ? usage.used : null
}

/** Resolves the session's model id for usage pricing, preferring a choice's explicit `modelId`. */
export function usageModelOf(config: readonly ConfigOption[]): string | null {
  const option = config.find((o) => o.category === 'model' && typeof o.value === 'string')
  if (!option || typeof option.value !== 'string') return null
  const choiceModelId = option.choices?.find((choice) => choice.value === option.value)?.modelId
  if (choiceModelId) return choiceModelId
  return decodeProviderModelChoice(option.value)?.modelId ?? option.value
}

/**
 * Resolves the normalized main-thread model name for a completed turn, preferring the model
 * reported in `models` when unambiguous, else the selected config option's `modelId` or value.
 */
function resolvedTurnModel(
  config: readonly ConfigOption[],
  models: readonly ModelTokens[],
): string | null {
  const option = config.find((o) => o.category === 'model' && typeof o.value === 'string')
  const configValue = typeof option?.value === 'string' ? option.value : null
  const choiceModelId =
    configValue !== null
      ? (option?.choices?.find((choice) => choice.value === configValue)?.modelId ?? null)
      : null
  const normalizedConfig = normalizeModel(choiceModelId ?? configValue)
  if (models.length === 1) {
    const reported = normalizeModel(models[0]!.model)
    if (reported !== '') return reported
  } else if (models.length > 1) {
    if (normalizedConfig !== '') {
      const matched = models.find((item) => normalizeModel(item.model) === normalizedConfig)
      if (matched) return normalizeModel(matched.model)
    }
    let best: { model: string; input: number } | null = null
    for (const item of models) {
      const name = normalizeModel(item.model)
      if (name === '') continue
      const input = item.tokens.input + (item.tokens.cacheRead ?? 0) + (item.tokens.cacheWrite ?? 0)
      if (!best || input > best.input) best = { model: name, input }
    }
    if (best) return best.model
  }
  return normalizedConfig !== '' ? normalizedConfig : null
}

/**
 * Extracts a reliable measured cache sample for a completed turn from main-thread turn tokens,
 * single-model usage, or a completed in-turn `lastRequest`; returns null when no reliable
 * cache-read reporting is available.
 */
export function turnCacheSample(
  turn: Turn,
  session: SessionView,
  tokens: TokenTotals | null,
  models: readonly ModelTokens[],
  now: number,
): CacheSample | null {
  const model = resolvedTurnModel(session.config, models)
  if (tokens && tokens.cacheRead !== null) {
    return cacheSampleOf({
      input: tokens.input,
      cacheRead: tokens.cacheRead,
      cacheWrite: tokens.cacheWrite,
      model,
      at: now,
    })
  }
  if (models.length === 1 && models[0]!.tokens.cacheRead !== null) {
    const single = models[0]!
    return cacheSampleOf({
      input: single.tokens.input,
      cacheRead: single.tokens.cacheRead,
      cacheWrite: single.tokens.cacheWrite,
      model: normalizeModel(single.model) || model,
      at: now,
    })
  }
  const last = session.lastRequest
  if (last && last.at >= turn.startedAt) {
    const hit = cacheHitOf(last)
    if (hit) {
      return cacheSampleOf({
        input: hit.uncachedInput,
        cacheRead: hit.cacheRead,
        cacheWrite: hit.cacheWrite,
        model,
        at: now,
      })
    }
  }
  return null
}

/** Computes prompt cache hit ratio (`cacheRead / totalInput`) when cache telemetry is reported. */
export function suggestCacheHitRatio(tokens: TokenTotals | null | undefined): number | null {
  if (!tokens || (tokens.cacheRead === null && tokens.cacheWrite === null)) return null
  const cacheRead = tokens.cacheRead ?? 0
  const cacheWrite = tokens.cacheWrite ?? 0
  const totalInput = tokens.input + cacheRead + cacheWrite
  if (totalInput <= 0) return null
  return Number((cacheRead / totalInput).toFixed(4))
}

/** Compares two context breakdowns excluding `observedAt` so identical stale reads are recognized. */
export function sameContextBreakdown(a: ContextBreakdown, b: ContextBreakdown): boolean {
  if (
    a.used !== b.used ||
    a.size !== b.size ||
    a.model !== b.model ||
    a.autoCompactWindow !== b.autoCompactWindow
  ) {
    return false
  }
  if (a.categories.length !== b.categories.length) return false
  return a.categories.every(
    (category, index) =>
      category.name === b.categories[index]?.name &&
      category.tokens === b.categories[index]?.tokens,
  )
}
