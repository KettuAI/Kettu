// Pure thread item grouping from entry IDs and their per-entry structural signature characters.
//
// Signature characters:
// u user, s user message steered into a running turn, a agent, h thought, g groupable lookup,
// t other tool, w tool waiting for permission, r tool whose request was answered, p compaction,
// n plan (hidden), v approval message (hidden), x finished artifact write (hidden),
// d dismissed notice (hidden),
// e normal turn end, E abnormal turn end (cancelled, token limit, refusal),
// m direct project/Bot memory write (folds as work),
// k SSH command that succeeded (folds with the ones next to it), K SSH command that runs, failed or
// was stopped (a row of its own, never folded),
// i agent/extension info notice (folds alongside turn work, stays top-level when standalone),
// b legacy background-ended notice (splits rounds in turnsOf, renders no divider row),
// f card of a suggested or started workflow, drawn after the rest of its round,
// o anything else (warnings, errors, Kettu notices, questions, cards -- never folded).

const HIDDEN = /[nvxd]/g

/**
 * The entries and their signature without the ones the thread does not draw: the plans, which
 * only the top bar shows, the messages Kettu sent as a card's answer, the finished writes to
 * artifacts, whose cards show them, and dismissed notices.
 */
export function withoutHidden(
  order: string[],
  signature: string,
): { order: string[]; signature: string } {
  if (signature.search(HIDDEN) === -1) return { order, signature }
  const shown = order.filter((_, i) => !'nvxd'.includes(signature[i]!))
  return { order: shown, signature: signature.replace(HIDDEN, '') }
}

/**
 * Returns the index in the visible `withoutHidden` arrays where a history gap sitting immediately
 * before `gapBeforeId` falls, even if `gapBeforeId` itself is hidden (such as a `plan` entry).
 * Returns null when `gapBeforeId` is absent or at the start of `order`.
 */
export function gapSplitIndex(
  order: readonly string[],
  signature: string,
  gapBeforeId: string | null | undefined,
): number | null {
  if (!gapBeforeId) return null
  const rawIdx = order.indexOf(gapBeforeId)
  if (rawIdx <= 0) return null
  let visibleBefore = 0
  for (let i = 0; i < rawIdx; i++) {
    if (!'nvxd'.includes(signature[i]!)) visibleBefore++
  }
  return visibleBefore
}

/** An SSH command's call, which shows how the command went. */
const isSshCommand = (char: string | undefined): boolean => char === 'k' || char === 'K'

/** Work, as opposed to what an agent says: what a reply's answer comes after. */
const isWork = (char: string | undefined): boolean =>
  char === 'h' ||
  char === 'g' ||
  char === 't' ||
  char === 'w' ||
  char === 'r' ||
  char === 'p' ||
  char === 'm' ||
  isSshCommand(char)

/**
 * Tool calls, thoughts and direct project or Bot memory writes fold into a run. A request for
 * permission ends it, since it waits for the user below the work before it, and keeps standing
 * apart once answered; so does a compaction, which divides the thread.
 */
const foldsIntoRun = (char: string | undefined): boolean =>
  char === 'h' || char === 'g' || char === 't' || char === 'm'

/** Entries that can sit inside a run span when the span contains at least one real work step. */
const joinsRun = (char: string | undefined): boolean => foldsIntoRun(char) || char === 'i'

/** A tool call's character in the signature. */
const isTool = (char: string | undefined): boolean =>
  char === 'g' || char === 't' || char === 'w' || char === 'r' || isSshCommand(char)

/**
 * The index a run of SSH commands starting at `start` ends at: the ones that succeeded one after
 * another, with the thoughts between them. Any other work or words end it.
 */
function sshRunEnd(signature: string, start: number): number {
  let end = start
  if (signature[start] !== 'k') return end
  for (let i = start + 1; signature[i] === 'k' || signature[i] === 'h'; i++) {
    if (signature[i] === 'k') end = i
  }
  return end
}

/** Whether a run is of SSH commands, which its line counts by their servers. */
export const isSshRun = (signature: string): boolean => isSshCommand(signature[0])

/** A turn-end marker's character in the signature: normal (`e`) or abnormal (`E`). */
const isTurnEnd = (char: string | undefined): boolean => char === 'e' || char === 'E'

