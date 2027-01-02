// The composer's chips: a leading command as marks the caret can enter, so Backspace turns it
// back into text one letter at a time, and commands that stack, mentions and links as atomic
// widgets the caret steps over and Backspace deletes whole. One being typed stays text until the
// caret leaves it. A chip never spans lines, so an edit looks for chips again on the lines it
// touched.

import {
  Annotation,
  EditorSelection,
  EditorState,
  Facet,
  RangeSet,
  RangeValue,
  StateEffect,
  StateField,
  Transaction,
  type ChangeSet,
  type Extension,
  type Line,
  type Text,
  type TransactionSpec,
} from '@codemirror/state'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view'
import { createRoot, type Root } from 'react-dom/client'
import { findSessionMentionTokens } from '@shared/bot-session-mentions'
import { inlineCodeSpans } from '@shared/git'
import { findHostMentionTokens, formatHostMentionInlineMarker } from '@shared/host-mentions'
import { findModelMentionTokens, formatModelMentionInlineMarker } from '@shared/model-mentions'
import { sameQuote } from '@shared/prompt-stash'
import { findSkillTokens } from '@shared/slash'
import { RenderedChip, type ChipState } from './chip-view'
import { findChips, findLinks, mentionEndingAt, type Chip, type ChipContext } from './chips'
import {
  CLIPBOARD_QUOTES_MIME,
  chipRemovalRange,
  encodeClipboardQuotes,
  findQuoteTokens,
  serializeComposerQuotes,
} from './draft-quotes'
import { outsideFormulas } from './formulas'
import {
  fencedCodeLinesOfIterable,
  hashRefAt,
  isFenceDelimiterLine,
  isInsideCodeFence,
} from './github-picker'
import { findSortedSkillTokens, leadingCommands, slashAt, sortSkillNames } from './slash'

export interface ChipHooks extends ChipContext {
  /** The pointer rests on a chip, or left the one it was on. */
  onHover?: (chip: Chip | null, element: HTMLElement | null) => void
  /** A chip was clicked; `meta` carries its DOM element and optional sub-part (`model` | `mode`). */
  onOpen?: (chip: Chip, meta?: { element: HTMLElement; part?: string }) => void
  /** One link was pasted, now at `from` to `to`. */
  onLinkPasted?: (from: number, to: number) => void
  /** The draft attachments the text's mentions stand for, by key, whenever that changes. */
  onMentioned?: (keys: ReadonlySet<string>) => void
  /** The user deleted the last chip of these draft attachments whole, so they go with it. */
  onMentionDeleted?: (keys: readonly string[]) => void
  /** A range drawn as chosen besides the selection, as a link just pasted. */
  highlight?: { from: number; to: number } | null
  /** The project a GitHub reference in a chip is short for. */
  projectPath?: string | null
  /** The host whose GitHub CLI resolves references in chips. */
  hostId?: string | null
}

const NO_FENCED_LINES: ReadonlySet<number> = new Set()

function hasGitHubContext(hooks: ChipHooks | null): boolean {
  return !!(hooks?.githubRepo || hooks?.githubRepos?.length)
}

export function fencedCodeLinesOfDoc(doc: Text): Set<number> {
  const iter = doc.iterLines()
  return fencedCodeLinesOfIterable({
    [Symbol.iterator]() {
      return {
        next() {
          const step = iter.next()
          return step.done ? { done: true, value: undefined } : { done: false, value: step.value }
        },
      }
    },
  })
}

export const chipHooks = Facet.define<ChipHooks, ChipHooks | null>({
  combine: (values) => {
    const hooks = values.at(-1) ?? null
    if (!hooks) return null
    if (hooks.sortedSkills || !hooks.skills || hooks.skills.length === 0) return hooks
    return { ...hooks, sortedSkills: sortSkillNames(hooks.skills) }
  },
})

class Plain extends RangeValue {}
const PLAIN = new Plain()

/** Keeps the link from `from` to `to` as text, as Paste as text asks. */
export const keepAsText = StateEffect.define<{ from: number; to: number }>({
  map: ({ from, to }, changes) => ({ from: changes.mapPos(from, 1), to: changes.mapPos(to, -1) }),
})

interface PastedLinkMeta {
  from: number
  to: number
  trailingSpace: boolean
}

const pastedLink = Annotation.define<PastedLinkMeta>()
const refreshChips = StateEffect.define<null>()

const plainLinks = StateField.define<RangeSet<Plain>>({
  create: () => RangeSet.empty,
  update(set, tr) {
    let next = tr.docChanged ? set.map(tr.changes).update({ filter: (from, to) => to > from }) : set
    const max = tr.newDoc.length
    for (const effect of tr.effects) {
      if (effect.is(keepAsText)) {
        const from = Math.max(0, Math.min(effect.value.from, max))
        const to = Math.max(from, Math.min(effect.value.to, max))
        if (to > from) {
          next = next.update({ add: [PLAIN.range(from, to)] })
        }
      }
    }
    return next
  },
})

const lastPastedLink = StateField.define<PastedLinkMeta | null>({
  create: () => null,
  update(value, tr) {
    const pasted = tr.annotation(pastedLink)
    if (pasted) return pasted
    if (tr.docChanged || tr.effects.some((effect) => effect.is(keepAsText))) return null
    return value
  },
})

/**
 * Builds the transaction spec for "Paste as text", also trimming the auto-appended trailing space
 * when the link was just pasted and untouched so the caret returns to the end of the raw URL.
 */
