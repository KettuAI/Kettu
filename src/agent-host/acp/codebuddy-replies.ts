import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import type { TurnScope } from '../session-updates'

type MessageChunk = Extract<SessionUpdate, { sessionUpdate: 'agent_message_chunk' }>

interface Reply {
  /** The text shown so far. */
  text: string
  /** How many chunks it came in. */
  chunks: number
  /** A repeat of the whole text held back, shown after all when the reply goes on. */
  held: string
}

/** Below this length, a text twice in a row may be how the model writes: "OK" "OK". */
const SHORT_REPLY = 16

const replies = new WeakMap<TurnScope, Map<string, Reply>>()

function isRepetition(text: string): boolean {
  return (text + text).indexOf(text, 1) < text.length
}

function repeatsWhole(reply: Reply, text: string): boolean {
  if (text !== reply.text) return false
  return text.length >= SHORT_REPLY || (reply.chunks > 1 && !isRepetition(text))
}

/**
 * Some OpenAI-compatible gateways end a stream with the whole reply once more, which CodeBuddy
 * passes on as one more chunk of the same message, even after the tool calls that follow it. Null
 * for that chunk. Nothing marks it, so it is told by its text and by being the last of its message:
 * when more text follows, the reply itself repeats, and the text held back comes with it.
 */
export function withoutRepeatedReply(update: MessageChunk, scope: TurnScope): MessageChunk | null {
  const { content, messageId } = update
  if (!messageId || content.type !== 'text' || content.text === '') return update
  let messages = replies.get(scope)
  if (!messages) replies.set(scope, (messages = new Map()))
  const reply = messages.get(messageId)
  if (!reply) {
    messages.set(messageId, { text: content.text, chunks: 1, held: '' })
    return update
  }
  if (repeatsWhole(reply, content.text) || (reply.held !== '' && content.text.trim() === '')) {
    reply.held += content.text
    return null
  }
  const text = reply.held + content.text
  reply.text += text
  reply.chunks += 1
  reply.held = ''
  return text === content.text ? update : { ...update, content: { ...content, text } }
}
