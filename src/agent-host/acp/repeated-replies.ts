import type { ThreadEntry } from '@shared/thread'
import type { TurnScope } from '../session-updates'

type AgentEntry = Extract<ThreadEntry, { kind: 'agent' }>

interface Reply {
  /** Blank text sent before the reply, which the thread leaves out. */
  lead: string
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
  const withLead = reply.lead !== '' && text === reply.lead + reply.text
  if (!withLead && text !== reply.text) return false
  const chunks = reply.chunks + (withLead ? 1 : 0)
  return text.length >= SHORT_REPLY || (chunks > 1 && !isRepetition(text))
}

/**
 * Some OpenAI-compatible gateways end a stream with the whole reply once more, which agents pass on
 * as one more chunk of the same message, CodeBuddy even after the tool calls that follow it. Null
 * for that chunk, else the text to add. Nothing marks it, so it is told by its text and by being the
 * last of its message: when more text follows, the reply itself repeats, and the text held back
 * comes with it. `entry` is the message in the thread, null before its first chunk is there; many
 * agents do not name the message of a chunk.
 */
export function withoutRepeatedReply(
  text: string,
  entry: Pick<AgentEntry, 'id' | 'markdown'> | null,
  messageId: string | null | undefined,
  scope: TurnScope,
): string | null {
  if (text === '') return text
  let known = replies.get(scope)
  if (!known) replies.set(scope, (known = new Map()))
  const started = `started:${messageId ?? ''}`
  if (!entry) {
    const lead = known.get(started)?.lead ?? ''
    const blank = text.trim() === ''
    known.set(
      started,
      blank
        ? { lead: lead + text, text: '', chunks: 0, held: '' }
        : { lead, text, chunks: 1, held: '' },
    )
    return text
  }
  const key = `entry:${entry.id}`
  let reply = known.get(key) ?? known.get(started)
  known.delete(started)
  // What the thread shows counts: a message can be replaced whole, or begun before this turn.
  if (reply?.text !== entry.markdown) {
    reply = { lead: '', text: entry.markdown, chunks: entry.markdown === '' ? 0 : 1, held: '' }
  }
  known.set(key, reply)
  if (repeatsWhole(reply, text) || (reply.held !== '' && text.trim() === '')) {
    reply.held += text
    return null
  }
  const added = reply.held + text
  reply.text += added
  reply.chunks += 1
  reply.held = ''
  return added
}