export function keepLinkAsTextSpec(state: EditorState, from: number, to: number): TransactionSpec {
  const last = state.field(lastPastedLink, false)
  const main = state.selection.main
  if (
    last &&
    last.trailingSpace &&
    last.from === from &&
    last.to === to &&
    main.empty &&
    main.head === to + 1 &&
    state.doc.sliceString(to, to + 1) === ' '
  ) {
    return {
      changes: { from: to, to: to + 1, insert: '' },
      selection: { anchor: to },
      effects: keepAsText.of({ from, to }),
      annotations: Transaction.addToHistory.of(false),
    }
  }
  return { effects: keepAsText.of({ from, to }) }
}

// Punctuation and delimiters that sit flush against a pasted link without an inserted space.
const NO_LEADING_SPACE =
  /^[\s([{<"'`=?&\uff08\u3010\u300c\u300e\u300a\u201c\uff0c\u3002\uff1a\uff1b\uff01\uff1f\u3001]$/
const NO_TRAILING_SPACE =
  /^[)\]}>"'`.,;:!?\uff09\u3011\u300d\u300f\u300b\u201d\u2019\u3002\uff0c\uff1b\uff1a\uff01\uff1f\u3001]$/
const INCOMPLETE_SCHEME = /^https?:?\/{0,2}$/
const URL_TYPING_PREFIX = /^https?:\/\/[^\s<>"'`\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+$/

type LinkChip = Extract<Chip, { kind: 'link' }>

function linksOnLine(lineText: string, hooks: ChipHooks | null, inCodeFence: boolean): LinkChip[] {
  const githubRepo = inCodeFence ? null : (hooks?.githubRepo ?? null)
  const githubRepos = inCodeFence ? undefined : hooks?.githubRepos
  return findLinks(lineText, githubRepo, githubRepos)
}

function hasIntactLinkChip(
  line: Line,
  chip: LinkChip,
  hooks: ChipHooks | null,
  inCodeFence: boolean,
): boolean {
  const relFrom = chip.from - line.from
  const relTo = chip.to - line.from
  return linksOnLine(line.text, hooks, inCodeFence).some(
    (link) => link.from === relFrom && link.to === relTo && link.url === chip.url,
  )
}

function isLinkIntactAfterInsert(
  state: EditorState,
  chip: LinkChip,
  inserted: string,
  fenced: ReadonlySet<number>,
): boolean {
  const hooks = state.facet(chipHooks)
  const line = state.doc.lineAt(chip.from)
  if (chip.to > line.to) return false
  const relFrom = chip.from - line.from
  const relTo = chip.to - line.from
  const candidate = line.text.slice(0, relTo) + inserted + line.text.slice(relTo)
  const inCodeFence = fenced.has(line.number)
  return linksOnLine(candidate, hooks, inCodeFence).some(
    (link) => link.from === relFrom && link.to === relTo && link.url === chip.url,
  )
}

function changesStayAtOrAfter(changes: ChangeSet, pos: number): boolean {
  let ok = true
  changes.iterChangedRanges((fromA) => {
    if (fromA < pos) ok = false
  })
  return ok
}

/**
 * Separates a single pasted link from surrounding text with a space (matching `@`, `#`, and `/`
 * insertions) so typing or IME composition right after pasting never glues onto the URL and turns
 * the chip back into plain text.
 */
const linkPasteFilter = EditorState.transactionFilter.of((tr) => {
  if (!tr.isUserEvent('input.paste') || !tr.docChanged) return tr
  const hooks = tr.startState.facet(chipHooks)
  if (!hooks) return tr

  let count = 0
  let change: { fromA: number; toA: number; text: string } | null = null
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    count++
    if (count === 1) change = { fromA, toA, text: inserted.toString() }
  })
  if (count !== 1 || !change) return tr

  const { fromA, toA, text } = change as { fromA: number; toA: number; text: string }
  if (!text || /[\r\n]/.test(text)) return tr

  const startDoc = tr.startState.doc
  const docText = startDoc.toString()
  if (isInsideCodeFence(docText, fromA)) return tr
  const startLine = startDoc.lineAt(fromA)
  const relFrom = fromA - startLine.from
  const relTo = Math.min(toA, startLine.to) - startLine.from
  if (inlineCodeSpans(startLine.text).some((span) => relFrom > span.from && relTo < span.to)) {
    return tr
  }

  const pastedLinks = linksOnLine(text, hooks, false)
  if (
    pastedLinks.length !== 1 ||
    pastedLinks[0]!.from !== 0 ||
    pastedLinks[0]!.to !== text.length
  ) {
    return tr
  }

  const charBefore = fromA > 0 ? startDoc.sliceString(fromA - 1, fromA) : ''
  const charAfter = toA < startDoc.length ? startDoc.sliceString(toA, toA + 1) : ''
  const needLeadingSpace = charBefore !== '' && !NO_LEADING_SPACE.test(charBefore)
  const reuseTrailingSpace = charAfter === ' '
  const needTrailingSpace =
    !reuseTrailingSpace &&
    (charAfter === '' ||
      charAfter === '\n' ||
      (!/\s/.test(charAfter) && !NO_TRAILING_SPACE.test(charAfter)))

  const prefix = needLeadingSpace ? ' ' : ''
  const suffix = needTrailingSpace ? ' ' : ''
  const linkFrom = fromA + prefix.length
  const linkTo = linkFrom + text.length

  // Ensure the pasted link still parses as its own link in the resulting line (e.g. skip when
  // pasting into the query string of an unchipped URL like `https://proxy/?u=|`).
  const endLine = startDoc.lineAt(toA)
  const candidateLine =
    startLine.text.slice(0, relFrom) +
    prefix +
    text +
    suffix +
    endLine.text.slice(toA - endLine.from)
  const linkRelFrom = linkFrom - startLine.from
  const linkRelTo = linkTo - startLine.from
  const matched = linksOnLine(candidateLine, hooks, false).some(
    (link) =>
      link.from === linkRelFrom && link.to === linkRelTo && link.url === pastedLinks[0]!.url,
  )
  if (!matched) return tr

  const caret = reuseTrailingSpace ? linkTo + 1 : linkTo + suffix.length
  return {
    changes: { from: fromA, to: toA, insert: `${prefix}${text}${suffix}` },
    selection: EditorSelection.cursor(caret),
    effects: tr.effects,
    annotations: [
      Transaction.userEvent.of('input.paste'),
      pastedLink.of({ from: linkFrom, to: linkTo, trailingSpace: needTrailingSpace }),
    ],
    scrollIntoView: tr.scrollIntoView,
  }
})

/**
 * Separates non-IME typing immediately after an already-rendered link chip when the typed text
 * would otherwise extend or break the link (e.g. after Backspacing the space or pasting inside
 * parentheses), while letting sentence punctuation and CJK text sit flush after the chip.
 */
const linkBoundaryInputHandler = EditorView.inputHandler.of((view, from, to, text) => {
  if (view.composing || view.compositionStarted) return false
  if (from !== to || !text || /^\s/.test(text)) return false
  const plugin = view.plugin(chipPlugin)
  if (!plugin) return false
  const chip = plugin.drawn.chips.find(
    (entry): entry is LinkChip => entry.kind === 'link' && entry.to === from,
  )
  if (!chip) return false
  if (isLinkIntactAfterInsert(view.state, chip, text, plugin.fenced)) return false
  const separated = ` ${text}`
  view.dispatch({
    changes: { from, to, insert: separated },
    selection: EditorSelection.cursor(from + separated.length),
    scrollIntoView: true,
    userEvent: 'input.type',
  })
  return true
})

/**
 * Deleting the first of the commands that stack takes the space after it too, however it is
 * deleted: a command counts only at the very start, so the space would turn the next one to text.
 */
const stackedLeadFilter = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !tr.isUserEvent('delete')) return tr
  const stackable = tr.startState.facet(chipHooks)?.stackable
  if (!stackable || stackable.length === 0) return tr
  const spaces = / +(?=\/)/y.exec(tr.newDoc.line(1).text)?.[0].length ?? 0
  if (spaces === 0 || leadingCommands(tr.newDoc.line(1).text.slice(spaces), stackable).length === 0)
    return tr
  if (leadingCommands(tr.startState.doc.line(1).text, stackable).length === 0) return tr
  return [tr, { changes: { from: 0, to: spaces }, sequential: true }]
})

