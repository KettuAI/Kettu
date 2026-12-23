// Which agents a Bot that may only read can be held to that with: Kettu answers their requests, or
// they have a mode of their own that Kettu can see is set. Any other may change things by itself.

import { harnessOf } from './agents'
import { botModeAllowedByCeiling } from './permission-modes'
import type { AgentId, ConfigOption, HarnessId } from './thread'

/** `kettu`: Kettu answers each request; `mode`: the agent's own mode; `none`: neither. */
export type ReadHold = 'kettu' | 'mode' | 'none'

const HOLDS: Partial<Record<HarnessId, Exclude<ReadHold, 'none'>>> = {
  'claude-code': 'kettu',
  codex: 'kettu',
  pi: 'kettu',
  antigravity: 'mode',
  grok: 'mode',
  deepseek: 'mode',
  cline: 'mode',
  'fake-agent': 'mode',
}

/** The agents an owner may pick instead, by their product names. */
export const READ_HELD_AGENT_NAMES =
  'Claude Code, Codex, Pi, Antigravity, Grok, DeepSeek Harness, Cline'

/** Cline's switch for running tools without asking. */
const AUTO_APPROVE = 'auto_approve'

export function readHoldOf(agentId: AgentId): ReadHold {
  return HOLDS[harnessOf(agentId)] ?? 'none'
}

/**
 * Whether work on a paired computer can be held to reading. A Kettu there from before it set
 * Cline's mode runs it in the one used last, and its answer does not tell.
 */
export function holdsReadThere(agentId: AgentId): boolean {
  return readHoldOf(agentId) !== 'none' && harnessOf(agentId) !== 'cline'
}

/** Whether a session with `config` is held to reading now, going by what its agent reports. */
export function isHeldToRead(agentId: AgentId, config: readonly ConfigOption[]): boolean {
  const hold = readHoldOf(agentId)
  if (hold === 'none') return false
  if (config.some((option) => option.id === AUTO_APPROVE && option.value === true)) return false
  const mode = config.find((option) => option.category === 'mode' && option.type === 'select')
  if (typeof mode?.value !== 'string') return hold === 'kettu'
  return botModeAllowedByCeiling(agentId, mode.value, 'read')
}

/** Start values for work that only reads: nothing runs without asking, whatever was used last. */
export function readStartValues(
  agentId: AgentId,
  values: Record<string, string | boolean>,
): Record<string, string | boolean> {
  return harnessOf(agentId) === 'cline' ? { ...values, [AUTO_APPROVE]: false } : values
}
