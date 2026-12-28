// Starts a new Bot chat directly from New session:
// bots.newChat -> transfer draft via draft-transfer.ts -> bots.sendChat -> openBotChat.

import { botChats } from '@shared/bots'
import { resolveBotHomeHost } from '@shared/new-session-targets'
import { resolveBotChatSessionId } from '@shared/prompt-stash'
import { resolveBotEmptyComposerTarget } from '@shared/sidebar-drafts'
import { toast } from '@renderer/components/ui/toast'
import { buildBotFirstPromptContent } from '@renderer/features/bots/bot-first-prompt'
import { openBotChat, selectBotChatSession } from '@renderer/features/bots/open-bot-chat'
import { rawBotId } from '@renderer/lib/host'
import { sendErrorMessage } from '@renderer/lib/send-once'
import { useAttachmentsStore, type DraftAttachment } from '@renderer/stores/attachments'
import { useBotsStore } from '@renderer/stores/bots'
import { migratePromptStashScope } from '@renderer/stores/prompt-stash'
import { clearNewSessionBot, openBot, useViewStore } from '@renderer/stores/view'
import { draftArtifactAttachments, type AttachedArtifact } from '../composer/artifact-attachments'
import { draftBrowserAnnotations } from '../composer/browser-annotations'
import { draftDelegateTarget } from '../composer/delegation'
import { draftSend, keepDraftSend } from '../composer/draft-send'
import { draftQuotes } from '../composer/draft-quotes'
import { draftHostMentions } from '../composer/host-mentions'
import { draftModelMentions } from '../composer/model-mentions'
import { draftMentions } from '../composer/plugin-mentions'
import { draftSessionMentions, dropUngrantedDraftMentions } from '../composer/session-mentions'
import { readDraft } from '../composer/drafts'
import {
  clearNewSessionDraft,
  transferNewSessionDraft,
  type DisplacedTargetDraft,
} from './draft-transfer'

export interface StartNewSessionBotChatParams {
  botId: string
  draftKey: string
  paneId: string | null
  liveText?: string
  attachments?: readonly DraftAttachment[]
  artifacts?: readonly AttachedArtifact[]
  displaced?: DisplacedTargetDraft | null
  /** Told the text left when references the Bot is not granted were removed from the draft. */
  onMentionsRemoved?: (text: string) => void
  /** Optional callback invoked right after the draft moves out of New session. */
  onDraftMoved?: () => void
}

export interface StartNewSessionBotChatResult {
  chatId: string
  sessionId: string | null
}

/**
 * Starts a Bot chat from New session by creating/reusing an empty chat (`bots.newChat`), moving
 * the composer draft onto that chat's draft key via `draft-transfer.ts`, sending the first turn
 * (`bots.sendChat`, routed through the Bot's home host), and opening the Bot chat (`openBotChat`).
 *
 * - If `bots.newChat` fails, throws without mutating or clearing the New session draft.
 * - If `bots.sendChat` fails after moving the draft and opening the Bot chat, keeps the moved
 *   draft intact on the Bot chat's empty composer key so text and attachments are never lost.
 */
export async function startNewSessionBotChat(
  params: StartNewSessionBotChatParams,
): Promise<StartNewSessionBotChatResult | null> {
  const { botId, draftKey, paneId, displaced = null, onMentionsRemoved, onDraftMoved } = params
  let liveText = params.liveText !== undefined ? params.liveText : readDraft(draftKey)
  const attachments = [
    ...(params.attachments ?? useAttachmentsStore.getState().byDraft[draftKey] ?? []),
  ]
  const artifacts = params.artifacts ?? draftArtifactAttachments(draftKey)
  // The Bot's grants may have changed since the draft moved to it.
  const checkedPayload = () => {
    const left = dropUngrantedDraftMentions(draftKey, liveText, botId)
    if (left !== null) {
      liveText = left
      onMentionsRemoved?.(left)
    }
    return buildBotFirstPromptContent({
      prompt: liveText,
      held: attachments,
      mentions: draftMentions(draftKey),
      quotes: draftQuotes(draftKey),
      sessionMentions: draftSessionMentions(draftKey),
      modelMentions: draftModelMentions(draftKey),
      hostMentions: draftHostMentions(draftKey),
      artifacts,
      browserAnnotations: draftBrowserAnnotations(draftKey),
    })
  }
  let payload = checkedPayload()
  if (payload.content.length === 0) return null

  const botsState = useBotsStore.getState()
  const hostId = resolveBotHomeHost(botId, botsState.homes)

  // Step 1: create (or reuse empty) Bot chat on the Bot's home host.
  const chatId = await botsState.newChat(botId)
  payload = checkedPayload()
  if (payload.content.length === 0) return null

  const afterNewChat = useBotsStore.getState().byId[botId]
  const createdChat = afterNewChat
    ? botChats(afterNewChat).find((item) => item.id === chatId)
    : undefined
  const isMain = createdChat?.kind === 'main'
  const botChatDraftKey = resolveBotEmptyComposerTarget({
    botId,
    chatId,
    isMain,
    hostId,
  }).draft

  // Step 2: move the draft via draft-transfer.ts onto the Bot chat's draft key.
  const moved = transferNewSessionDraft({
    fromDraftKey: draftKey,
    fromHostId: hostId,
    toDraftKey: botChatDraftKey,
    toHostId: hostId,
    toBotId: botId,
    liveText,
    displaced,
  })
  onDraftMoved?.()

  // Step 3: send the first message (synchronously marks pendingChat[chatId] before awaiting RPC)
  // and transition immediately to the Bot workbench so the user sees the pending turn without lag.
  const made = draftSend(
    botChatDraftKey,
    rawBotId(botId),
    {
      prompt: liveText,
      held: attachments,
      artifacts,
      browserAnnotations: draftBrowserAnnotations(botChatDraftKey),
      delegateTarget: draftDelegateTarget(botChatDraftKey),
    },
    [chatId, null],
  )
  const sendPromise = useBotsStore.getState().sendChat(botId, chatId, payload.text, {
    content: payload.content,
    requestId: made.pending.requestId,
  })
  clearNewSessionBot(paneId)
  openBot(botId)

  try {
    const res = await sendPromise
    clearNewSessionDraft(moved.transferred ? botChatDraftKey : draftKey)
    const createdSessionId = resolveBotChatSessionId(
      { mainSessionId: res.bot.mainSessionId, chats: botChats(res.bot) },
      createdChat ?? { id: chatId, kind: 'user' },
      res.sessionId,
    )
    if (createdSessionId) {
      migratePromptStashScope(draftKey, createdSessionId)
      migratePromptStashScope(botChatDraftKey, createdSessionId)
    }
    const currentMain = useViewStore.getState().main
    if (currentMain.kind === 'bot' && currentMain.botId === botId) {
      openBotChat(botId, createdSessionId, null, { replace: true })
    } else {
      selectBotChatSession(botId, createdSessionId)
    }
    return { chatId, sessionId: createdSessionId }
  } catch (error) {
    if (moved.transferred) keepDraftSend(botChatDraftKey, hostId, made, error)
    toast(sendErrorMessage(error), undefined, { tone: 'warning' })
    throw error
  }
}
