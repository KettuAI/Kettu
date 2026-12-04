import {
  diffPathOf,
  isMemoryStep,
  toolContentItems,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import { isArtifactWrite } from './entries/artifact-writes'
import { workflowCardOf } from './entries/workflow-tools'
import { FOLDED_LINES, FOLD_OVER } from './markdown/code-meta'

interface SignatureSlot {
  value?: string
}

const stateSlots = new WeakMap<ThreadState, SignatureSlot>()
const entryChars = new WeakMap<ThreadEntry, string>()

/**
 * Shares the cached signature slot from `previous` to `next` when a transition (such as
 * `entry.appendText`, `entry.appendOutput`, or `session.update`) is known not to alter entry order
 * or structural classification, keeping `signatureOf` O(1) across streaming deltas.
 */
export function shareSignatureSlot(previous: ThreadState, next: ThreadState): void {
  if (previous === next) return
  let slot = stateSlots.get(previous)
  if (!slot) {
    slot = {}
    stateSlots.set(previous, slot)
  }
  stateSlots.set(next, slot)
}

// One character per entry, so the thread re-renders only when its shape changes, not on every
// streamed token: u user, s user message steered into a running turn, a agent, h thought, g
// groupable lookup, t other tool, w tool waiting for permission, r tool whose request was answered,
// p compaction, n plan, which the thread leaves out for the top bar, v a message Kettu sent as a
// card's answer, which the thread leaves out as the card shows it, x a finished write to an
// artifact, which the thread leaves out as its artifact's card stands for it, e normal turn end,
// E abnormal turn end (cancelled, token limit, refusal), m an agent's direct write to project or
// Bot memory, which folds as work, o anything else, which a new site's request, an agent's
// question and a proposed write to global or Bot memory are: of their own, never folded into a run.
export function signatureOf(state: ThreadState | null | undefined): string {
  if (!state) return ''
  const slot = stateSlots.get(state)
  if (slot?.value !== undefined) return slot.value
  let signature = ''
  for (const id of state.order) {
    const entry = state.byId[id]
    if (!entry) {
      signature += 'o'
      continue
    }
    let ch = entryChars.get(entry)
    if (ch === undefined) {
      ch = charOf(entry)
      entryChars.set(entry, ch)
    }
    signature += ch
  }
  if (slot) slot.value = signature
  else stateSlots.set(state, { value: signature })
  return signature
}

const HIDDEN = /[nvx]/g

/**
 * The entries and their signature without the ones the thread does not draw: the plans, which
 * only the top bar shows, the messages Kettu sent as a card's answer, and the finished writes to
 * artifacts, whose cards show them.
 */
export function withoutHidden(
  order: string[],
  signature: string,
): { order: string[]; signature: string } {
  if (signature.search(HIDDEN) === -1) return { order, signature }
  const shown = order.filter((_, i) => !'nvx'.includes(signature[i]!))
  return { order: shown, signature: signature.replace(HIDDEN, '') }
}

function charOf(entry: ThreadEntry | undefined): string {
  if (!entry) return 'o'
  if (entry.kind === 'user') return entry.approval ? 'v' : entry.steered ? 's' : 'u'
  if (entry.kind === 'agent') return 'a'
  if (entry.kind === 'turn_end') return entry.stopReason === 'end_turn' ? 'e' : 'E'
  if (entry.kind === 'thought') return 'h'
  if (entry.kind === 'plan') return 'n'
  if (entry.kind === 'compaction') return 'p'
  if (entry.kind === 'memory') return isMemoryStep(entry) ? 'm' : 'o'
  // A question, a plan and an MCP server's request are the user's to answer, never folded work.
  if (
    entry.kind !== 'tool' ||
    entry.question !== undefined ||
    entry.planVersion !== undefined ||
    entry.elicitation !== undefined
  ) {
    return 'o'
  }
  if (entry.permission) return 'w'
  // A call of Kettu's workflow tools that ended is a card of its own, like a question.
  if (workflowCardOf(entry)) return 'o'
  // A write to an artifact that succeeded is its card; a failed one stays a step.
  if (entry.status === 'completed' && isArtifactWrite(entry)) return 'x'
  // An answered request keeps its folded card, so it stands on its own as the request did; a
  // routine's own answer is the routine's, and folds as work.
  const result = entry.permissionResult
  if (result && (typeof result !== 'object' || result.by !== 'routine')) return 'r'
  if (
    entry.status === 'completed' &&
    (entry.toolKind === 'read' || entry.toolKind === 'search' || entry.toolKind === 'fetch')
  ) {
    return 'g'
  }
  return 't'
}

/** Work, as opposed to what an agent says: what a reply's answer comes after. */
const isWork = (char: string | undefined): boolean =>
  char === 'h' ||
  char === 'g' ||
  char === 't' ||
  char === 'w' ||
  char === 'r' ||
  char === 'p' ||
  char === 'm'

/**
 * Tool calls, thoughts and direct project or Bot memory writes fold into a run. A request for
 * permission ends it, since it waits for the user below the work before it, and keeps standing
 * apart once answered; so does a compaction, which divides the thread.
 */
const foldsIntoRun = (char: string | undefined): boolean =>
  char === 'h' || char === 'g' || char === 't' || char === 'm'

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
      endId: string | null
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
  order: string[],
  signature: string,
  live: boolean,
  ranged: RangedItem[],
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

    const latest = turnEnd === signature.length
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

    let hasFinalAnswer = false
    for (let i = lastWork + 1; i < turnEnd; i++) {
      if (signature[i] === 'a') {
        hasFinalAnswer = true
        break
      }
    }

    const turnOut: Item[] = []
    let buffer: RangedItem[] = []
    const collapsedBlocks: Extract<Item, { type: 'turn_steps' }>[] = []

    const flush = (): void => {
      if (buffer.length === 0) return
      const children = buffer
        .map((entry) => toTurnStepChild(entry.item))
        .filter((child): child is TurnStepChild => child !== null)
      if (children.some(isRealProcessChild)) {
        const ids = children.flatMap(childIdsOf)
        const block: Extract<Item, { type: 'turn_steps' }> = {
          key: `turn_steps:${ids[0]}`,
          type: 'turn_steps',
          ids,
          items: children,
          endId: null,
        }
        collapsedBlocks.push(block)
        turnOut.push(block)
      } else {
        for (const entry of buffer) turnOut.push(entry.item)
      }
      buffer = []
    }

    for (const rangedItem of turnItems) {
      const { item, start } = rangedItem
      const collapsible =
        item.type === 'run' ||
        (item.type === 'entry' &&
          (item.char === 'r' ||
            item.char === 'p' ||
            (item.char === 'a' && hasFinalAnswer && start < lastWork)))
      if (collapsible) {
        buffer.push(rangedItem)
      } else {
        flush()
        turnOut.push(item)
      }
    }
    flush()

    if (collapsedBlocks.length === 1 && endAt !== -1) {
      collapsedBlocks[0]!.endId = order[endAt]!
    }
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
): Item[] {
  const items: Item[] = []
  const ranged: RangedItem[] | null = autoCollapseAfterTurn ? [] : null
  const push = (item: Item, start: number, end: number): void => {
    items.push(item)
    ranged?.push({ start, end, item })
  }
  const { replacing, after, skipped } = replyFooters(order, signature, live)
  for (let i = 0; i < order.length; i++) {
    if (skipped.has(i)) continue
    const footer = replacing.get(i)
    if (footer) {
      push(footer, i, i + 1)
      continue
    }
    if (foldsIntoRun(signature[i])) {
      let end = i
      while (foldsIntoRun(signature[end + 1])) end++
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
  return ranged ? collapseCompletedTurns(order, signature, live, ranged) : items
}

/** A tool call's character in the signature. */
const isTool = (char: string | undefined): boolean =>
  char === 'g' || char === 't' || char === 'w' || char === 'r'

/** A turn-end marker's character in the signature: normal (`e`) or abnormal (`E`). */
const isTurnEnd = (char: string | undefined): boolean => char === 'e' || char === 'E'

/**
 * The turns: [start, end) indexes into the signature. Each starts at a user message, or after a
 * turn's end where the agent goes on with no message, as when its background command ended.
 */
function turnsOf(signature: string): [number, number][] {
  const starts = [0]
  let ended = isTurnEnd(signature[0]) ? 0 : -1
  for (let i = 1; i < signature.length; i++) {
    const char = signature[i]
    if (char === 'u') {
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

// An item's height before it renders, laid out at the default text size in a full column: a line
// of prose is 23 px and holds about 100 Latin characters or 55 Chinese ones, a line of code 20 px.
const LINE_PX = 23
const LINE_UNITS = 100
const BLOCK_GAP_PX = 14
const HEADING_PX = 40
const CODE_LINE_PX = 20
// A code block's header and padding, and the row that shows a folded block's other lines.
const CODE_FRAME_PX = 60
const CODE_MORE_PX = 36
const TABLE_ROW_PX = 37
const TABLE_FOOT_PX = 36
const DIAGRAM_PX = 220
// A reply's actions, and its changes card: the head, a row per file up to three, then one more.
const FOOTER_PX = 24
// The line a reply's footer adds for a turn that did not end on its own.
const ENDING_PX = 24
const CHANGES_HEAD_PX = 62
const CHANGE_ROW_PX = 36
const SHOWN_CHANGES = 3
// An artifact's card by the write it records: a new artifact's page, an update, a deletion.
const ARTIFACT_CARD_PX = { create: 335, update: 154, restore: 154, delete: 74 } as const

/** A line's width in Latin characters, where a character of a wide script takes about two. */
function lineUnits(line: string): number {
  let units = 0
  for (const char of line) {
    const code = char.codePointAt(0)!
    units += (code >= 0x2e80 && code <= 0x9fff) || (code >= 0xff00 && code <= 0xffef) ? 1.8 : 1
  }
  return units
}

/**
 * About the height an agent's Markdown renders at, from its blocks: wrapped lines of prose,
 * headings, code blocks folded past FOLD_OVER lines, tables and diagrams.
 */
export function markdownHeight(markdown: string): number {
  const lines = markdown.split('\n')
  let height = 0
  let blocks = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (line.startsWith('```')) {
      const lang = line.slice(3).split(' ')[0]
      let end = i + 1
      while (end < lines.length && !lines[end]!.trim().startsWith('```')) end++
      const count = end - i - 1
      if (lang === 'mermaid' || lang === 'svg') height += DIAGRAM_PX
      else {
        const folded = count > FOLD_OVER
        height += CODE_FRAME_PX + (folded ? FOLDED_LINES : count) * CODE_LINE_PX
        if (folded) height += CODE_MORE_PX
      }
      blocks++
      i = end
    } else if (line.startsWith('|')) {
      let end = i
      while (end + 1 < lines.length && lines[end + 1]!.trim().startsWith('|')) end++
      // Less the line under the header.
      height += (end - i) * TABLE_ROW_PX + TABLE_FOOT_PX
      blocks++
      i = end
    } else if (line.startsWith('#')) {
      height += HEADING_PX
      blocks++
    } else if (line) {
      height += LINE_PX * Math.max(1, Math.ceil(lineUnits(line) / LINE_UNITS))
      if (i === 0 || !lines[i - 1]!.trim()) blocks++
    }
  }
  return Math.max(LINE_PX, height + BLOCK_GAP_PX * Math.max(0, blocks - 1))
}

/** The changed files a reply's changes card lists. */
function changedFiles(toolIds: string[], byId: Record<string, ThreadEntry>): number {
  const paths = new Set<string>()
  for (const id of toolIds) {
    const entry = byId[id]
    if (entry?.kind !== 'tool') continue
    for (const content of toolContentItems(entry)) {
      const path = diffPathOf(content)
      if (path !== null) paths.add(path)
    }
  }
  return paths.size
}

// By entry, which a change replaces, so the thread's renders scan each message once.
const agentHeights = new WeakMap<ThreadEntry, number>()

/**
 * The height an item is laid out at until it renders: from its content where that varies, an
 * agent's message and a reply with its changes card, else the shortest its kind renders at,
 * measured on macOS and rounded down. A close estimate keeps the scrollbar steady as the thread
 * scrolls back through items not rendered yet.
 */
export function estimateOf(item: Item, byId: Record<string, ThreadEntry> | undefined): number {
  if (item.type === 'run') return 28
  if (item.type === 'turn_steps') return 32
  if (item.type === 'group' || item.type === 'status') return 24
  if (item.type === 'reply') {
    const files = byId ? changedFiles(item.toolIds, byId) : 0
    const end = item.endId ? byId?.[item.endId] : undefined
    const ending = end?.kind === 'turn_end' && end.stopReason !== 'end_turn' ? ENDING_PX : 0
    if (files === 0) return FOOTER_PX + ending
    const rows = Math.min(files, SHOWN_CHANGES) + (files > SHOWN_CHANGES ? 1 : 0)
    return FOOTER_PX + ending + CHANGES_HEAD_PX + rows * CHANGE_ROW_PX
  }
  switch (item.char) {
    // One line of bubble and the row under it: the time, Copy and the steered label.
    case 'u':
    case 's':
      return 69
    case 'a': {
      const entry = byId?.[item.id]
      if (entry?.kind !== 'agent') return 20
      let height = agentHeights.get(entry)
      if (height === undefined) agentHeights.set(entry, (height = markdownHeight(entry.markdown)))
      return height
    }
    case 'g':
    case 't':
    case 'w':
    case 'r':
      return 24
    // A compaction's divider.
    case 'p':
      return 28
    // A notice, a marker, a git event or a card.
    default: {
      const entry = byId?.[item.id]
      return entry?.kind === 'artifact' ? ARTIFACT_CARD_PX[entry.action] : 20
    }
  }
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
    else if (item.type === 'entry' && item.turnStart) {
      reply = null
      continue
    }
    keys[i] = reply
  }
  return keys
}

/**
 * One footer per turn with a message, a turn running from a user message to the next. It takes
 * the place of the turn's end marker, or closes a turn from history that has none; the turn still
 * running gets its footer when it ends. Its messages are the answer, those after the turn's last
 * work, or all of them when the turn ended on work.
 */
function replyFooters(
  order: string[],
  signature: string,
  live: boolean,
): { replacing: Map<number, Item>; after: Map<number, Item>; skipped: Set<number> } {
  const replacing = new Map<number, Item>()
  const after = new Map<number, Item>()
  const skipped = new Set<number>()
  for (const [start, end] of turnsOf(signature)) {
    const latest = end === signature.length
    const messageIds: string[] = []
    const answerIds: string[] = []
    const toolIds: string[] = []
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
      } else if (isTool(char)) toolIds.push(order[i]!)
    }
    if (messageIds.length === 0 || (latest && live && endAt === -1)) continue
    const footer: Item = {
      key: `reply:${order[start]}`,
      type: 'reply',
      agentIds: answerIds.length > 0 ? answerIds : messageIds,
      endId: endAt === -1 ? null : order[endAt]!,
      latest,
      toolIds,
    }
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