const roots = new WeakMap<HTMLElement, Root>()

class ChipWidget extends WidgetType {
  constructor(
    readonly chip: Chip,
    readonly state: ChipState,
    readonly projectPath: string | null,
    readonly hostId: string | null,
  ) {
    super()
  }
  eq(other: ChipWidget): boolean {
    return (
      other.state === this.state &&
      other.projectPath === this.projectPath &&
      other.hostId === this.hostId &&
      sameChip(other.chip, this.chip)
    )
  }
  private render(root: Root, view: EditorView) {
    root.render(
      <RenderedChip
        chip={this.chip}
        state={this.state}
        projectPath={this.projectPath}
        hostId={this.hostId}
        onRendered={() => view.requestMeasure()}
      />,
    )
  }
  toDOM(view: EditorView): HTMLElement {
    const dom = document.createElement('span')
    dom.className = 'cm-chip'
    const root = createRoot(dom)
    roots.set(dom, root)
    this.render(root, view)
    return dom
  }
  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const root = roots.get(dom)
    if (!root) return false
    this.render(root, view)
    return true
  }
  destroy(dom: HTMLElement): void {
    const root = roots.get(dom)
    roots.delete(dom)
    // Not while React may be committing the change that removed it.
    if (root) queueMicrotask(() => root.unmount())
  }
  ignoreEvent(): boolean {
    return false
  }
}

