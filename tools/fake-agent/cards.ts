// Replies with cards in them, streamed as a model writes them: every card one after another, or
// those named, as in `/cards chart choice`.

import type { StopReason } from '@agentclientprotocol/sdk/unstable'
import { CARD_SAMPLES } from './card-samples.ts'
import type { Turn } from './turn.ts'

export async function cards(turn: Turn): Promise<StopReason> {
  const named = turn.text.split(/[\s,]+/).filter((name) => name in CARD_SAMPLES)
  const shown = named.length > 0 ? named : Object.keys(CARD_SAMPLES)
  for (const name of shown) {
    const messageId = turn.messageId()
    for (const text of CARD_SAMPLES[name]!.match(/[\s\S]{1,12}/g) ?? []) {
      if (turn.signal.aborted) return 'cancelled'
      await turn.send({
        sessionUpdate: 'agent_message_chunk',
        messageId,
        content: { type: 'text', text },
      })
      await turn.sleep(12)
    }
  }
  return 'end_turn'
}
