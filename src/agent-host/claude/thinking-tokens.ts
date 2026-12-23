// Claude Code's running estimate of the tokens it thinks, `system/thinking_tokens`, which is all it
// sends while a thought's text is hidden. The SDK counts each thinking block from zero and names no
// subagent on the event, so one without a parent is the main thread's only while that one thinks.

import type { MapperContext, MapperOutput } from '../session-updates'
import type { SdkMessage, StreamEvent, ThinkingTokensMessage } from './sdk'

/** The parts of a mapper delivery these events make. */
interface ThinkingDelivery {
  sessionId: string
  map(ctx: MapperContext): MapperOutput
}

/** The estimate moves at most this often, however many events come, so the thread is not redrawn. */
const SHOW_EVERY_MS = 250

interface Thought {
  /** A thinking block may still count; an estimate that comes once it ended is not shown. */
  open: boolean
  /** The block's estimate as last shown, null before its first. */
  tokens: number | null
  shownAt: number
}

const tokenCount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null

export class ThinkingTokens {
  private readonly thoughts = new Map<string, Thought>()

  constructor(
    private readonly mainId: string,
    /** Whether a subagent of this id still runs. */
    private readonly runs: (sessionId: string) => boolean,
  ) {}

  /** What an estimate shows; one Kettu cannot place still says that Claude Code is alive. */
  estimate(message: ThinkingTokensMessage, sessionId: string): ThinkingDelivery[] {
    const main = sessionId === this.mainId
    const child = message.agent_id ?? message.parent_tool_use_id
    // A subagent Kettu does not know, or one that ended: nothing of the main thread's.
    if (main ? child : !this.runs(sessionId)) return []
    const total = tokenCount(message.estimated_tokens)
    const thought = this.of(sessionId)
    // A subagent's stream does not say where its blocks start, but its count starts over there.
    if (!main && total !== null && total === tokenCount(message.estimated_tokens_delta)) {
      thought.open = true
      thought.tokens = null
    }
    if (!thought.open || total === null) return [this.delivery(sessionId, null, true)]
    const now = Date.now()
    if (thought.tokens === null || now - thought.shownAt >= SHOW_EVERY_MS) {
      thought.tokens = Math.max(thought.tokens ?? 0, total)
      thought.shownAt = now
    }
    return [this.delivery(sessionId, thought.tokens, true)]
  }

  /** Follows where thinking blocks start and end; the end of one takes its estimate away. */
  follow(message: SdkMessage, sessionId: string): ThinkingDelivery[] {
    if (message.type === 'stream_event') {
      const { event } = message as StreamEvent
      switch (event.type) {
        case 'message_start':
          return this.turn(sessionId, true)
        case 'content_block_start':
          return this.turn(sessionId, /thinking$/.test(event.content_block?.type ?? ''))
        case 'content_block_stop':
        case 'message_stop':
          return this.turn(sessionId, false)
        default:
          return []
      }
    }
    // The main thread's whole messages may cross its stream, which already said what ended.
    if (message.type === 'assistant' && sessionId !== this.mainId) {
      return this.turn(sessionId, false)
    }
    if (
      message.type === 'system' &&
      (message.subtype === 'init' || message.subtype === 'api_retry')
    ) {
      return this.turn(this.mainId, false)
    }
    return []
  }

  private of(sessionId: string): Thought {
    let thought = this.thoughts.get(sessionId)
    if (!thought) {
      thought = { open: sessionId !== this.mainId, tokens: null, shownAt: 0 }
      this.thoughts.set(sessionId, thought)
    }
    return thought
  }

  private turn(sessionId: string, open: boolean): ThinkingDelivery[] {
    const thought = this.of(sessionId)
    const shown = thought.tokens !== null
    thought.open = open
    thought.tokens = null
    return shown ? [this.delivery(sessionId, null, false)] : []
  }

  private delivery(sessionId: string, tokens: number | null, heard: boolean): ThinkingDelivery {
    return {
      sessionId,
      map: () => ({ patches: [], effects: [{ kind: 'thinking', tokens, heard }] }),
    }
  }
}
