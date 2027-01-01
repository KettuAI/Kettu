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

const readDismissals = () => readJson<Record<string, BotDismissals>>(KEY, {})
export const useBotTaskDismissals = create<{ byBot: Record<string, BotDismissals> }>(() => ({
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

// 中断按会话和发生时间确认。同一会话再次中断时，仍会显示新提醒。
export function setBotTasksDismissed(
  botId: string,
  dayStart: number,
  handoffIds: readonly string[],
  interrupted: BotInterruptions,
  dismissed: boolean,
): void {
  const interruptEntries = Object.entries(interrupted)
  if (handoffIds.length === 0 && interruptEntries.length === 0) return
  const byBot = readDismissals()
  const previous = byBot[botId]
  const today = localStartOfDay(Date.now())
  const handoffs = new Set(previous?.dayStart === today ? previous.handoffs : [])
  if (dayStart === today) {
    for (const id of handoffIds) {
      if (dismissed) handoffs.add(id)
      else handoffs.delete(id)
    }
  }
  const interruptions = { ...previous?.interruptions }
  for (const [id, at] of interruptEntries) {
    if (dismissed) interruptions[id] = at
    else if (interruptions[id] === at) delete interruptions[id]
  }
  byBot[botId] = { dayStart: today, handoffs: [...handoffs], interruptions }
  writeJson(KEY, byBot)
  useBotTaskDismissals.setState({ byBot })
}
