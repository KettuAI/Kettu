// Extracts effective Codex settings from `config/read` responses, honoring `projectTrusted` so
// untrusted project layers cannot override user-configured values.

import { isRecord } from './configured-mcp'
import type { ConfigReadResponse } from './protocol'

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
