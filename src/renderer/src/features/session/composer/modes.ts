// What a permission mode looks like in the composer, from the ids Claude Code, Codex and agy give
// their modes; any other agent's mode reads as one that asks.

import {
  Alert02Icon,
  PencilEdit01Icon,
  SecurityCheckIcon,
  Shield01Icon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { harnessOf, isFullAccessMode, type AgentId } from '@shared/agents'

export type ModeLook = 'asks' | 'edits' | 'plan' | 'auto' | 'full'

/** Each mode's icon. */
export const MODE_GLYPH: Record<ModeLook, IconSvgElement> = {
  asks: Shield01Icon,
  edits: PencilEdit01Icon,
  plan: ViewIcon,
  auto: SecurityCheckIcon,
  full: Alert02Icon,
}

const LOOKS: Record<string, ModeLook> = {
  ask: 'asks',
  default: 'asks',
  'read-only': 'asks',
  'workspace-write': 'edits',
  acceptEdits: 'edits',
  'accept-edits': 'edits',
  plan: 'plan',
  auto: 'auto',
  agent: 'auto',
  'danger-full-access-ask': 'full',
  'full-access': 'full',
}

export function modeLook(value: string | undefined, agent?: AgentId): ModeLook {
  if (isFullAccessMode(value, agent)) return 'full'
  if (value === 'yolo' && agent !== undefined && harnessOf(agent) === 'kimi') return 'auto'
  return (value !== undefined && Object.hasOwn(LOOKS, value) && LOOKS[value]) || 'asks'
}

/** The mode a number key chooses, 1 for the first to 9 for the ninth. */
export function numberedMode<T>(choices: readonly T[], key: string): T | undefined {
  return /^[1-9]$/.test(key) ? choices[Number(key) - 1] : undefined
}

/** The mode after `value` in the agent's order, round from the last to the first. */
export function nextChoice(
  choices: readonly { value: string }[],
  value: string | undefined,
): string | undefined {
  if (choices.length === 0) return undefined
  const at = choices.findIndex((c) => c.value === value)
  return choices[(at + 1) % choices.length]!.value
}

/** The mode Shift+Tab moves to: the next in the agent's order, past any that gives full access. */
export function nextMode(
  choices: readonly { value: string }[],
  value: string | undefined,
  agent?: AgentId,
): string | undefined {
  return nextChoice(
    choices.filter((c) => modeLook(c.value, agent) !== 'full' || c.value === value),
    value,
  )
}
