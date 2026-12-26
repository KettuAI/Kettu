// When Codex loses the model's stream it drops the item it was writing and asks again. Nothing ends
// that item, and the new request writes it anew, a message or a thought under an id of its own.
// What is there stays in sight while Codex reconnects and leaves once the new request writes.

import type { SessionTarget } from '../connection'
import type { ThreadMapper } from './mapper'
import type { ThreadItem } from './protocol'

/** The stream is lost; `flush` first shows what is held back of the message being written. */
export function streamLost(
  mapper: ThreadMapper,
  turnId: string,
  target: SessionTarget,
  flush: () => void,
): void {
  flush()
  const rest = mapper.streamLost(turnId, target.context())
  if (rest.patches.length > 0) target.apply(rest)
}

/** Before an item that starts is shown: takes off what the stream before it left unfinished. */
export function itemStarts(
  mapper: ThreadMapper,
  params: Record<string, unknown>,
  target: SessionTarget,
  flush: () => void,
): void {
  const item = params.item as ThreadItem | undefined
  if (!item || item.type === 'userMessage' || target.context().replaying) return
  const turnId = typeof params.turnId === 'string' ? params.turnId : ''
  if (mapper.showsLostStream(turnId, item)) streamLost(mapper, turnId, target, flush)
  const abandoned = mapper.takeAbandoned(turnId)
  if (abandoned) target.apply(abandoned)
}
