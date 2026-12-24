import { useMemo, useRef, type ReactNode } from 'react'
import { botChats, type BotView } from '@shared/bots'
import { resolveBotEmptyComposerTarget } from '@shared/sidebar-drafts'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { textPassage, type FilePassage } from '@renderer/features/files/file-quote'
import { askAboutPassage, usePassageComment } from '@renderer/features/files/passage-send'
import SelectionActions from '@renderer/features/files/selection-actions'
import { agentName } from '@renderer/stores/agents'
import { setBotPanelOverlay } from '@renderer/stores/bot-panel'
import { useBotsStore } from '@renderer/stores/bots'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'

/**
 * Words selected in a file of a Bot's file column, with the same Comment and Ask as in a session's
 * Files pane. Both go to the chat shown beside the column.
 */
export function BotSpaceAsks({
  bot,
  path,
  code,
  flow = false,
  children,
}: {
  bot: BotView
  /** The file as a quote names it. */
  path: string
  /** The whole text of a file shown as code, whose lines a quote names. */
  code?: string
  /** Markdown and code scroll with the column; a document fills its stage. */
  flow?: boolean
  children: ReactNode
}) {
  const box = useRef<HTMLDivElement>(null)
  const shownId = useBotsStore((s) => s.chatShown?.[bot.id] ?? null)
  const hostId = useBotsStore((s) => s.homes?.[bot.id] ?? null)
  const home = useOtherHost(hostId)
  const open = botChats(bot).filter((chat) => !chat.archived)
  const chat = open.find((item) => item.id === shownId) ?? open[0] ?? null
  const sessionId = chat?.sessionId ?? null
  const agentId = useSessionsStore((s) => (sessionId ? s.byId[sessionId]?.agentId : undefined))
  const comment = usePassageComment(sessionId, path)
  // The chat's composer is locked then.
  const locked = !chat || bot.paused || !!(home && isAway(home.connection))
  const shownAgent = agentId ?? bot.agentId
  const agent = useMemo(
    () =>
      locked
        ? null
        : {
            name: agentName(shownAgent, hostId),
            mark: <AgentMark agent={shownAgent} size={14} hostId={hostId} />,
          },
    [locked, shownAgent, hostId],
  )
  const ask = (passage: FilePassage) => {
    if (!chat) return
    // In a narrow window the column lies over the composer.
    setBotPanelOverlay(bot.id, false)
    const draft = resolveBotEmptyComposerTarget({
      botId: bot.id,
      chatId: chat.id,
      isMain: chat.kind === 'main',
      hostId,
    }).draft
    askAboutPassage(sessionId ?? draft, path, passage)
  }
  const passageOf = (range: Range): FilePassage | null => {
    const root = box.current
    if (!root || code === undefined) return null
    const before = document.createRange()
    before.setStart(root, 0)
    before.setEnd(range.startContainer, range.startOffset)
    const from = before.toString().length
    return textPassage(code, from, from + range.toString().length)
  }
  return (
    <SelectionActions
      path={path}
      agent={agent}
      canComment={comment.canComment && !locked}
      queued={comment.queued}
      onComment={comment.onComment}
      onAsk={ask}
      flow={flow}
      passageOf={code === undefined ? undefined : passageOf}
    >
      {code === undefined ? children : <div ref={box}>{children}</div>}
    </SelectionActions>
  )
}
