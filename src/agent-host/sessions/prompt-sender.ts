// Who wrote a prompt: only the owner's own words count as something they do in Kettu.

import type { CommentBatchMessage } from '@shared/artifact-comments'
import type { FromChannel, FromSession, QueuedPrompt, UserContent } from '@shared/thread'
import { HostError } from '../errors'
import { t } from '../i18n'

type Sender = Pick<QueuedPrompt, 'from' | 'channel' | 'kettu'>

/** What goes with a prompt into a session's queue. */
export interface QueueOptions {
  kettu?: true
  from?: FromSession
  language?: string
  channel?: FromChannel
  requestId?: string
  commentBatch?: CommentBatchMessage
  /** Asked until the agent has the prompt or it is queued, which fails once it is not to go any more. */
  isDue?: () => boolean
}

/** Fails for a prompt that is not to go any more. */
export function refuseIfNotDue(options: QueueOptions | undefined): void {
  if (options?.isDue?.() === false) throw new HostError('conflict', t('session.noTurn'))
}

/** Whether the owner wrote it in Kettu: not a channel, another session or Kettu itself. */
export function isOwnPrompt(sender: Sender | undefined): boolean {
  return !sender?.kettu && !sender?.from && !sender?.channel
}

/** Whether a command it starts with is one of the owner's, not what someone outside wrote. */
export function mayUseCommands({ kettu, from, channel }: Sender): boolean {
  if (kettu || channel) return false
  return !from || !(from.outside || from.access || from.webhookCall)
}

/** `content` as it was typed, without what a command in it expanded to. */
export function withoutCommands(content: readonly UserContent[]): UserContent[] {
  return content.map((part) => {
    if (part.type !== 'text' || !part.command) return part
    const typed = { ...part }
    delete typed.command
    return typed
  })
}
