// Extracts effective Codex settings from `config/read` responses, honoring `projectTrusted` so
// untrusted project layers cannot override user-configured values.

import type { SessionUsage } from '@shared/thread'
import type { SessionOptions } from '../connection'
import { isRecord } from './configured-mcp'
import { readCodexReasoningConfig } from './originator'
import type { ConfigReadResponse } from './protocol'
import type { BuiltSessionConfig } from './resume-mcp'

function activeProfileLayer(value: Record<string, unknown>): Record<string, unknown> {
  const profileName =
    typeof value.profile === 'string' && value.profile.trim() !== '' ? value.profile.trim() : null
  const profiles = isRecord(value.profiles) ? value.profiles : null
  const activeProfile =
    profileName && profiles && isRecord(profiles[profileName]) ? profiles[profileName] : null
  return activeProfile ? { ...value, ...activeProfile } : value
}

function readStringKey(value: unknown, snake: string, camel: string): string | null {
  if (!isRecord(value)) return null
  const effective = activeProfileLayer(value)
  const raw = typeof effective[snake] === 'string' ? effective[snake] : effective[camel]
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed === '' ? null : trimmed
}

function extractLayeredString(
  response: ConfigReadResponse,
  projectTrusted: boolean,
  snake: string,
  camel: string,
): string | null {
  if (Array.isArray(response.layers) && response.layers.length > 0) {
    let resolved: string | null = null
    let ignoredProject = false
    for (const layer of [...response.layers].reverse()) {
      const value = readStringKey(layer.config, snake, camel)
      if (value === null) continue
      const active = projectTrusted || layer.name?.type !== 'project'
      if (!active) {
        ignoredProject = true
        continue
      }
      resolved = value
    }
    if (resolved !== null || ignoredProject) return resolved
  }
  return readStringKey(response.config, snake, camel)
}

/**
 * Extracts the effective `service_tier` from `config/read`, honoring `projectTrusted` so
 * untrusted project layers cannot override the user's configured tier.
 */
export function extractConfiguredServiceTier(
  response: ConfigReadResponse,
  projectTrusted: boolean,
): string | null {
  return extractLayeredString(response, projectTrusted, 'service_tier', 'serviceTier')
}

/**
 * Extracts the effective `model_reasoning_summary` from `config/read`, honoring `projectTrusted`
 * so untrusted project layers cannot override the user's `config.toml` setting.
 */
export function extractConfiguredReasoningSummary(
  response: ConfigReadResponse,
  projectTrusted: boolean,
): string | null {
  return extractLayeredString(
    response,
    projectTrusted,
    'model_reasoning_summary',
    'modelReasoningSummary',
  )
}

/**
 * Extracts the effective `model_reasoning_effort` from `config/read`, honoring `projectTrusted`
 * so untrusted project layers cannot override the user's `config.toml` setting.
 */
export function extractConfiguredReasoningEffort(
  response: ConfigReadResponse,
  projectTrusted: boolean,
): string | null {
  return extractLayeredString(
    response,
    projectTrusted,
    'model_reasoning_effort',
    'modelReasoningEffort',
  )
}

function readPositiveNumberKey(value: unknown, snake: string, camel: string): number | null {
  if (!isRecord(value)) return null
  const effective = activeProfileLayer(value)
  const raw =
    typeof effective[snake] === 'number' || typeof effective[snake] === 'bigint'
      ? Number(effective[snake])
      : typeof effective[camel] === 'number' || typeof effective[camel] === 'bigint'
        ? Number(effective[camel])
        : null
  return raw !== null && Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null
}

function extractLayeredPositiveNumber(
  response: ConfigReadResponse,
  projectTrusted: boolean,
  snake: string,
  camel: string,
): number | null {
  if (Array.isArray(response.layers) && response.layers.length > 0) {
    let resolved: number | null = null
    let ignoredProject = false
    for (const layer of [...response.layers].reverse()) {
      const value = readPositiveNumberKey(layer.config, snake, camel)
      if (value === null) continue
      const active = projectTrusted || layer.name?.type !== 'project'
      if (!active) {
        ignoredProject = true
        continue
      }
      resolved = value
    }
    if (resolved !== null || ignoredProject) return resolved
  }
  return readPositiveNumberKey(response.config, snake, camel)
}

// A configured window can exceed the model's actual limit; don't use it at face value
// until Codex reports what it resolved.
const MAX_UNVERIFIED_HISTORY_WINDOW = 128_000

/** A conservative estimate from the receiving thread's configuration. */
export function configuredHistoryWindow(
  built: BuiltSessionConfig,
  options: SessionOptions,
): number | null {
  const configured = options.providerLaunch?.codexThreadConfig
    ? (built.window?.expected?.usable ?? null)
    : built.configResponse
      ? extractLayeredPositiveNumber(
          built.configResponse,
          options.projectTrusted === true,
          'model_context_window',
          'modelContextWindow',
        )
      : null
  return configured === null ? null : Math.min(configured, MAX_UNVERIFIED_HISTORY_WINDOW)
}