/** A step on its own, or a run of completed lookups ("Read a.ts and 2 more"). */
export type Step =
  { key: string; type: 'entry'; id: string } | { key: string; type: 'group'; ids: string[] }

/** One child item folded inside a completed turn's auto-collapsed intermediate process. */
export type TurnStepChild =
  | { key: string; type: 'run'; ids: string[]; signature: string }
  | { key: string; type: 'entry'; id: string; char: string }

export type Item =
  | {
      key: string
      type: 'entry'
      id: string
      turnStart: boolean
      /** Its character in the signature. */
      char: string
      /** The turn end of a message that got no reply, which its row under the bubble shows. */
      endId?: string
    }
  | { key: string; type: 'group'; ids: string[] }
  // The work between messages, two or more steps or a lone tool call or thought, folded into one
  // line.
  | { key: string; type: 'run'; ids: string[]; signature: string }
  // Intermediate process steps of a completed turn, folded into one compact summary bar when
  // auto-collapse after turn is enabled.
  | {
      key: string
      type: 'turn_steps'
      ids: string[]
      items: TurnStepChild[]
    }
  // The actions under a turn's reply, with its turn-end marker when it has one, and the turn's
  // tool calls, whose edits it lists.
  | {
      key: string
      type: 'reply'
      agentIds: string[]
      endId: string | null
      latest: boolean
      toolIds: string[]
    }
  // The running turn's status, where the reply will start: right after a message you sent.
  | { key: string; type: 'status'; afterSent: boolean }
  // Unloaded history between an earlier jumped window and the live tail.
  | { key: 'history-gap'; type: 'history_gap' }

interface RangedItem {
  start: number
  end: number
  item: Item
}

function childIdsOf(child: TurnStepChild): readonly string[] {
  return child.type === 'run' ? child.ids : [child.id]
}

function isRealProcessChild(child: TurnStepChild): boolean {
  return child.type === 'run' || (child.type === 'entry' && child.char === 'r')
}

function toTurnStepChild(item: Item): TurnStepChild | null {
  if (item.type === 'run') return item
  if (item.type === 'entry') {
    return { key: item.key, type: 'entry', id: item.id, char: item.char }
  }
  return null
}