/** Whether two chips draw the same, wherever they are in the text. */
export function sameChip(a: Chip, b: Chip): boolean {
  if (a.kind === 'command' || b.kind === 'command') {
    return (
      a.kind === 'command' &&
      b.kind === 'command' &&
      a.name === b.name &&
      a.stackable === b.stackable
    )
  }
  if (a.kind === 'skill' || b.kind === 'skill') {
    return a.kind === 'skill' && b.kind === 'skill' && a.name === b.name
  }
  if (a.kind === 'link' || b.kind === 'link') {
    return a.kind === 'link' && b.kind === 'link' && a.url === b.url
  }
  if (a.kind === 'quote' || b.kind === 'quote') {
    return (
      a.kind === 'quote' &&
      b.kind === 'quote' &&
      a.quote.id === b.quote.id &&
      sameQuote(a.quote, b.quote)
    )
  }
  if (a.kind === 'session' || b.kind === 'session') {
    return (
      a.kind === 'session' &&
      b.kind === 'session' &&
      a.session.id === b.session.id &&
      a.session.sessionId === b.session.sessionId &&
      a.session.title === b.session.title &&
      a.session.projectName === b.session.projectName &&
      a.session.hostId === b.session.hostId
    )
  }
  if (a.kind === 'model' || b.kind === 'model') {
    return (
      a.kind === 'model' &&
      b.kind === 'model' &&
      a.model.id === b.model.id &&
      a.model.agentId === b.model.agentId &&
      a.model.agentName === b.model.agentName &&
      a.model.harnessId === b.model.harnessId &&
      a.model.modelId === b.model.modelId &&
      a.model.modelName === b.model.modelName &&
      a.model.effort === b.model.effort &&
      a.model.effortLabel === b.model.effortLabel &&
      a.model.mode === b.model.mode &&
      a.model.modeLabel === b.model.modeLabel &&
      a.model.providerId === b.model.providerId &&
      a.model.providerName === b.model.providerName &&
      a.model.hostId === b.model.hostId &&
      a.model.clientHostId === b.model.clientHostId &&
      a.model.hostName === b.model.hostName &&
      a.model.hostPlatform === b.model.hostPlatform
    )
  }
  if (a.kind === 'host' || b.kind === 'host') {
    return (
      a.kind === 'host' &&
      b.kind === 'host' &&
      a.host.id === b.host.id &&
      a.host.hostId === b.host.hostId &&
      a.host.name === b.host.name &&
      a.host.platform === b.host.platform &&
      a.host.status === b.host.status
    )
  }
  if (a.kind === 'bot' || b.kind === 'bot') {
    return (
      a.kind === 'bot' &&
      b.kind === 'bot' &&
      a.bot?.id === b.bot?.id &&
      a.bot?.handle === b.bot?.handle &&
      a.bot?.name === b.bot?.name &&
      JSON.stringify(a.bot?.avatar) === JSON.stringify(b.bot?.avatar)
    )
  }
  return (
    a.kind === b.kind &&
    a.label === b.label &&
    a.lines === b.lines &&
    a.thumb === b.thumb &&
    !!a.missing === !!b.missing &&
    a.attachmentKey === b.attachmentKey &&
    a.path === b.path &&
    a.name === b.name
  )
}

const commandMark = Decoration.mark({ class: 'cm-chip-command' })
const slashMark = Decoration.mark({ class: 'cm-chip-slash' })

interface Drawn {
  decorations: DecorationSet
  atomic: DecorationSet
  chips: Chip[]
}

const within = (chip: { from: number; to: number }, range: { from: number; to: number } | null) =>
  !!range && range.from <= chip.from && range.to >= chip.to && range.to > range.from

/** The chips on one line; only the first line can start with commands. */
function chipsOfLine(line: Line, hooks: ChipHooks, inCodeFence = false): Chip[] {
  const githubRepo = inCodeFence ? null : (hooks.githubRepo ?? null)
  const githubRepos = inCodeFence ? undefined : hooks.githubRepos
  const context: ChipContext =
    line.number === 1
      ? { ...hooks, githubRepo, githubRepos }
      : {
          commands: [],
          ...(hooks.skills ? { skills: hooks.skills } : {}),
          ...(hooks.sortedSkills ? { sortedSkills: hooks.sortedSkills } : {}),
          resolve: hooks.resolve,
          ...(hooks.resolveQuote ? { resolveQuote: hooks.resolveQuote } : {}),
          ...(hooks.resolveSession ? { resolveSession: hooks.resolveSession } : {}),
          ...(hooks.resolveModel ? { resolveModel: hooks.resolveModel } : {}),
          ...(hooks.resolveHost ? { resolveHost: hooks.resolveHost } : {}),
          githubRepo,
          githubRepos,
        }
  const chips = findChips(line.text, context)
  if (line.from === 0) return chips
  return chips.map((chip) => ({ ...chip, from: chip.from + line.from, to: chip.to + line.from }))
}

/** Every chip in the text, typed ones included, in order. */
export function findAllChips(state: EditorState, fenced: ReadonlySet<number>): Chip[] {
  const hooks = state.facet(chipHooks)
  if (!hooks) return []
  const chips: Chip[] = []
  for (let n = 1; n <= state.doc.lines; n++) {
    chips.push(...chipsOfLine(state.doc.line(n), hooks, fenced.has(n)))
  }
  return chips
}

export interface RefindResult {
  chips: Chip[]
  fenced: ReadonlySet<number>
}

export interface ChipRefindUpdate {
  startState: EditorState
  state: EditorState
  changes: ChangeSet
}

/**
 * The chips after an edit: those on lines it left alone moved with the text, the rest found again.
 * Falls back to `findAllChips` only when an edited old or new line is a fence delimiter that can
 * change fence parity; otherwise maintains the cached fenced line set incrementally without
 * `doc.toString()`.
 */
