import type { Patch } from '@shared/thread'
import { endsInFirstHalf } from '@shared/whole-text'

/**
 * Keeps an emoji whole that an agent streams in two pieces. Each piece goes to other devices in a
 * message of its own, where half a character cannot travel, so the first half waits for the text
 * after it. One that never gets its second half is dropped.
 */
export class StreamedText {
  /** The half each entry of a session waits with, by entry id. */
  private readonly held = new WeakMap<object, Map<string, string>>()

  whole(session: object, patch: Patch): Patch {
    const held = this.held.get(session)
    switch (patch.op) {
      case 'entry.appendText':
      case 'entry.appendOutput': {
        const text = (held?.get(patch.id) ?? '') + patch.text
        held?.delete(patch.id)
        const kept = this.hold(session, patch.id, text)
        return kept === patch.text ? patch : { ...patch, text: kept }
      }
      case 'entry.add': {
        const { entry } = patch
        if (entry.kind !== 'agent' && entry.kind !== 'thought') return patch
        // A replayed entry can come without its text.
        if (typeof entry.markdown !== 'string') return patch
        const markdown = this.hold(session, entry.id, entry.markdown)
        return markdown === entry.markdown ? patch : { ...patch, entry: { ...entry, markdown } }
      }
      case 'entry.update':
        if (
          'markdown' in patch.changes ||
          'content' in patch.changes ||
          ('streaming' in patch.changes && patch.changes.streaming === false)
        ) {
          held?.delete(patch.id)
        }
        return patch
      case 'thread.reset':
        this.held.delete(session)
        return patch
      default:
        return patch
    }
  }

  private hold(session: object, id: string, text: string): string {
    if (!endsInFirstHalf(text)) return text
    let held = this.held.get(session)
    if (!held) this.held.set(session, (held = new Map()))
    held.set(id, text.slice(-1))
    return text.slice(0, -1)
  }
}