function collapseCompletedTurns(
  signature: string,
  live: boolean,
  ranged: RangedItem[],
  isTailSegment: boolean,
): Item[] {
  const turns = turnsOf(signature)
  const out: Item[] = []
  let cursor = 0
  for (const [turnStart, turnEnd] of turns) {
    const turnItems: RangedItem[] = []
    while (cursor < ranged.length && ranged[cursor]!.start < turnEnd) {
      turnItems.push(ranged[cursor]!)
      cursor++
    }
    if (turnItems.length === 0) continue

    const latest = isTailSegment && turnEnd === signature.length
    let endAt = -1
    let lastWork = -1
    let hasWaiting = false
    for (let i = turnStart; i < turnEnd; i++) {
      const ch = signature[i]
      if (ch === 'w') hasWaiting = true
      if (isWork(ch)) lastWork = i
      else if (isTurnEnd(ch) && endAt === -1) endAt = i
    }

    // Leave the actively running turn (or any turn awaiting permission) untouched.
    const running = (latest && live && endAt === -1) || hasWaiting
    if (running || lastWork === -1) {
      for (const entry of turnItems) out.push(entry.item)
      continue
    }

    // A steered message ('s') starts a sub-segment within the completed turn so a reply already
    // finished before it is not folded into the steps of what followed.
    const subStarts = [turnStart]
    for (let i = turnStart + 1; i < turnEnd; i++) {
      if (signature[i] === 's') subStarts.push(i)
    }
    const segments = subStarts.map((segStart, n) => {
      const segEnd = subStarts[n + 1] ?? turnEnd
      let segLastWork = -1
      let segLastNonThoughtWork = -1
      for (let i = segStart; i < segEnd; i++) {
        const ch = signature[i]
        if (isWork(ch)) {
          segLastWork = i
          if (ch !== 'h') segLastNonThoughtWork = i
        }
      }
      let segFirstAnswer = segEnd
      for (let i = Math.max(segStart, segLastWork + 1); i < segEnd; i++) {
        if (signature[i] === 'a') {
          segFirstAnswer = i
          break
        }
      }
      return {
        start: segStart,
        end: segEnd,
        lastWork: segLastWork,
        lastNonThoughtWork: segLastNonThoughtWork,
        firstAnswer: segFirstAnswer,
      }
    })
    const hasFinalAnswer = segments.some((seg) => seg.firstAnswer < seg.end)

    const turnOut: Item[] = []
    let buffer: RangedItem[] = []

    const flush = (): void => {
      if (buffer.length === 0) return
      const children = buffer
        .map((entry) => toTurnStepChild(entry.item))
        .filter((child): child is TurnStepChild => child !== null)
      if (children.some(isRealProcessChild)) {
        const ids = children.flatMap(childIdsOf)
        turnOut.push({ key: `turn_steps:${ids[0]}`, type: 'turn_steps', ids, items: children })
      } else {
        for (const entry of buffer) turnOut.push(entry.item)
      }
      buffer = []
    }

    let segIndex = 0
    for (const rangedItem of turnItems) {
      const { item, start } = rangedItem
      while (segIndex + 1 < segments.length && start >= segments[segIndex + 1]!.start) {
        segIndex++
      }
      const seg = segments[segIndex]!
      // When a pre-steer segment ended with a trailing thought instead of a later reply, only
      // fold prose that preceded actual non-thought tool work; keep partial reply text visible.
      const agentCutoff = seg.firstAnswer < seg.end ? seg.lastWork : seg.lastNonThoughtWork
      const collapsible =
        // An SSH command that did not succeed stays in sight.
        (item.type === 'run' && item.signature !== 'K') ||
        (item.type === 'entry' &&
          (item.char === 'r' ||
            item.char === 'p' ||
            (item.char === 'i' && start < seg.firstAnswer) ||
            (item.char === 'a' && hasFinalAnswer && start < agentCutoff)))
      if (collapsible) {
        buffer.push(rangedItem)
      } else {
        flush()
        turnOut.push(item)
      }
    }
    flush()

    for (const item of turnOut) out.push(item)
  }
  while (cursor < ranged.length) {
    out.push(ranged[cursor]!.item)
    cursor++
  }
  return out
}

/**
 * The thread's items. Work folds as it happens, so a running turn already reads as it will once it
 * ends: the same rows with the same keys, and a turn ending only adds its reply footer. With
 * `live`, a turn is running and gets its reply footer only when it ends. When
 * `autoCollapseAfterTurn` is true, completed turns collapse their intermediate steps and groups
 * into a single summary item right above the final reply.
 */
export function buildItems(
  order: string[],
  signature: string,
  live = false,
  autoCollapseAfterTurn = false,
  gapIndex: number | null = null,
): Item[] {
  if (gapIndex !== null && gapIndex >= 0 && gapIndex <= order.length) {
    const prefix =
      gapIndex > 0
        ? buildSegmentItems(
            order.slice(0, gapIndex),
            signature.slice(0, gapIndex),
            false,
            autoCollapseAfterTurn,
            false,
          )
        : []
    const tail = buildSegmentItems(
      order.slice(gapIndex),
      signature.slice(gapIndex),
      live,
      autoCollapseAfterTurn,
      true,
    )
    return [...prefix, { key: 'history-gap', type: 'history_gap' }, ...tail]
  }
  return buildSegmentItems(order, signature, live, autoCollapseAfterTurn, true)
}

/**
 * The entries with each workflow card (`f`) after what else its round shows, so what the agent says
 * and does stays above it, while it still writes as much as once it ended.
 */
function cardsLast(order: string[], signature: string): { order: string[]; signature: string } {
  if (!signature.includes('f')) return { order, signature }
  const ids: string[] = []
  let chars = ''
  let cards: string[] = []
  const settle = (): void => {
    ids.push(...cards)
    chars += 'f'.repeat(cards.length)
    cards = []
  }
  for (let i = 0; i < order.length; i++) {
    const char = signature[i]!
    if (char === 'f') {
      cards.push(order[i]!)
      continue
    }
    if ('usbeE'.includes(char)) settle()
    ids.push(order[i]!)
    chars += char
  }
  settle()
  return { order: ids, signature: chars }
}

