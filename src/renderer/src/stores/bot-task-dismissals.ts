import { create } from 'zustand'
import { localStartOfDay } from '@shared/bot-today-tasks'
import { classifyCollapsedFolderSession } from '@shared/sidebar-collapsed'
import { readJson, writeJson } from '@renderer/lib/storage'
import type { SessionNode } from './sessions'

const KEY = 'kettu.dismissed-bot-tasks'

export type BotInterruptions = Record<string, number>

interface BotDismissals {
  dayStart: number
  handoffs: string[]
  interruptions: BotInterruptions
}

type DismissalsByBot = Record<string, BotDismissals>

// Replay unsaved updates over storage so they coexist with changes from other windows.
const pendingChanges: ((byBot: DismissalsByBot, today: number) => void)[] = []

function readDismissals(): DismissalsByBot {
  const byBot = readJson<DismissalsByBot>(KEY, {})
  const today = localStartOfDay(Date.now())
  for (const apply of pendingChanges) apply(byBot, today)
  return byBot
}

export const useBotTaskDismissals = create<{ byBot: DismissalsByBot }>(() => ({
  byBot: readDismissals(),
}))

if (typeof window !== 'undefined') {
  window.addEventListener('storage', ({ key }) => {
    if (key === KEY || key === null) useBotTaskDismissals.setState({ byBot: readDismissals() })
  })
}

export function useDismissedHandoffs(botId: string, dayStart: number): string[] | undefined {
  return useBotTaskDismissals((s) => {
    const saved = s.byBot[botId]
    return saved?.dayStart === dayStart ? saved.handoffs : undefined
  })
}

export function unacknowledgedBotInterruptions(
  tree: readonly SessionNode[],
  dismissed?: BotInterruptions,
): BotInterruptions {
  const interruptions: BotInterruptions = {}
  const collect = (nodes: readonly SessionNode[]) => {
    for (const node of nodes) {
      const { id, archivedAt, interrupted } = node.summary
      if (archivedAt != null) continue
      if (
        interrupted &&
        dismissed?.[id] !== interrupted.at &&
        classifyCollapsedFolderSession(node) === 'interrupted'
      ) {
        interruptions[id] = interrupted.at
      }
      collect(node.children)
    }
  }
  collect(tree)
  return interruptions
}

// Acknowledgments are scoped to a session and interruption time so later interruptions still show.
export function setBotTasksDismissed(
  botId: string,
  dayStart: number,
  handoffIds: readonly string[],
  interrupted: BotInterruptions,
  dismissed: boolean,
): void {
  const interruptEntries = Object.entries(interrupted)
  if (handoffIds.length === 0 && interruptEntries.length === 0) return
  pendingChanges.push((byBot, today) => {
    const previous = byBot[botId]
    const handoffs = new Set(previous?.dayStart === today ? previous.handoffs : [])
    if (dayStart === today) {
      for (const id of handoffIds) {
        if (dismissed) handoffs.add(id)
        else handoffs.delete(id)
      }
    }
    const interruptions = { ...previous?.interruptions }
    for (const [id, at] of interruptEntries) {
      if (dismissed) interruptions[id] = Math.max(interruptions[id] ?? at, at)
      else if (interruptions[id] === at) delete interruptions[id]
    }
    byBot[botId] = { dayStart: today, handoffs: [...handoffs], interruptions }
  })
  const byBot = readDismissals()
  if (writeJson(KEY, byBot)) pendingChanges.length = 0
  useBotTaskDismissals.setState({ byBot })
}