/**
 * Extracts the effective `model_auto_compact_token_limit` from `config/read`, honoring
 * `projectTrusted` so untrusted project layers cannot override the user's `config.toml` setting.
 */
export function extractConfiguredAutoCompactTokenLimit(
  response: ConfigReadResponse,
  projectTrusted: boolean,
): number | null {
  return extractLayeredPositiveNumber(
    response,
    projectTrusted,
    'model_auto_compact_token_limit',
    'modelAutoCompactTokenLimit',
  )
}

/** Effective Codex auto-compact window for `size`, or undefined when unset or not narrower. */
export function codexAutoCompactWindow(limit: number | null, size: number): number | undefined {
  return limit !== null && limit > 0 && limit < size ? limit : undefined
}

/** Returns the updated `SessionUsage` when rollout calibration changes used/size/cap, else null. */
export function codexCalibratedUsageUpdate(
  currentUsage: SessionUsage | null,
  calibrated: number,
  size: number,
  autoCompactLimit: number | null,
): SessionUsage | null {
  const autoCompactWindow = codexAutoCompactWindow(autoCompactLimit, size)
  if (
    currentUsage &&
    currentUsage.used === calibrated &&
    currentUsage.size === size &&
    currentUsage.autoCompactWindow === autoCompactWindow
  ) {
    return null
  }
  return {
    used: calibrated,
    size,
    ...(autoCompactWindow !== undefined ? { autoCompactWindow } : {}),
    cost: currentUsage?.cost ?? null,
    tokens: currentUsage?.tokens ?? null,
    ...(currentUsage?.cache ? { cache: currentUsage.cache } : {}),
  }
}

/** Resolves Codex session defaults from `config/read` or the `config.toml` disk fallback. */
export async function readCodexSessionDefaults(
  configResponse: ConfigReadResponse | null,
  projectTrusted: boolean,
  diskFallback: {
    env: NodeJS.ProcessEnv
    platform: NodeJS.Platform
    specEnv?: Record<string, string>
  } | null,
): Promise<{ summary: string | null; effort: string | null; autoCompactLimit: number | null }> {
  if (configResponse !== null) {
    return {
      summary: extractConfiguredReasoningSummary(configResponse, projectTrusted),
      effort: extractConfiguredReasoningEffort(configResponse, projectTrusted),
      autoCompactLimit: extractConfiguredAutoCompactTokenLimit(configResponse, projectTrusted),
    }
  }
  if (!diskFallback) return { summary: null, effort: null, autoCompactLimit: null }
  return readCodexReasoningConfig(diskFallback.env, {
    platform: diskFallback.platform,
    specEnv: diskFallback.specEnv,
  })
}

/**
 * Extracts effective permission keys (`sandbox_mode`, `approval_policy`, `approvals_reviewer`)
 * from `config/read`, honoring `projectTrusted` so untrusted project layers can never escalate
 * the resolved mode.
 */
export function extractConfiguredPermissionConfig(
  response: ConfigReadResponse,
  projectTrusted: boolean,
): Record<string, unknown> {
  const readKey = (
    value: unknown,
    snake: string,
    camel: string,
  ): { present: boolean; value: unknown } => {
    if (!isRecord(value)) return { present: false, value: undefined }
    const raw =
      value[snake] !== undefined && value[snake] !== null
        ? value[snake]
        : value[camel] !== undefined && value[camel] !== null
          ? value[camel]
          : undefined
    return raw === undefined ? { present: false, value: undefined } : { present: true, value: raw }
  }
  const fields: ReadonlyArray<readonly [string, string]> = [
    ['sandbox_mode', 'sandboxMode'],
    ['approval_policy', 'approvalPolicy'],
    ['approvals_reviewer', 'approvalsReviewer'],
  ]
  const resolved: Record<string, unknown> = {}
  if (Array.isArray(response.layers) && response.layers.length > 0) {
    for (const [snake, camel] of fields) {
      let current: unknown = undefined
      let hasCurrent = false
      let ignoredProject = false
      for (const layer of [...response.layers].reverse()) {
        const entry = readKey(layer.config, snake, camel)
        if (!entry.present) continue
        const active = projectTrusted || layer.name?.type !== 'project'
        if (!active) {
          ignoredProject = true
          continue
        }
        current = entry.value
        hasCurrent = true
      }
      if (hasCurrent) {
        resolved[snake] = current
      } else if (!ignoredProject) {
        const fallback = readKey(response.config, snake, camel)
        if (fallback.present) resolved[snake] = fallback.value
      }
    }
    return resolved
  }
  for (const [snake, camel] of fields) {
    const entry = readKey(response.config, snake, camel)
    if (entry.present) resolved[snake] = entry.value
  }
  return resolved
}