function buildSegmentItems(
  given: string[],
  givenSignature: string,
  live: boolean,
  autoCollapseAfterTurn: boolean,
  isTailSegment: boolean,
): Item[] {
  const { order, signature } = cardsLast(given, givenSignature)
  const items: Item[] = []
  const ranged: RangedItem[] | null = autoCollapseAfterTurn ? [] : null
  const push = (item: Item, start: number, end: number): void => {
    items.push(item)
    ranged?.push({ start, end, item })
  }
  const { replacing, after, skipped } = replyFooters(order, signature, live, isTailSegment)
  for (let i = 0; i < order.length; i++) {
    if (skipped.has(i)) continue
    const footer = replacing.get(i)
    if (footer) {
      push(footer, i, i + 1)
      continue
    }
    if (isSshCommand(signature[i])) {
      const end = sshRunEnd(signature, i)
      const ids = order.slice(i, end + 1)
      push(
        { key: `run:${ids[0]}`, type: 'run', ids, signature: signature.slice(i, end + 1) },
        i,
        end + 1,
      )
      i = end
      const closing = after.get(i)
      if (closing) push(closing, i, i + 1)
      continue
    }
    if (joinsRun(signature[i])) {
      let end = i
      let hasRealWork = foldsIntoRun(signature[i])
      while (joinsRun(signature[end + 1])) {
        end++
        if (foldsIntoRun(signature[end])) hasRealWork = true
      }
      if (hasRealWork) {
        const ids = order.slice(i, end + 1)
        // A lone tool call or thought folds too, so every piece of work reads as one quiet line.
        push(
          {
            key: `run:${ids[0]}`,
            type: 'run',
            ids,
            signature: signature.slice(i, end + 1),
          },
          i,
          end + 1,
        )
        i = end
        const closing = after.get(i)
        if (closing) push(closing, i, i + 1)
        continue
      }
    }
    // Legacy background-ended notices still divide rounds in turnsOf(), but render no divider row.
    if (signature[i] === 'b') {
      const closing = after.get(i)
      if (closing) push(closing, i, i + 1)
      continue
    }
    // Compactions in a row read as one divider: the latest stands for them all.
    if (signature[i] === 'p' && signature[i + 1] === 'p') continue
    const id = order[i]!
    const start = i
    const endId = signature[i] === 'u' && isTurnEnd(signature[i + 1]) ? order[i + 1] : undefined
    if (endId) i++
    push(
      {
        key: id,
        type: 'entry',
        id,
        turnStart: signature[start] === 'u',
        char: signature[start] ?? 'o',
        endId,
      },
      start,
      i + 1,
    )
    const closing = after.get(i)
    if (closing) push(closing, i, i + 1)
  }
  const last = items.at(-1)
  if (live) {
    push({ key: 'status', type: 'status', afterSent: sentItem(last) }, order.length, order.length)
  }
  return ranged ? collapseCompletedTurns(signature, live, ranged, isTailSegment) : items
}

/**
 * The turns: [start, end) indexes into the signature. Each starts at a user message, at the line
 * of background work that ended, which history can have with no turn's end before it, or after a
 * turn's end where the agent goes on with no message, as when its background command ended.
 */
function turnsOf(signature: string): [number, number][] {
  const starts = [0]
  let ended = isTurnEnd(signature[0]) ? 0 : -1
  for (let i = 1; i < signature.length; i++) {
    const char = signature[i]
    if (char === 'u' || char === 'b') {
      starts.push(i)
      ended = -1
    } else if (isTurnEnd(char)) {
      ended = i
    } else if (ended !== -1 && (char === 'a' || isWork(char))) {
      starts.push(ended + 1)
      ended = -1
    }
  }
  return starts.map((start, n) => [start, starts[n + 1] ?? signature.length])
}

/** The item before the status: a message you sent, steered or not, sets its gap. */
function sentItem(item: Item | undefined): boolean {
  return item?.type === 'entry' && (item.char === 'u' || item.char === 's')
}

/** The latest message you sent, steered into a running turn or not; null before the first. */
export function lastSent(order: string[], signature: string): string | null {
  const at = Math.max(signature.lastIndexOf('u'), signature.lastIndexOf('s'))
  return at < 0 ? null : (order[at] ?? null)
}

