// The client label Claude Code puts on every request and transcript line of a process it runs.
// The Agent SDK labels a process `sdk-ts` when the environment names none, and Claude Code meters
// a plan's usage windows by that label: `sdk-*` traffic uses the 5-hour window faster per token
// than Claude Code's own clients (anthropics/claude-code#97074). Kettu names itself instead.

import type { Platform } from '@shared/platform'
import { deleteEnv, getEnv, type Env } from '../find-command'

export const ENTRYPOINT_VARIABLE = 'CLAUDE_CODE_ENTRYPOINT'
export const KETTU_ENTRYPOINT = 'kettu'

// Claude Code turns its own Artifact tools on for any label outside the SDK's; Kettu keeps them
// off as they are under `sdk-ts`, since they add their schemas to every request.
const ARTIFACT_VARIABLE = 'CLAUDE_CODE_ARTIFACT'
const ARTIFACT_OFF_VARIABLE = 'CLAUDE_CODE_DISABLE_ARTIFACT'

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

/** The label Kettu's Claude Code processes run with: a label of the user's own, else `kettu`. */
export function claudeEntrypoint(env: Env, platform: Platform): string {
  const set = getEnv(env, ENTRYPOINT_VARIABLE, platform)?.trim()
  return set && !claudeCodeLabel(set) ? set : KETTU_ENTRYPOINT
}

/** Sets the label `claudeEntrypoint` picks in `env`, and Artifact tools off unless `env` says. */
export function applyEntrypoint(env: Env, platform: Platform): void {
  const label = claudeEntrypoint(env, platform)
  deleteEnv(env, ENTRYPOINT_VARIABLE, platform)
  env[ENTRYPOINT_VARIABLE] = label
  if (
    getEnv(env, ARTIFACT_VARIABLE, platform) === undefined &&
    getEnv(env, ARTIFACT_OFF_VARIABLE, platform) === undefined
  ) {
    env[ARTIFACT_VARIABLE] = '0'
  }
}
