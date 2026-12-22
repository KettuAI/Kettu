// Which characters of a draft are a first message's that failed to start and was put back, so a
// retry that goes takes out that message alone: not one with the same words, nor what the user
// wrote since. A draft is plain text, so every write moves the places along with the edit it makes.

interface Span {
  from: number
  to: number
}

interface DraftText {
  text: string
  /** By message: how long it was when put back, and where what is left of it stands. */
  messages: Map<string, { length: number; spans: Span[] }>
}

const byDraft = new Map<string, DraftText>()

/** The draft's text with `text` put above what was `written` there, after a blank line. */
export function textAbove(text: string, written: string): string {
  if (!text.trim()) return written
  return written.trim() ? `${text}\n\n${written}` : text
}

function withoutRange(spans: readonly Span[], from: number, to: number): Span[] {
  const at = (n: number) => (n <= from ? n : n >= to ? n - (to - from) : from)
  return spans
    .map((span) => ({ from: at(span.from), to: at(span.to) }))
    .filter((span) => span.to > span.from)
}

function withRoom(spans: readonly Span[], at: number, count: number): Span[] {
  return spans.flatMap((span) => {
    if (at <= span.from) return [{ from: span.from + count, to: span.to + count }]
    if (at >= span.to) return [span]
    return [
      { from: span.from, to: at },
      { from: at + count, to: span.to + count },
    ]
  })
}

const sizeOf = (spans: readonly Span[]) =>
  spans.reduce((total, span) => total + span.to - span.from, 0)

/**
 * Where an edit that only adds or only takes out `count` characters did so. The same edit often
 * reads as made at several places from `low` to `high`, as when what is added above a message
 * starts with its first letter; the one that harms the messages least is meant.
 */
function editPlace(
  messages: readonly Span[][],
  low: number,
  high: number,
  count: number,
  adds: boolean,
): number {
  const edges = messages.flat().flatMap((span) => [span.from, span.to])
  const places = adds ? edges : [...edges, ...edges.map((edge) => edge - count)]
  const harm = (at: number) =>
    messages.filter((spans) => {
      if (adds) return spans.some((span) => at > span.from && at < span.to)
      const left = sizeOf(withoutRange(spans, at, at + count))
      return left > 0 && left < sizeOf(spans)
    }).length
  let best = high
  let least = harm(high)
  for (const place of places) {
    if (least === 0) break
    if (place < low || place > high) continue
    const harmed = harm(place)
    if (harmed < least) {
      best = place
      least = harmed
    }
  }
  return best
}

/** The draft's text is `next` now. */
export function noteDraftText(draft: string, next: string): void {
  const held = byDraft.get(draft)
  if (!held || held.text === next) return
  const { text } = held
  const shorter = Math.min(text.length, next.length)
  let start = 0
  while (start < shorter && text[start] === next[start]) start++
  let end = 0
  while (end < shorter && text[text.length - 1 - end] === next[next.length - 1 - end]) end++

  const tail = Math.min(end, shorter - start)
  const removed = text.length - start - tail
  const added = next.length - start - tail
  let at = start
  if (removed === 0 || added === 0) {
    const spans = [...held.messages.values()].map((message) => message.spans)
    at = editPlace(spans, shorter - end, start, removed || added, removed === 0)
  }
  for (const [id, message] of held.messages) {
    message.spans = withRoom(withoutRange(message.spans, at, at + removed), at, added)
    if (message.spans.length === 0) held.messages.delete(id)
  }
  held.text = next
  if (held.messages.size === 0) byDraft.delete(draft)
}

/** Message `id` is about to be put in `draft` above what is `written` there, as `textAbove` does. */
export function noteReturnedText(draft: string, id: string, text: string, written: string): void {
  noteDraftText(draft, written)
  if (!text.trim()) return
  const next = textAbove(text, written)
  const held = byDraft.get(draft) ?? { text: written, messages: new Map() }
  const shift = next.length - written.length
  for (const message of held.messages.values()) message.spans = withRoom(message.spans, 0, shift)
  held.messages.set(id, { length: text.length, spans: [{ from: 0, to: text.length }] })
  held.text = next
  byDraft.set(draft, held)
}

/** Whether the user took some of message `id` out of `draft`, so what is there is their own text. */
export function returnedTextRewritten(draft: string, id: string): boolean {
  const message = byDraft.get(draft)?.messages.get(id)
  return message !== undefined && sizeOf(message.spans) < message.length
}

/**
 * The draft's text without message `id`, and without the blank line that set it apart; what the
 * user wrote into it stays. Null when none of it is there. The caller writes it to the draft.
 */
export function cutReturnedText(draft: string, id: string): string | null {
  const held = byDraft.get(draft)
  const message = held?.messages.get(id)
  if (!held || !message) return null
  held.messages.delete(id)
  let ranges = message.spans
  const [whole] = ranges
  if (whole && ranges.length === 1) {
    const { text } = held
    const { from, to } = whole
    if (text.startsWith('\n\n', to) && (from === 0 || text[from - 1] === '\n')) {
      ranges = [{ from, to: to + 2 }]
    } else if (to === text.length && text.slice(0, from).endsWith('\n\n')) {
      ranges = [{ from: from - 2, to }]
    }
  }
  for (const { from, to } of ranges.toReversed()) {
    held.text = held.text.slice(0, from) + held.text.slice(to)
    for (const other of held.messages.values()) other.spans = withoutRange(other.spans, from, to)
  }
  if (held.messages.size === 0) byDraft.delete(draft)
  return held.text
}

/** The draft `from` is about to be written to `to`, in place of what that held. */
export function moveReturnedText(from: string, to: string): void {
  const held = byDraft.get(from)
  byDraft.delete(from)
  if (held) byDraft.set(to, held)
  else byDraft.delete(to)
}