export function refindChips(
  found: readonly Chip[],
  prevFenced: ReadonlySet<number>,
  update: ChipRefindUpdate,
): RefindResult {
  const hooks = update.state.facet(chipHooks)
  if (!hooks) return { chips: [], fenced: NO_FENCED_LINES }
  const oldDoc = update.startState.doc
  const doc = update.state.doc
  const trackFences = hasGitHubContext(hooks)
  const touched: { from: number; to: number }[] = []
  const changedLineSpans: {
    oldStart: number
    oldEnd: number
    newStart: number
    newEnd: number
  }[] = []
  let fenceTouched = false

  update.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    const newStartLine = doc.lineAt(fromB)
    const newEndLine = doc.lineAt(toB)
    const last = touched.at(-1)
    if (last && newStartLine.from <= last.to + 1) last.to = Math.max(last.to, newEndLine.to)
    else touched.push({ from: newStartLine.from, to: newEndLine.to })

    if (!trackFences || fenceTouched) return
    const oldStartLine = oldDoc.lineAt(fromA)
    const oldEndLine = oldDoc.lineAt(toA)
    for (let n = oldStartLine.number; n <= oldEndLine.number; n++) {
      if (isFenceDelimiterLine(oldDoc.line(n).text)) {
        fenceTouched = true
        return
      }
    }
    for (let n = newStartLine.number; n <= newEndLine.number; n++) {
      if (isFenceDelimiterLine(doc.line(n).text)) {
        fenceTouched = true
        return
      }
    }
    changedLineSpans.push({
      oldStart: oldStartLine.number,
      oldEnd: oldEndLine.number,
      newStart: newStartLine.number,
      newEnd: newEndLine.number,
    })
  })

  if (trackFences && fenceTouched) {
    const nextFenced = fencedCodeLinesOfDoc(doc)
    return { chips: findAllChips(update.state, nextFenced), fenced: nextFenced }
  }

  let nextFenced: ReadonlySet<number> = trackFences ? prevFenced : NO_FENCED_LINES
  if (
    trackFences &&
    prevFenced.size > 0 &&
    changedLineSpans.some((span) => span.oldEnd - span.oldStart !== span.newEnd - span.newStart)
  ) {
    // No fence delimiter was touched, so untouched lines keep their fence status at mapped line
    // numbers and every line created inside a changed span inherits that span's entry fence status.
    const remapped = new Set<number>()
    for (const oldLineNumber of prevFenced) {
      if (
        changedLineSpans.some(
          (span) => oldLineNumber >= span.oldStart && oldLineNumber <= span.oldEnd,
        )
      ) {
        continue
      }
      const mappedPos = update.changes.mapPos(oldDoc.line(oldLineNumber).from, 1)
      remapped.add(doc.lineAt(mappedPos).number)
    }
    for (const span of changedLineSpans) {
      if (!prevFenced.has(span.oldStart)) continue
      for (let n = span.newStart; n <= span.newEnd; n++) remapped.add(n)
    }
    nextFenced = remapped
  }

  const hit = (pos: number) => touched.some((range) => pos >= range.from && pos <= range.to)
  const chips: Chip[] = []
  for (const chip of found) {
    const from = update.changes.mapPos(chip.from, 1)
    const to = update.changes.mapPos(chip.to, -1)
    if (to <= from || hit(from) || hit(to)) continue
    chips.push(from === chip.from && to === chip.to ? chip : { ...chip, from, to })
  }
  for (const range of touched) {
    for (let pos = range.from; pos <= range.to;) {
      const line = doc.lineAt(pos)
      chips.push(...chipsOfLine(line, hooks, nextFenced.has(line.number)))
      pos = line.to + 1
    }
  }
  return { chips: chips.sort((a, b) => a.from - b.from), fenced: nextFenced }
}

/** The draft attachments the chips stand for, by key. */
function attachmentKeys(chips: readonly Chip[]): Set<string> {
  const keys = new Set<string>()
  for (const chip of chips)
    if ('attachmentKey' in chip && chip.attachmentKey) keys.add(chip.attachmentKey)
  return keys
}

/** The attachments of the chips that the user's edit deleted or typed over in full. */
function wholeChipsDeleted(update: ViewUpdate, chips: readonly Chip[]): Set<string> {
  const keys = new Set<string>()
  if (!update.transactions.some((tr) => tr.isUserEvent('delete') || tr.isUserEvent('input'))) {
    return keys
  }
  update.changes.iterChangedRanges((fromA, toA) => {
    for (const chip of chips) {
      if ('attachmentKey' in chip && chip.attachmentKey && fromA <= chip.from && toA >= chip.to) {
        keys.add(chip.attachmentKey)
      }
    }
  })
  return keys
}

function draw(
  view: EditorView,
  found: readonly Chip[],
  typing: { from: number; to: number } | null,
): Drawn {
  const hooks = view.state.facet(chipHooks)
  if (!hooks) return { decorations: Decoration.none, atomic: Decoration.none, chips: [] }
  const plain = view.state.field(plainLinks)
  const selection = view.state.selection.main
  const marks = []
  const widgets = []
  const chips: Chip[] = []
  const shown = found.length > 0 ? outsideFormulas(found, view.state.doc.toString()) : found
  for (const chip of shown) {
    // One being typed stays text in the command's color until the caret leaves it.
    const typed = !!typing && typing.from < chip.to && typing.to > chip.from
    if (chip.kind === 'command' && (!chip.stackable || typed)) {
      marks.push(commandMark.range(chip.from, chip.to), slashMark.range(chip.from, chip.from + 1))
      continue
    }
    if (typed && chip.kind !== 'quote' && chip.kind !== 'session') continue
    if (chip.kind === 'link') {
      let kept = false
      plain.between(chip.from, chip.to, (from, to) => {
        if (from < chip.to && to > chip.from) {
          kept = true
          return false
        }
        return undefined
      })
      if (kept) continue
    }
    const state: ChipState =
      within(chip, selection) || within(chip, hooks.highlight ?? null) ? 'selected' : 'default'
    widgets.push(
      Decoration.replace({
        widget: new ChipWidget(chip, state, hooks.projectPath ?? null, hooks.hostId ?? null),
      }).range(chip.from, chip.to),
    )
    chips.push(chip)
  }
  const atomic = Decoration.set(widgets)
  return { decorations: Decoration.set([...marks, ...widgets], true), atomic, chips }
}

