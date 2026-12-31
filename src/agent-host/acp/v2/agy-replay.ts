// Keep the v2 schema guards out of the host and v1 replay paths.
import {
  ContentBlock as V2ContentBlock,
  SessionUpdate as V2SessionUpdate,
} from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { parseAgyInlineWarning } from '@shared/thread'
import type { SessionTarget } from '../../connection'
import { AgyReplayCompactionState, createAgyCompactionOutput } from '../agy-compact'
import { AgyRestartState, isAgyServerRestartNotice } from '../agy-server-restart'

export class AgyV2ReplayCompactionState extends AgyReplayCompactionState {
  /** Handles one replayed ACP v2 update for Antigravity, returning whether `/compact` consumed it. */
  onV2Update(
    sessionId: string,
    update: V2SessionUpdate,
    target: SessionTarget,
    flushBeforeBare: () => void,
  ): 'handled' | 'emit_after' | 'passthrough' {
    const emit = () => target.apply(createAgyCompactionOutput(target.context()))
    const onBare = () => {
      flushBeforeBare()
      emit()
    }
    this.beforeUpdate(
      sessionId,
      (msgId) => V2SessionUpdate.isUserMessageChunk(update) && update.messageId === msgId,
      emit,
    )
    if (V2SessionUpdate.isUserMessageChunk(update)) {
      return this.handleUserChunk(
        sessionId,
        target.context(),
        update.content,
        update.messageId,
        onBare,
      )
    }
    if (V2SessionUpdate.isUserMessage(update)) {
      return this.handleUserBlocks(sessionId, update.content ?? [], onBare)
    }
    if (
      V2SessionUpdate.isAgentMessageChunk(update) ||
      V2SessionUpdate.isAgentMessage(update) ||
      V2SessionUpdate.isAgentThoughtChunk(update) ||
      V2SessionUpdate.isAgentThought(update) ||
      V2SessionUpdate.isToolCallUpdate(update) ||
      V2SessionUpdate.isToolCallContentChunk(update)
    ) {
      this.noteContentUpdate(sessionId)
    }
    return 'passthrough'
  }
}

/** Whether an ACP v2 session update carries Antigravity's internal server-restart notice. */
export function matchesAgyV2ServerRestartUpdate(update: V2SessionUpdate): boolean {
  if (V2SessionUpdate.isNotice(update)) {
    return (
      isAgyServerRestartNotice(update.title) ||
      (typeof update.description === 'string' && isAgyServerRestartNotice(update.description))
    )
  }
  if (V2SessionUpdate.isSessionMessage(update) || V2SessionUpdate.isUserMessage(update)) {
    const text = (update.content ?? [])
      .map((block) => (V2ContentBlock.isText(block) ? block.text : ''))
      .join('')
    return isAgyServerRestartNotice(text)
  }
  if (V2SessionUpdate.isSessionMessageChunk(update) || V2SessionUpdate.isUserMessageChunk(update)) {
    return V2ContentBlock.isText(update.content) && isAgyServerRestartNotice(update.content.text)
  }
  if (V2SessionUpdate.isAgentMessageChunk(update)) {
    if (!V2ContentBlock.isText(update.content)) return false
    const inlineWarning = parseAgyInlineWarning(update.content.text)
    return inlineWarning !== null && isAgyServerRestartNotice(inlineWarning)
  }
  if (V2SessionUpdate.isAgentMessage(update)) {
    return (update.content ?? []).some((block) => {
      if (!V2ContentBlock.isText(block)) return false
      const inlineWarning = parseAgyInlineWarning(block.text)
      return inlineWarning !== null && isAgyServerRestartNotice(inlineWarning)
    })
  }
  return false
}

export class AgyV2RestartState extends AgyRestartState {
  /** ACP v2 counterpart of `shouldSuppressV1`. */
  shouldSuppressV2(sessionId: string, update: V2SessionUpdate): boolean {
    if (!this.cleanResumes.has(sessionId)) return false
    if (V2SessionUpdate.isSessionMessage(update)) {
      if (!matchesAgyV2ServerRestartUpdate(update)) return false
      this.rememberSuppressedMessage(sessionId, update.messageId)
      return true
    }
    if (V2SessionUpdate.isSessionMessageChunk(update)) {
      if (this.suppressedMessages.get(sessionId)?.has(update.messageId)) return true
      if (matchesAgyV2ServerRestartUpdate(update)) {
        this.rememberSuppressedMessage(sessionId, update.messageId)
        return true
      }
      return false
    }
    return matchesAgyV2ServerRestartUpdate(update)
  }
}
