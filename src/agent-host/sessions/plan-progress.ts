import type { PlanProgress } from '@shared/agent-host'
import { firstLine } from '@shared/outline'
import type { ThreadState } from '@shared/thread'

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
