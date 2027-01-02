import type { PlanProgress } from '@shared/agent-host'
import { firstLine } from '@shared/outline'
import type { PlanItem, ThreadEntry, ThreadState } from '@shared/thread'

/** The most text of a step and of a whole plan a plugin gets, which crosses even if all is escaped. */
const STEP_CHARS = 1_000
const PLAN_CHARS = 150_000

/** The latest plan's progress in the current turn; null without one, or for an empty plan. */
export function planProgress({ order, byId }: ThreadState): PlanProgress | null {
  for (let i = order.length - 1; i >= 0; i--) {
    const entry = byId[order[i]!]
    if (!entry) continue
    // A non-steered user prompt starts a new turn; never leak a prior turn's plan into it.
    if (entry.kind === 'user' && !entry.steered) return null
    if (entry.kind !== 'plan') continue
    const { items } = entry
    if (items.length === 0) return null
    const index = items.findIndex((item) => item.status === 'in_progress')
    let lastDoneIndex = -1
    for (let j = items.length - 1; j >= 0; j--) {
      if (items[j]!.status === 'completed') {
        lastDoneIndex = j
        break
      }
    }
    return {
      done: items.filter((item) => item.status === 'completed').length,
      total: items.length,
      current: index === -1 ? null : { index, text: firstLine(items[index]!.content) },
      ...(lastDoneIndex === -1
        ? {}
        : {
            lastCompleted: { index: lastDoneIndex, text: firstLine(items[lastDoneIndex]!.content) },
          }),
    }
  }
  return null
}

export interface PluginPlan {
  steps: { text: string; status: PlanItem['status'] }[]
}

/** Every step of the plan `planProgress` counts, from entries in order; null when that is null. */
export function pluginPlan(entries: readonly ThreadEntry[]): PluginPlan | null {
  const last = entries.findLast(
    (entry) => entry.kind === 'plan' || (entry.kind === 'user' && !entry.steered),
  )
  if (last?.kind !== 'plan' || last.items.length === 0) return null
  const most = Math.min(STEP_CHARS, Math.floor(PLAN_CHARS / last.items.length))
  const step = ({ content, status }: PlanItem) => ({ text: content.slice(0, most), status })
  return { steps: last.items.map(step) }
}
