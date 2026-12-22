// The client label Claude Code puts on every request and transcript line of a process it runs.
// The Agent SDK labels a process `sdk-ts` when the environment names none, and Claude Code meters
// a plan's usage windows by that label: `sdk-*` traffic uses the 5-hour window faster per token
// than Claude Code's own clients (anthropics/claude-code#97074). Against official Anthropic
// endpoints Kettu names itself instead; against custom third-party endpoints or cloud backends it
// leaves the Agent SDK's native label intact so gateways checking Claude Code's User-Agent do not
// block requests.

import type { Platform } from '@shared/platform'
import { deleteEnv, getEnv, type Env } from '../find-command'
import { effectiveClaudeEnv } from './reports'

export const ENTRYPOINT_VARIABLE = 'CLAUDE_CODE_ENTRYPOINT'
export const KETTU_ENTRYPOINT = 'kettu'

// Claude Code turns its own Artifact tools on for any label outside the SDK's; Kettu keeps them
// off as they are under `sdk-ts`, since they add their schemas to every request.
const ARTIFACT_VARIABLE = 'CLAUDE_CODE_ARTIFACT'
const ARTIFACT_OFF_VARIABLE = 'CLAUDE_CODE_DISABLE_ARTIFACT'

const CLOUD_BACKEND_FLAGS = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
] as const

const CLOUD_BACKEND_BASE_URLS = [
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_FOUNDRY_BASE_URL',
] as const

/**
 * Whether `rawUrl` targets the official Anthropic HTTPS API (`https://api.anthropic.com`).
 * Plain HTTP, non-443 ports, credentials, and any other host count as custom endpoints.
 */
export function isOfficialAnthropicEndpoint(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed) return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  if (parsed.username !== '' || parsed.password !== '') return false
  if (parsed.port !== '' && parsed.port !== '443') return false
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
  return host === 'api.anthropic.com'
}

function isTruthyFlag(value: string | null): boolean {
  return value !== null && (value === '1' || value.toLowerCase() === 'true')
}

/**
 * Whether Claude Code's effective configuration routes requests to a custom third-party endpoint
 * (non-official `ANTHROPIC_BASE_URL`) or a non-Anthropic cloud backend (Bedrock, Vertex, Foundry,
 * Mantle).
 */
export function usesCustomClaudeEndpoint(
  env: Readonly<Env>,
  settings: Record<string, unknown>,
  platform: Platform,
): boolean {
  const baseUrl = effectiveClaudeEnv(env, settings, 'ANTHROPIC_BASE_URL', platform)
  if (baseUrl !== null && !isOfficialAnthropicEndpoint(baseUrl)) return true
  for (const flag of CLOUD_BACKEND_FLAGS) {
    if (isTruthyFlag(effectiveClaudeEnv(env, settings, flag, platform))) return true
  }
  for (const variable of CLOUD_BACKEND_BASE_URLS) {
    if (effectiveClaudeEnv(env, settings, variable, platform) !== null) return true
  }
  return false
}

/**
 * Whether a label is one Claude Code gives its own clients, such as `cli`, `sdk-ts` or
 * `claude-desktop`. A parent Claude Code session passes its own down to the processes it starts,
 * so one of these in the environment is not the user's choice.
 */
function claudeCodeLabel(label: string): boolean {
  return (
    label === 'cli' ||
    label === 'mcp' ||
    label === 'local-agent' ||
    label.startsWith('sdk') ||
    label.startsWith('claude-')
  )
}

/** The label Kettu's official-endpoint Claude Code processes run with: a label of the user's own, else `kettu`. */
export function claudeEntrypoint(env: Env, platform: Platform): string {
  const set = getEnv(env, ENTRYPOINT_VARIABLE, platform)?.trim()
  return set && !claudeCodeLabel(set) ? set : KETTU_ENTRYPOINT
}

export interface ApplyEntrypointOptions {
  /**
   * When true, the process targets a custom third-party endpoint or cloud backend, so Kettu
   * leaves `CLAUDE_CODE_ENTRYPOINT` unset (letting the Agent SDK use its native `sdk-ts` label)
   * unless the user explicitly supplied a custom label of their own.
   */
  customEndpoint?: boolean
}

/**
 * Sets `CLAUDE_CODE_ENTRYPOINT` (and `CLAUDE_CODE_ARTIFACT`) in `env` for a Claude Code process:
 * - Official Anthropic endpoints get Kettu's label (`kettu`), or a user-supplied custom label,
 *   with Claude Code's built-in Artifact tools off unless `env` says otherwise.
 * - Custom endpoints and cloud backends clear any inherited `kettu` or Claude Code client label so
 *   the Agent SDK uses its native `sdk-ts` label, while still keeping an explicit user label.
 */
export function applyEntrypoint(
  env: Env,
  platform: Platform,
  options: ApplyEntrypointOptions = {},
): void {
  const set = getEnv(env, ENTRYPOINT_VARIABLE, platform)?.trim()
  deleteEnv(env, ENTRYPOINT_VARIABLE, platform)
  if (options.customEndpoint) {
    if (!set || set === KETTU_ENTRYPOINT || claudeCodeLabel(set)) return
    env[ENTRYPOINT_VARIABLE] = set
  } else {
    env[ENTRYPOINT_VARIABLE] = set && !claudeCodeLabel(set) ? set : KETTU_ENTRYPOINT
  }
  if (
    getEnv(env, ARTIFACT_VARIABLE, platform) === undefined &&
    getEnv(env, ARTIFACT_OFF_VARIABLE, platform) === undefined
  ) {
    env[ARTIFACT_VARIABLE] = '0'
  }
}