/** The mention the caret ends, as a pick of a folder writes it: still being typed. */
function mentionAt(view: EditorView, head: number): { from: number; to: number } | null {
  const line = view.state.doc.lineAt(head)
  const start = mentionEndingAt(line.text.slice(0, head - line.from))
  return start < 0 ? null : { from: line.from + start, to: head }
}

/**
 * The `/word` the caret is currently typing, which stays text until the caret leaves it. Once a
 * complete known skill token is followed by a non-whitespace separator (such as CJK prose or
 * sentence punctuation), the caret has moved past the skill and it renders as a chip immediately.
 */
function slashTypingAt(view: EditorView, head: number): { from: number; to: number } | null {
  const line = view.state.doc.lineAt(head)
  const rel = head - line.from
  const found = slashAt(line.text, rel)
  if (!found) return null
  const hooks = view.state.facet(chipHooks)
  if (hooks?.sortedSkills && hooks.sortedSkills.length > 0) {
    for (const token of findSortedSkillTokens(line.text, hooks.sortedSkills)) {
      if (token.from === found.start && rel > token.to) return null
    }
  } else if (hooks?.skills && hooks.skills.length > 0) {
    for (const token of findSkillTokens(line.text, hooks.skills)) {
      if (token.from === found.start && rel > token.to) return null
    }
  }
  return { from: line.from + found.start, to: line.from + found.start + 1 + found.query.length }
}

/** The link, mention, hash ref, or slash token the caret is typing: the one it is in or at the end of, if any. */
function typingAt(
  view: EditorView,
  head: number,
  prevTyping: { from: number; to: number } | null,
  drawnChips: readonly Chip[],
): { from: number; to: number } | null {
  const hooks = view.state.facet(chipHooks)
  const line = view.state.doc.lineAt(head)
  for (const link of findLinks(line.text, hooks?.githubRepo ?? null, hooks?.githubRepos)) {
    const from = line.from + link.from
    const to = line.from + link.to
    if (head > from && head <= to) return { from, to }
  }
  const mention = mentionAt(view, head)
  if (mention) return mention
  if (hooks?.githubRepo || hooks?.githubRepos?.length) {
    const hash = hashRefAt(line.text, head - line.from)
    if (hash) return { from: line.from + hash.start, to: head }
  }
  const slash = slashTypingAt(view, head)
  if (slash) return slash
  // A link still being typed, such as `https:/` or `https://example.`, is not complete yet.
  // Never treat CJK prose or punctuation appended to an already-rendered link chip as typing it.
  const before = line.text.slice(0, head - line.from)
  const start = before.search(/\S+$/)
  if (start < 0) return null
  const token = before.slice(start)
  const tokenFrom = line.from + start
  if (INCOMPLETE_SCHEME.test(token)) return { from: tokenFrom, to: head }
  if (!URL_TYPING_PREFIX.test(token)) return null
  const alreadyCommitted = drawnChips.some(
    (chip) => chip.kind === 'link' && chip.from === tokenFrom,
  )
  if (alreadyCommitted && (!prevTyping || prevTyping.from > tokenFrom)) return null
  return { from: tokenFrom, to: head }
}

interface PinnedLink {
  chip: LinkChip
  composeStart: number
}

