// What each harness does, in Kettu's sessions, with the MCP servers of its own configuration.
// Tried with the harness's own program and two servers of one name, or read from how Kettu starts it.

import type { HarnessId } from './agents'

export interface OwnMcp {
  /** Whose server it uses when Kettu hands it one of the same name. */
  sameName: 'kettu' | 'own'
  /** Kettu can leave its own ones out of a session, by name. */
  leavesOut: boolean
}

const OWN_MCP: Partial<Record<HarnessId, OwnMcp>> = {
  'claude-code': { sameName: 'kettu', leavesOut: true },
  // It merges the two into one entry.
  codex: { sameName: 'own', leavesOut: true },
  pi: { sameName: 'own', leavesOut: true },
  zcode: { sameName: 'kettu', leavesOut: true },
  opencode: { sameName: 'kettu', leavesOut: false },
  gemini: { sameName: 'kettu', leavesOut: false },
  qwen: { sameName: 'kettu', leavesOut: false },
  kimi: { sameName: 'kettu', leavesOut: false },
  codebuddy: { sameName: 'kettu', leavesOut: false },
  copilot: { sameName: 'own', leavesOut: false },
}

/** Null for a harness this was not tried with, which may run its own servers beside Kettu's. */
export function ownMcpOf(harness: HarnessId): OwnMcp | null {
  return OWN_MCP[harness] ?? null
}

// These read MCP servers of their own too, but could not be tried without an account.
const UNTRIED: readonly HarnessId[] = [
  'antigravity',
  'cline',
  'cursor',
  'deepseek',
  'deveco',
  'droid',
  'gitlab-duo',
  'kiro',
  'mistral-vibe',
  'qoder',
  'qoder-cn',
  'trae',
]

/**
 * What Settings says of a harness's own copy of a Marketplace server, which what the user turned
 * off there may not hold for: any copy, one under another name, or one that an extension runs.
 */
export function ownMcpLimit(harness: HarnessId): 'copy' | 'alias' | 'extension' | null {
  const own = ownMcpOf(harness)
  if (!own) return UNTRIED.includes(harness) ? 'copy' : null
  if (own.leavesOut) return harness === 'pi' ? 'extension' : null
  return own.sameName === 'kettu' ? 'alias' : 'copy'
}
