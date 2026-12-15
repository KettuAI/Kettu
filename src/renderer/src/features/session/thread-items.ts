import {
  diffPathOf,
  isMemoryStep,
  isStepInfoNotice,
  toolContentItems,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import type { Item } from '@shared/thread-items'
import { isArtifactWrite } from './entries/artifact-writes'
import { isQuietSwarmTool } from './entries/agy-tools'
import { workflowCardOf } from './entries/workflow-tools'
import { FOLDED_LINES, FOLD_OVER } from './markdown/code-meta'

export {
  buildItems,
  findItemForEntry,
  lastSent,
  replyKeys,
  stepItems,
  withoutHidden,
  type Item,
  type Step,
  type TurnStepChild,
} from '@shared/thread-items'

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
// Bot memory, which folds as work, i an agent/extension info notice, which folds alongside turn
// work, o anything else, which warnings, errors, Kettu notices, a new site's request, an agent's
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

function charOf(entry: ThreadEntry | undefined): string {
  if (!entry) return 'o'
  if (entry.kind === 'user') return entry.approval ? 'v' : entry.steered ? 's' : 'u'
  if (entry.kind === 'agent') return 'a'
  if (entry.kind === 'turn_end') return entry.stopReason === 'end_turn' ? 'e' : 'E'
  if (entry.kind === 'thought') return 'h'
  if (entry.kind === 'plan') return 'n'
  if (entry.kind === 'compaction') return 'p'
  if (entry.kind === 'memory') return isMemoryStep(entry) ? 'm' : 'o'
  if (entry.kind === 'notice' && entry.dismissed) return 'd'
  if (isStepInfoNotice(entry)) return 'i'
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
    (entry.toolKind === 'read' ||
      entry.toolKind === 'search' ||
      entry.toolKind === 'fetch' ||
      isQuietSwarmTool(entry))
  ) {
    return 'g'
  }
  return 't'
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

const MAX_REPLY_FILES_CACHE = 2048
const replyFilesCache = new Map<
  string,
  { firstEntry: ThreadEntry | undefined; lastEntry: ThreadEntry | undefined; files: number }
>()

function cachedReplyChangedFiles(
  itemKey: string,
  toolIds: string[],
  byId: Record<string, ThreadEntry>,
): number {
  const count = toolIds.length
  if (count === 0) return 0
  const firstEntry = byId[toolIds[0]!]
  const lastEntry = count === 1 ? firstEntry : byId[toolIds[count - 1]!]
  const cacheKey = `${itemKey}\0${count}`
  const cached = replyFilesCache.get(cacheKey)
  if (cached && cached.firstEntry === firstEntry && cached.lastEntry === lastEntry) {
    return cached.files
  }
  const files = changedFiles(toolIds, byId)
  if (!replyFilesCache.has(cacheKey) && replyFilesCache.size >= MAX_REPLY_FILES_CACHE) {
    const oldest = replyFilesCache.keys().next().value
    if (oldest !== undefined) replyFilesCache.delete(oldest)
  }
  replyFilesCache.set(cacheKey, { firstEntry, lastEntry, files })
  return files
}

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
    const files = byId ? cachedReplyChangedFiles(item.key, item.toolIds, byId) : 0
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
      if (entry?.kind === 'artifact') return ARTIFACT_CARD_PX[entry.action]
      if (entry?.kind === 'decision') return entry.status === 'waiting' ? 210 : 44
      return 20
    }
  }
}
