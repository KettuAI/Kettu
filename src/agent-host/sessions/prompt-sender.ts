// Who wrote a prompt: only the owner's own words count as something they do in Kettu.

import type { QueuedPrompt, UserContent } from '@shared/thread'

type Sender = Pick<QueuedPrompt, 'from' | 'channel' | 'kettu'>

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