/**
 * Each item's reply, by its footer's key: everything a turn shows after its user message. A user
 * message has none.
 */
export function replyKeys(items: Item[]): (string | null)[] {
  const keys: (string | null)[] = new Array(items.length).fill(null)
  let reply: string | null = null
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.type === 'reply') reply = item.key
    else if (item.type === 'history_gap' || (item.type === 'entry' && item.turnStart)) {
      reply = null
      continue
    }
    keys[i] = reply
  }
  return keys
}

/**
 * One footer per round with a message, grouped within each user turn. It takes the place of the
 * round's end marker, or closes a round from history that has none; the round still running gets
 * its footer when it ends. Its messages are the answer, those after the round's last work, or all
 * of them when the round ended on work. Tools across continuation rounds of the same user turn
 * (such as after background work ends or a mid-turn turn_end) accumulate onto the turn's latest
 * completed reply footer so the changes card stays at the bottom without duplicating earlier ones.
 */
function replyFooters(
  order: string[],
  signature: string,
  live: boolean,
  isTailSegment: boolean,
): { replacing: Map<number, Item>; after: Map<number, Item>; skipped: Set<number> } {
  const replacing = new Map<number, Item>()
  const after = new Map<number, Item>()
  const skipped = new Set<number>()
  let turnToolIds: string[] = []
  let lastTurnFooter: Extract<Item, { type: 'reply' }> | null = null
  for (const [start, end] of turnsOf(signature)) {
    if (signature[start] === 'u') {
      turnToolIds = []
      lastTurnFooter = null
    }
    const latest = isTailSegment && end === signature.length
    const messageIds: string[] = []
    const answerIds: string[] = []
    let endAt = -1
    let lastWork = -1
    for (let i = start; i < end; i++) if (isWork(signature[i])) lastWork = i
    for (let i = start; i < end; i++) {
      const char = signature[i]
      if (char === 'a') {
        messageIds.push(order[i]!)
        if (i > lastWork) answerIds.push(order[i]!)
      } else if (isTurnEnd(char)) {
        // Keep the turn's first ending for its real duration; suppress trailing redundant normal
        // endings while leaving abnormal stop markers (cancelled, token limit, refusal) visible.
        if (endAt === -1) endAt = i
        else if (char === 'e') skipped.add(i)
      } else if (isTool(char)) turnToolIds.push(order[i]!)
    }
    if (messageIds.length === 0 || (latest && live && endAt === -1)) continue
    if (lastTurnFooter !== null) lastTurnFooter.toolIds = []
    const footer: Extract<Item, { type: 'reply' }> = {
      key: `reply:${order[start]}`,
      type: 'reply',
      agentIds: answerIds.length > 0 ? answerIds : messageIds,
      endId: endAt === -1 ? null : order[endAt]!,
      latest,
      toolIds: [...turnToolIds],
    }
    lastTurnFooter = footer
    if (endAt === -1) after.set(end - 1, footer)
    else replacing.set(endAt, footer)
  }
  return { replacing, after, skipped }
}

/** Finds the thread item matching `keyOrEntryId` directly or containing it inside a run/group. */
export function findItemForEntry(items: readonly Item[], keyOrEntryId: string): number {
  const byKey = items.findIndex((item) => item.key === keyOrEntryId)
  if (byKey >= 0) return byKey
  return items.findIndex(
    (item) =>
      (item.type === 'entry' && item.id === keyOrEntryId) ||
      ((item.type === 'run' || item.type === 'group' || item.type === 'turn_steps') &&
        item.ids.includes(keyOrEntryId)),
  )
}

/** A run's steps, with consecutive completed lookups grouped. */
export function stepItems(ids: string[], signature: string): Step[] {
  const steps: Step[] = []
  for (let i = 0; i < ids.length; i++) {
    if (signature[i] === 'g') {
      let end = i
      while (signature[end + 1] === 'g') end++
      if (end > i) {
        const group = ids.slice(i, end + 1)
        steps.push({ key: `group:${group[0]}`, type: 'group', ids: group })
        i = end
        continue
      }
    }
    steps.push({ key: ids[i]!, type: 'entry', id: ids[i]! })
  }
  return steps
}