const chipPlugin = ViewPlugin.fromClass(
  class {
    fenced: ReadonlySet<number>
    found: Chip[]
    drawn: Drawn
    keys: ReadonlySet<string> = new Set()
    typing: { from: number; to: number } | null = null
    pinned: PinnedLink | null = null
    pinnedTimer: ReturnType<typeof setTimeout> | null = null
    hovered: HTMLElement | null = null
    constructor(readonly view: EditorView) {
      this.fenced = hasGitHubContext(view.state.facet(chipHooks))
        ? fencedCodeLinesOfDoc(view.state.doc)
        : NO_FENCED_LINES
      this.found = findAllChips(view.state, this.fenced)
      this.drawn = draw(view, this.found, null)
      this.report(view.state)
    }
    destroy() {
      this.clearPinned()
    }
    clearPinned() {
      this.pinned = null
      if (this.pinnedTimer !== null) {
        clearTimeout(this.pinnedTimer)
        this.pinnedTimer = null
      }
    }
    scheduleFinishPinned() {
      if (!this.pinned) return
      if (this.pinnedTimer !== null) clearTimeout(this.pinnedTimer)
      this.pinnedTimer = setTimeout(() => this.finishPinnedComposition(), 0)
    }
    finishPinnedComposition() {
      this.pinnedTimer = null
      const pinned = this.pinned
      if (!pinned || this.view.composing || this.view.compositionStarted) return
      this.pinned = null
      const { state } = this.view
      const { doc } = state
      const { chip } = pinned
      if (chip.to > doc.length) return
      const line = doc.lineAt(chip.from)
      if (chip.to > line.to) return
      const hooks = state.facet(chipHooks)
      const inCodeFence = this.fenced.has(line.number)
      const intact = hasIntactLinkChip(line, chip, hooks, inCodeFence)
      if (!intact && chip.to < line.to && !/\s/.test(doc.sliceString(chip.to, chip.to + 1))) {
        this.view.dispatch({
          changes: { from: chip.to, to: chip.to, insert: ' ' },
          userEvent: 'input.type',
        })
        return
      }
      this.view.dispatch({ effects: refreshChips.of(null) })
    }
    update(update: ViewUpdate) {
      const head = update.state.selection.main.head
      const event = (name: string) => update.transactions.some((tr) => tr.isUserEvent(name))
      const composing = update.view.composing || event('input.type.compose')
      const prevTyping = this.typing

      if (this.pinned) {
        if (update.docChanged) {
          const { chip, composeStart } = this.pinned
          const untouched =
            changesStayAtOrAfter(update.changes, composeStart) &&
            chip.to <= update.state.doc.length &&
            update.state.doc.sliceString(chip.from, chip.to) ===
              update.startState.doc.sliceString(chip.from, chip.to)
          if (!untouched) this.clearPinned()
        }
        if (this.pinned && !composing && (update.docChanged || update.selectionSet)) {
          this.clearPinned()
        }
      } else if (update.docChanged && composing) {
        let count = 0
        let insertPos = -1
        update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
          count++
          if (count === 1 && fromA === toA && inserted.length > 0) insertPos = fromA
        })
        if (count === 1 && insertPos >= 0) {
          const chip = this.drawn.chips.find(
            (entry): entry is LinkChip => entry.kind === 'link' && entry.to === insertPos,
          )
          if (chip) this.pinned = { chip, composeStart: chip.to }
        }
      }

      if (update.docChanged) {
        if ((event('input.type') || event('input.complete')) && update.state.selection.main.empty) {
          this.typing = typingAt(update.view, head, prevTyping, this.drawn.chips)
        } else if (this.typing && event('delete')) {
          // Deleting within what is being typed keeps it text, so a chip never takes the rest.
          this.typing = {
            from: update.changes.mapPos(this.typing.from, -1),
            to: update.changes.mapPos(this.typing.to, 1),
          }
        } else {
          this.typing =
            update.state.selection.main.empty && !event('delete')
              ? mentionAt(update.view, head)
              : null
        }
      }
      if (this.pinned && this.typing && this.typing.from < this.pinned.chip.to) {
        this.typing = null
      }
      if (this.typing && (head < this.typing.from || head > this.typing.to)) this.typing = null
      if (update.transactions.some((tr) => tr.isUserEvent('input.paste'))) {
        this.typing = null
        this.clearPinned()
        this.pasted(update)
      }
      const hooks = update.state.facet(chipHooks)
      const before = update.startState.facet(chipHooks)
      const refreshed = update.transactions.some((tr) =>
        tr.effects.some((effect) => effect.is(refreshChips)),
      )
      // What resolves a chip changed, so every one is looked at again.
      const rescan =
        refreshed ||
        hooks?.commands !== before?.commands ||
        hooks?.stackable !== before?.stackable ||
        hooks?.skills !== before?.skills ||
        hooks?.resolve !== before?.resolve ||
        hooks?.resolveQuote !== before?.resolveQuote ||
        hooks?.resolveSession !== before?.resolveSession ||
        hooks?.resolveModel !== before?.resolveModel ||
        hooks?.resolveHost !== before?.resolveHost ||
        hooks?.githubRepo?.owner !== before?.githubRepo?.owner ||
        hooks?.githubRepo?.repo !== before?.githubRepo?.repo ||
        hooks?.githubRepos !== before?.githubRepos
      const deleted = update.docChanged ? wholeChipsDeleted(update, this.found) : null
      if (rescan) {
        this.fenced = hasGitHubContext(hooks)
          ? fencedCodeLinesOfDoc(update.state.doc)
          : NO_FENCED_LINES
        this.found = findAllChips(update.state, this.fenced)
      } else if (update.docChanged) {
        const next = refindChips(this.found, this.fenced, update)
        this.fenced = next.fenced
        this.found = next.chips
      }
      if (this.pinned) {
        const pinned = this.pinned.chip
        const kept = this.found.filter((chip) => chip.to <= pinned.from || chip.from >= pinned.to)
        kept.push(pinned)
        this.found = kept.sort((a, b) => a.from - b.from)
      }
      if (rescan || update.docChanged) this.report(update.state)
      // Another chip of the same attachment may stay, which keeps it.
      const gone = deleted ? [...deleted].filter((key) => !this.keys.has(key)) : []
      if (gone.length > 0 && hooks?.onMentionDeleted) {
        const tell = hooks.onMentionDeleted
        queueMicrotask(() => tell(gone))
      }
      if (
        rescan ||
        update.docChanged ||
        update.selectionSet ||
        hooks !== before ||
        update.startState.field(plainLinks) !== update.state.field(plainLinks)
      ) {
        this.drawn = draw(update.view, this.found, this.typing)
      }
    }
    report(state: EditorState) {
      const keys = attachmentKeys(this.found)
      if (keys.size === this.keys.size && [...keys].every((key) => this.keys.has(key))) return
      this.keys = keys
      const tell = state.facet(chipHooks)?.onMentioned
      if (tell) queueMicrotask(() => tell(keys))
    }
    pasted(update: ViewUpdate) {
      const hooks = update.state.facet(chipHooks)
      if (!hooks?.onLinkPasted || update.transactions.length !== 1) return
      const annotated = update.transactions[0]!.annotation(pastedLink)
      if (annotated) {
        const report = hooks.onLinkPasted
        queueMicrotask(() => report(annotated.from, annotated.to))
        return
      }
      update.changes.iterChanges((_fromA, _toA, fromB, _toB, inserted) => {
        const text = inserted.toString()
        const links = findLinks(text, hooks.githubRepo ?? null, hooks.githubRepos)
        if (links.length === 1 && links[0]!.from === 0 && links[0]!.to === text.length) {
          const report = hooks.onLinkPasted!
          queueMicrotask(() => report(fromB, fromB + text.length))
        }
      })
    }
    chipAt(element: HTMLElement): Chip | null {
      const pos = this.view.posAtDOM(element)
      return this.drawn.chips.find((chip) => chip.from === pos) ?? null
    }
    removeChip(chip: Chip): void {
      const range = chipRemovalRange(this.view.state.doc.toString(), chip.from, chip.to)
      if (this.hovered) {
        this.hovered = null
        this.view.state.facet(chipHooks)?.onHover?.(null, null)
      }
      this.view.dispatch({
        changes: { from: range.from, to: range.to, insert: '' },
        selection: { anchor: range.from },
        userEvent: 'delete.chip',
      })
      this.view.focus()
    }
    copySelection(event: ClipboardEvent, isCut: boolean): boolean {
      const sel = this.view.state.selection.main
      if (sel.empty || !event.clipboardData) return false
      const hooks = this.view.state.facet(chipHooks)
      const resolveQuote = hooks?.resolveQuote
      const resolveSession = hooks?.resolveSession
      const resolveModel = hooks?.resolveModel
      const resolveHost = hooks?.resolveHost
      if (!resolveQuote && !resolveSession && !resolveModel && !resolveHost) return false
      const raw = this.view.state.doc.sliceString(sel.from, sel.to)
      const matchedQuotes = resolveQuote ? findQuoteTokens(raw, resolveQuote) : []
      const matchedSessions = resolveSession ? findSessionMentionTokens(raw, resolveSession) : []
      const matchedModels = resolveModel ? findModelMentionTokens(raw, resolveModel) : []
      const matchedHosts = resolveHost ? findHostMentionTokens(raw, resolveHost) : []
      if (
        matchedQuotes.length === 0 &&
        matchedSessions.length === 0 &&
        matchedModels.length === 0 &&
        matchedHosts.length === 0
      )
        return false
      const quotes = matchedQuotes.map((item) => item.quote)
      let plain = matchedQuotes.length > 0 ? serializeComposerQuotes(raw, quotes) : raw
      if (matchedSessions.length > 0 && resolveSession) {
        plain = plain.replace(/\[\[session:([A-Za-z0-9_-]+)\]\]/g, (full, id: string) => {
          const found = resolveSession(id)
          return found ? `"${found.title}"` : full
        })
      }
      if (matchedModels.length > 0 && resolveModel) {
        plain = plain.replace(/\[\[model:([A-Za-z0-9_-]+)\]\]/g, (full, id: string) => {
          const found = resolveModel(id)
          return found ? formatModelMentionInlineMarker(found) : full
        })
      }
      if (matchedHosts.length > 0 && resolveHost) {
        plain = plain.replace(/\[\[host:([A-Za-z0-9_-]+)\]\]/g, (full, id: string) => {
          const found = resolveHost(id)
          return found ? formatHostMentionInlineMarker(found) : full
        })
      }
      event.clipboardData.setData('text/plain', plain)
      if (matchedQuotes.length > 0) {
        const encoded = encodeClipboardQuotes(raw, quotes)
        if (encoded) event.clipboardData.setData(CLIPBOARD_QUOTES_MIME, encoded)
      }
      event.preventDefault()
      if (isCut) {
        this.view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: '' },
          selection: { anchor: sel.from },
          userEvent: 'delete.cut',
        })
      }
      return true
    }
  },
  {
    decorations: (plugin) => plugin.drawn.decorations,
    eventHandlers: {
      mousedown(event) {
        const target = event.target instanceof Element ? event.target : null
        const element = target?.closest<HTMLElement>('.cm-chip')
        if (!element || event.button !== 0) return false
        const chip = this.chipAt(element)
        if (!chip) return false
        if (target?.closest('[data-chip-remove]')) {
          event.preventDefault()
          this.removeChip(chip)
          return true
        }
        const hooks = this.view.state.facet(chipHooks)
        if (!hooks?.onOpen) return false
        const part = target?.closest<HTMLElement>('[data-chip-part]')?.dataset.chipPart
        event.preventDefault()
        hooks.onOpen(chip, { element, ...(part ? { part } : {}) })
        return true
      },
      click(event) {
        const target = event.target instanceof Element ? event.target : null
        if (!target?.closest('[data-chip-remove]')) return false
        const element = target.closest<HTMLElement>('.cm-chip')
        if (!element) return false
        const chip = this.chipAt(element)
        if (!chip) return false
        event.preventDefault()
        this.removeChip(chip)
        return true
      },
      copy(event) {
        return this.copySelection(event, false)
      },
      cut(event) {
        return this.copySelection(event, true)
      },
      mouseover(event) {
        const element = (event.target as HTMLElement).closest<HTMLElement>('.cm-chip')
        if (element === this.hovered) return false
        this.hovered = element
        this.view.state.facet(chipHooks)?.onHover?.(element ? this.chipAt(element) : null, element)
        return false
      },
      mouseleave() {
        if (!this.hovered) return false
        this.hovered = null
        this.view.state.facet(chipHooks)?.onHover?.(null, null)
        return false
      },
      compositionend() {
        this.scheduleFinishPinned()
        return false
      },
    },
  },
)

/** The chips, from the context `hooks` gives; reconfigure it as the context changes. */
export function chips(): Extension {
  return [
    plainLinks,
    lastPastedLink,
    linkPasteFilter,
    stackedLeadFilter,
    linkBoundaryInputHandler,
    chipPlugin,
    EditorView.atomicRanges.of((view) => view.plugin(chipPlugin)?.drawn.atomic ?? RangeSet.empty),
  ]
}
