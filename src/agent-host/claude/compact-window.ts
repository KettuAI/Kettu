// Resolves a Claude Code model's maximum context window separately from its auto-compact
// threshold. A model named `[1m]` has 1M; `CLAUDE_CODE_MAX_CONTEXT_TOKENS` (from settings or
// provider metadata) defines the maximum window of any other. `CLAUDE_CODE_AUTO_COMPACT_WINDOW`,
// `modelSettings[model]`, and top-level `autoCompactWindow` define the auto-compact threshold.

import { AUTO_COMPACT_MIN, canonicalClaudeModel } from '@shared/agents'
import type { Platform } from '@shared/platform'
import { getEnv, type Env } from '../find-command'

const ENV = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW'
const MAX_CONTEXT_ENV = 'CLAUDE_CODE_MAX_CONTEXT_TOKENS'
const ONE_M_SUFFIX = /\[1m\]$/i
const ONE_M_TOKENS = 1_000_000
const CLAUDE_MIN_WINDOW = 200_000
const FIRST_PARTY_CLAUDE_MODEL =
  /^(?:claude-|(?:\b(?:opus|sonnet|haiku|fable|best|opusplan)\b)(?:\[|$))/i

/** What the settings and the environment set; `auto` keeps the model's own window. */
export interface CompactWindows {
  env: number | null
  maxContext?: number | null
  all: number | null
  byModel: ReadonlyMap<string, number | 'auto'>
}

/** Resolved model max context window and optional auto-compact threshold below it. */
export interface ResolvedContextWindow {
  /** Model's maximum context window, or null when neither settings nor Claude Code say. */
  size: number | null
  /** Auto-compact threshold when configured below the window (or pending a known window). */
  autoCompactWindow: number | null
}

export const NO_COMPACT_WINDOWS: CompactWindows = {
  env: null,
  maxContext: null,
  all: null,
  byModel: new Map(),
}

function tokens(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function settingsEnvEntry(
  settingsEnv: Record<string, unknown>,
  name: string,
  platform: Platform,
): { found: boolean; value: unknown } {
  if (platform !== 'win32') {
    return Object.prototype.hasOwnProperty.call(settingsEnv, name) &&
      settingsEnv[name] !== undefined
      ? { found: true, value: settingsEnv[name] }
      : { found: false, value: undefined }
  }
  const upper = name.toUpperCase()
  for (const [key, value] of Object.entries(settingsEnv)) {
    if (key.toUpperCase() === upper && value !== undefined) return { found: true, value }
  }
  return { found: false, value: undefined }
}

function effectiveEnvTokens(
  settings: Record<string, unknown>,
  env: Env,
  name: string,
  platform: Platform,
): number | null {
  if (isRecord(settings.env)) {
    const entry = settingsEnvEntry(settings.env, name, platform)
    if (entry.found) return tokens(entry.value)
  }
  return tokens(getEnv(env, name, platform))
}

/** Whether a model id carries Claude Code's `[1m]` context window suffix. */
export function hasOneMillionContextSuffix(model: string): boolean {
  return ONE_M_SUFFIX.test(model.trim())
}

/**
 * Returns the `CLAUDE_CODE_AUTO_COMPACT_WINDOW` value needed for a custom provider model, or null
 * when `CLAUDE_CODE_MAX_CONTEXT_TOKENS` alone suffices (or the window is >= 1M) so native
 * `/autocompact` stays usable. Per Claude Code's model-config docs, `CLAUDE_CODE_MAX_CONTEXT_TOKENS`
 * does not cap recognized `claude-*` models or `[1m]`-suffixed models below 1M unless
 * `DISABLE_COMPACT` is set; gateways with a lower limit must cap them through
 * `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (minimum accepted value 100,000).
 */
export function claudeProviderAutoCompactWindow(
  model: string,
  contextWindow: number | null,
): number | null {
  if (contextWindow === null || contextWindow >= ONE_M_TOKENS) return null
  const trimmed = model.trim()
  if (!/claude-/i.test(trimmed) && !hasOneMillionContextSuffix(trimmed)) return null
  return Math.max(contextWindow, AUTO_COMPACT_MIN)
}

const DOTTED_CLAUDE_VERSION = /(claude-(?:[a-z]+-)*\d{1,2})\.(?=\d{1,2}(?!\d))/

/**
 * A model id for comparing context windows: gateways answer `claude-opus-5.5` for the
 * `claude-opus-5-5` they were asked for. The provider's prefix, the family and the version stay.
 */
export function contextModelKey(model: string): string {
  const canonical = canonicalClaudeModel(model)
  const name = canonical.lastIndexOf('/') + 1
  return canonical.slice(0, name) + canonical.slice(name).replace(DOTTED_CLAUDE_VERSION, '$1-')
}

/** The windows in Claude Code's resolved settings and the agent's environment. */
export function compactWindows(
  settings: Record<string, unknown>,
  env: Env,
  platform: Platform = process.platform === 'win32'
    ? 'win32'
    : process.platform === 'linux'
      ? 'linux'
      : 'darwin',
): CompactWindows {
  const byModel = new Map<string, number | 'auto'>()
  if (isRecord(settings.modelSettings)) {
    for (const [key, entry] of Object.entries(settings.modelSettings)) {
      if (!isRecord(entry)) continue
      const value = entry.autoCompactWindow === 'auto' ? 'auto' : tokens(entry.autoCompactWindow)
      const model = canonicalClaudeModel(key)
      // The exact key wins over another spelling of the same model.
      if (value !== null && (key === model || !byModel.has(model))) byModel.set(model, value)
    }
  }
  return {
    env: effectiveEnvTokens(settings, env, ENV, platform),
    maxContext: effectiveEnvTokens(settings, env, MAX_CONTEXT_ENV, platform),
    all: tokens(settings.autoCompactWindow),
    byModel,
  }
}

/**
 * The configured auto-compact threshold for `model`, following Claude Code's precedence:
 * `CLAUDE_CODE_AUTO_COMPACT_WINDOW` > `modelSettings[model].autoCompactWindow` (`'auto'` clears
 * the top-level setting) > top-level `autoCompactWindow`.
 */
export function autoCompactWindow(windows: CompactWindows, model: string): number | null {
  const entry = windows.byModel.get(canonicalClaudeModel(model))
  return windows.env ?? (entry === 'auto' ? null : (entry ?? windows.all))
}

/**
 * Resolves `model`'s maximum context window and separate auto-compact threshold, keeping them
 * distinct even when Claude Code clamps `modelUsage[model].contextWindow` to `autoCompactWindow`.
 */
export function resolveContextWindow(
  windows: CompactWindows,
  model: string,
  reported: number | null,
  rawWindow: number | null = null,
): ResolvedContextWindow {
  const compact = autoCompactWindow(windows, model)
  const maxCtx = windows.maxContext ?? null
  const knownReported =
    rawWindow !== null && reported !== null
      ? Math.max(rawWindow, reported)
      : (rawWindow ?? reported)

  let size: number | null
  if (hasOneMillionContextSuffix(model)) {
    // As Claude Code does: the variable only speaks for models without the suffix.
    size = ONE_M_TOKENS
  } else if (maxCtx !== null) {
    size = maxCtx
  } else if (knownReported !== null) {
    const clampedToCompact = compact !== null && knownReported === compact
    if (
      clampedToCompact &&
      FIRST_PARTY_CLAUDE_MODEL.test(model.trim()) &&
      compact < CLAUDE_MIN_WINDOW
    ) {
      size = CLAUDE_MIN_WINDOW
    } else {
      size = knownReported
    }
  } else {
    size = null
  }

  const threshold = compact !== null && (size === null || compact < size) ? compact : null
  return { size, autoCompactWindow: threshold }
}

/**
 * The maximum context window of `model`, given what Claude Code reported; null when neither the
 * settings nor Claude Code say.
 */
export function contextWindow(
  windows: CompactWindows,
  model: string,
  own: number | null,
): number | null {
  return resolveContextWindow(windows, model, own).size
}
