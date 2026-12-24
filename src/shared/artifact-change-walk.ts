// The one rule for what History walks and the dot by the version says is new, the same for every kind of artifact: which
// two versions it compares, the places it steps through and the version that last changed each,
// and where an open request lands.

import type { ArtifactChanges } from './artifact-changes'
import type { ThumbnailPart } from './artifacts'
import { ARTIFACT_ENTRY, isWebPageFile } from './artifact-files'
import {
  headingSlug,
  resolvePlace,
  type ArtifactOutline,
  type ArtifactPlace,
  type ParagraphRef,
} from './artifact-links'

/**
 * Where an open request comes from, which says where it lands: a card of the write that created
 * it, a card of an update, a link in a reply, or a list such as the Artifacts page.
 */
export type OpenSource = 'created' | 'updated' | 'link' | 'list'

export type ChangeUnit = 'frames' | 'files' | 'passages' | 'slides' | 'cells' | 'nodes'

/** How many of what changed: a document counts its passages, or its sections when none is left. */
export function changeCount(changes: ArtifactChanges): { unit: ChangeUnit; count: number } {
  switch (changes.kind) {
    case 'frames':
      return { unit: 'frames', count: changes.frames.length }
    case 'files':
      return { unit: 'files', count: changes.paths.length }
    case 'slides':
      return { unit: 'slides', count: changes.slides.length }
    case 'sections':
      return {
        unit: 'passages',
        count: changes.passages.length || changes.sections.length,
      }
    case 'ranges':
      return { unit: 'cells', count: changes.ranges.reduce((sum, r) => sum + r.cells, 0) }
    case 'nodes':
      return { unit: 'nodes', count: changes.nodes.length }
  }
}

/**
 * Normalizes a web page viewer's `file` state: null for the entry (`index.html`), missing,
 * or any non-HTML asset path; otherwise the HTML page path itself.
 */
export function normalizeWebPageFile(file: string | null | undefined): string | null {
  if (!file || file === ARTIFACT_ENTRY || !isWebPageFile(file)) return null
  return file
}

/**
 * Resolves which HTML page a web artifact should display for a version's `paths`: the requested
 * path when it is a valid HTML page present in `paths`, else `index.html` when present, else the
 * first HTML page in `paths`, else `index.html`.
 */
export function resolveWebPageFile(
  file: string | null | undefined,
  paths: ReadonlySet<string>,
): string {
  if (file && isWebPageFile(file) && paths.has(file)) return file
  if (paths.has(ARTIFACT_ENTRY)) return ARTIFACT_ENTRY
  const htmlFiles = [...paths].filter(isWebPageFile).sort((a, b) => a.localeCompare(b))
  return htmlFiles[0] ?? ARTIFACT_ENTRY
}

/**
 * Two versions History compares; `since` when it counts from one the user saw, not the one before;
 * `later`, the newest version, when the range ends before it.
 */
export interface WalkRange {
  from: number
  to: number
  since: boolean
  later: number | null
}

/** A version as far as what is new to the user needs it; `author` null when they wrote it. */
export interface AuthoredVersion {
  version: number
  author: string | null
}

/**
 * The versions someone else wrote after `seen`, the last one the user has seen: from the version
 * before the first of them to the last. The user's own versions are never new to them, so one that
 * came last is left out, and null means nothing is new. Null too until the list has the newest
 * version, as nothing says yet who wrote it.
 */
export function unseenRange(
  versions: readonly AuthoredVersion[] | null,
  seen: number,
  head: number,
): { from: number; to: number } | null {
  if (!versions?.some((v) => v.version === head)) return null
  const others = versions
    .filter((v) => v.version > seen && v.version <= head && v.author !== null)
    .map((v) => v.version)
  if (others.length === 0) return null
  return { from: Math.max(1, Math.min(...others) - 1), to: Math.max(...others) }
}

/**
 * The version to count what is new from when a version arrives while viewing: the last one the user
 * had looked at. Versions that arrive before they look count together.
 */
export function arrivedAfter(pending: number | null, looked: boolean, lastHead: number): number {
  return pending !== null && !looked ? pending : lastHead
}

export interface WalkInput {
  /** The newest version. */
  head: number | null
  versions: readonly AuthoredVersion[] | null
  /** The newest version when the viewer opened this artifact. */
  openedAt: number | null
  /**
   * The version the user had seen when the viewer opened it: null when never, undefined when the
   * host keeps no record.
   */
  seenAtOpen: number | null | undefined
  /** Where the request that opened it came from; null when none did, as a list opens it. */
  source: OpenSource | null
  /** The versions a card that opened the viewer said changed, as it compared them. */
  asked: { from: number; to: number } | null
  /** The version the user had seen before the ones that arrived while the viewer was open. */
  arrivedSince: number | null
}

/**
 * What is new to the user: the versions that arrived while viewing; else what the card that opened it
 * compared, which may end before the newest version; else what came since the version the user
 * last saw. The user's own versions count in none of them.
 */
export function walkRange(input: WalkInput): WalkRange | null {
  const { head, versions, asked, arrivedSince, seenAtOpen, openedAt, source } = input
  if (head === null) return null
  const range = (found: { from: number; to: number } | null): WalkRange | null =>
    found && found.from >= 1 && found.from < found.to && found.to <= head
      ? { ...found, since: found.to - found.from >= 2, later: found.to < head ? head : null }
      : null
  const arrived = arrivedSince === null ? null : range(unseenRange(versions, arrivedSince, head))
  if (arrived) return arrived
  if (asked) return range(asked)
  if (arrivedSince === null && source !== 'created' && source !== 'updated') {
    const known = seenAtOpen != null && openedAt === head
    const missed = known ? range(unseenRange(versions, seenAtOpen, head)) : null
    if (missed) return missed
  }
  return null
}

/**
 * What the newest version changed, which the contents still filter by and History walks when
 * nothing is new; null when the user wrote it.
 */
export function lastRange(
  versions: readonly AuthoredVersion[] | null,
  head: number | null,
): WalkRange | null {
  const found = head === null || head < 2 ? null : unseenRange(versions, head - 1, head)
  return found && { ...found, since: false, later: null }
}

/**
 * The version the user had seen when an artifact opens: the one its host recorded, unless this
 * device still keeps the version its dot counts from, which stays until the user has looked.
 */
export function seenAtOpening(
  recorded: number | null | undefined,
  dotSince: number,
): number | null | undefined {
  return dotSince > 0 && (recorded == null || dotSince < recorded) ? dotSince : recorded
}

/** A changed place History steps to; `key` names it across versions. */
export type WalkPlace =
  | { kind: 'frame'; key: string; id: string; name: string }
  | {
      kind: 'passage'
      key: string
      section: string | null
      at: number
      /** Its paragraph in its section, which finds it in a later version. */
      paragraph?: ParagraphRef
    }
  | { kind: 'slide'; key: string; number: number; title: string | null }
  | { kind: 'file'; key: string; path: string }
  | { kind: 'range'; key: string; sheet: string; index: number; range: string; cells: number }
  | {
      kind: 'node'
      key: string
      page: string
      id: string
      name: string
      /** A node that is gone, whose page is all there is to show. */
      removed: boolean
    }

function isValidWalkPlace(place: WalkPlace): boolean {
  return place.kind !== 'file' || isWebPageFile(place.path)
}

function isValidArtifactPlace(place: ArtifactPlace): boolean {
  return place.kind !== 'file' || isWebPageFile(place.path)
}

/**
 * Whether `changes` has anything to report, even when no HTML page place can
 * be stepped to (for example when only PNG, CSS, or JS assets changed).
 */
export function hasWalkChanges(changes: ArtifactChanges): boolean {
  switch (changes.kind) {
    case 'frames':
      return changes.frames.length > 0
    case 'slides':
      return changes.slides.length > 0
    case 'sections':
      return changes.passages.length > 0
    case 'ranges':
      return changes.ranges.length > 0
    case 'nodes':
      return changes.nodes.length > 0
    case 'files':
      return changes.paths.length > 0
  }
}

/**
 * The places in the order the pill walks them; a web page's HTML files one by one, its other files
 * only counted.
 */
export function walkPlaces(changes: ArtifactChanges): WalkPlace[] {
  switch (changes.kind) {
    case 'frames':
      return changes.frames.map((f) => ({ kind: 'frame', key: f.id, id: f.id, name: f.name }))
    case 'slides':
      return changes.slides.map((s) => ({
        kind: 'slide',
        key: `${s.number}`,
        number: s.number,
        title: s.title,
      }))
    case 'sections':
      return changes.passages.map((p) => ({
        kind: 'passage',
        key: `${p.from}`,
        section: p.section,
        at: p.from,
        ...(p.paragraph ? { paragraph: p.paragraph } : {}),
      }))
    case 'ranges':
      return changes.ranges.map((r) => ({
        kind: 'range',
        key: rangeKey(r.sheet, r.range),
        sheet: r.sheet,
        index: r.index,
        range: r.range,
        cells: r.cells,
      }))
    case 'nodes':
      return changes.nodes.map((n) => ({
        kind: 'node',
        key: nodeKey(n.page, n.id),
        page: n.page,
        id: n.id,
        name: n.name,
        removed: n.change === 'removed',
      }))
    case 'files':
      return changes.paths.filter(isWebPageFile).map((path) => ({
        kind: 'file',
        key: path,
        path,
      }))
  }
}

/**
 * What an update card draws of the version it shows: the place it lands on, its first changed
 * frame, slide, page file or document section, the last in the card's theme. Null for the whole
 * version, as a passage before the first heading draws it.
 */
export function cardPart(changes: ArtifactChanges, theme: 'light' | 'dark'): ThumbnailPart | null {
  const first = walkPlaces(changes)[0]
  if (!first) return null
  switch (first.kind) {
    case 'frame':
      return { frame: first.id }
    case 'slide':
      return { slide: first.number }
    case 'file':
      return isWebPageFile(first.path) ? { file: first.path } : null
    case 'passage':
      return first.section === null ? null : { section: first.section, theme }
    case 'range':
      return { sheet: first.index }
    case 'node':
      return { page: first.page }
  }
}

/** The key a diagram's node goes by in a walk and its marks; no id holds a slash. */
export function nodeKey(page: string, id: string): string {
  return `${page}/${id}`
}

/** The key a workbook's range goes by in a walk and its marks. */
export function rangeKey(sheet: string, range: string): string {
  return `${sheet}!${range}`
}

/** Whether the arrows step through the places: two or more, and pages when they are files. */
export function walks(places: readonly WalkPlace[]): boolean {
  return places.length > 1 && places.every(isValidWalkPlace)
}

/** What carries a version mark: a frame, a document's section, a slide or a file. */
export function markKeys(changes: ArtifactChanges): string[] {
  switch (changes.kind) {
    case 'frames':
      return changes.frames.map((f) => f.id)
    case 'slides':
      return changes.slides.map((s) => `${s.number}`)
    case 'sections':
      return changes.sections.flatMap((s) => (s.slug === null ? [] : [s.slug]))
    case 'files':
      return changes.paths
    case 'ranges':
      return changes.ranges.map((r) => rangeKey(r.sheet, r.range))
    case 'nodes':
      return changes.nodes.map((n) => nodeKey(n.page, n.id))
  }
}

/**
 * The version that last changed each place in a range, from what each step of it changed, oldest
 * first: `steps[i]` is what version `to - steps.length + i + 1` changed against the one before.
 * A place no step names, as when a step could not be compared, takes the range's last version.
 */
export function markVersions(
  range: { to: number },
  total: ArtifactChanges,
  steps: readonly (ArtifactChanges | null)[] | null,
): Map<string, number> {
  const marks = new Map<string, number>()
  const keys = markKeys(total)
  if (steps) {
    const first = range.to - steps.length + 1
    steps.forEach((step, i) => {
      if (!step || step.kind !== total.kind) return
      for (const key of markKeys(step)) marks.set(key, first + i)
    })
  }
  const out = new Map<string, number>()
  for (const key of keys) out.set(key, marks.get(key) ?? range.to)
  return out
}

/** Where the walk starts: at the place asked for when it is among the changes, else the first. */
export function startAt(places: readonly WalkPlace[], key: string | null): number {
  const at = key === null ? -1 : places.findIndex((p) => p.key === key)
  return Math.max(0, at)
}

/**
 * The next place, round from the last to the first and back; from none yet (`at` null), the first
 * going on and the last going back.
 */
export function stepFrom(at: number | null, count: number, direction: 1 | -1): number {
  if (count === 0) return 0
  if (at === null) return direction > 0 ? 0 : count - 1
  return (at + direction + count) % count
}

/** What a kind marks: the two versions, what changed, and the version that last changed each place. */
export interface SheetWalk {
  from: number
  to: number
  changes: ArtifactChanges
  marks: ReadonlyMap<string, number>
  /** Whether they are marked: until the user has seen them, and while the history is open. */
  marking: boolean
}

/** Where a place lies, as the kind that shows it is asked for it. */
export interface AskedPlace {
  /** A canvas page, a canvas document's canvas by its id, or a diagram's page. */
  page?: string
  /** A diagram's node, on `page`. */
  node?: string
  frame?: string
  slide?: number
  /** A slide's title's slug, which finds it in a version where it moved. */
  slug?: string
  /**
   * A document's section, by its slug, or a block of it, by where it starts, or by its paragraph
   * in the section, which finds it in a version where it moved.
   */
  section?: string
  paragraph?: ParagraphRef
  at?: number
  /** A web page's HTML file. */
  file?: string
  /** A workbook's sheet by its name, and cells on it such as `B4:D6`. */
  sheet?: string
  range?: string
  /** The start of the version: the first canvas page, the entry file, the top, the first slide. */
  start?: true
}

/** A place a kind is asked to bring into view, once per `seq`. */
export interface PlaceAsk extends AskedPlace {
  seq: number
  /** Flash it once there. */
  flash: boolean
  /** Open a canvas frame at reading size rather than bring it into view. */
  open: boolean
}

/**
 * Where a changed place lies in the newest version: as compared when the range ends there, else by
 * what outlasts a version, a passage by its section and a slide by its title too.
 */
export function placeOf(place: WalkPlace, current: boolean): AskedPlace {
  switch (place.kind) {
    case 'frame':
      return { frame: place.id }
    case 'slide':
      return current || place.title === null
        ? { slide: place.number }
        : { slide: place.number, slug: headingSlug(place.title) }
    case 'passage':
      if (current) return { at: place.at }
      if (place.section === null) return { start: true }
      return place.paragraph
        ? { section: place.section, paragraph: place.paragraph }
        : { section: place.section }
    case 'file':
      return isWebPageFile(place.path) ? { file: place.path } : { start: true }
    case 'range':
      return { sheet: place.sheet, range: place.range }
    case 'node':
      return { page: place.page, node: place.id }
  }
}

/** Where a place a link or a card names lies. */
export function askedPlaceOf(place: ArtifactPlace): AskedPlace {
  switch (place.kind) {
    case 'page':
      return { page: place.id }
    case 'frame':
      return { frame: place.id }
    case 'slide':
      return place.slug === null
        ? { slide: place.number }
        : { slide: place.number, slug: place.slug }
    case 'section':
      return place.paragraph
        ? { section: place.slug, paragraph: place.paragraph }
        : { section: place.slug }
    case 'file':
      return isWebPageFile(place.path) ? { file: place.path } : { start: true }
    case 'range':
      return { sheet: place.sheet, range: place.range }
    case 'node':
      return { page: place.page, node: place.id }
  }
}

/** The key a place the walk holds goes by, for a place a link or a card names. */
export function placeKey(place: ArtifactPlace): string {
  switch (place.kind) {
    case 'page':
    case 'frame':
      return place.id
    case 'slide':
      return `${place.number}`
    case 'section':
      return place.slug
    case 'file':
      return place.path
    case 'range':
      return rangeKey(place.sheet, place.range)
    case 'node':
      return nodeKey(place.page, place.id)
  }
}

export interface LandingInput {
  /** Where the request came from; null when the viewer opened with none, as a list opens it. */
  source: OpenSource | null
  /** The place the request names. */
  place: ArtifactPlace | null
  /** What History walks. */
  places: readonly WalkPlace[]
  range: WalkRange | null
  /** The range is a version that arrived while viewing. */
  arrived: boolean
  /** Where this device last left the artifact. */
  kept: ArtifactPlace | null
}

/** Where a request lands: the start, a place it names or this device kept, or a change. */
export type Landing =
  | { kind: 'start' }
  | { kind: 'place'; place: ArtifactPlace; index: number }
  | { kind: 'change'; index: number }

/**
 * Where an open request lands, by the one rule every entry follows: on the place it names; on the
 * start for a creation; on the first change of an update card's range, else the start; opened
 * from a list, on the first change since the user last saw it, else where this device left it. A
 * version that arrives while viewing moves nothing. Non-HTML file targets fall back to the start.
 */
export function landingOf(input: LandingInput): Landing | null {
  const { source, place, places, range } = input
  if (place) {
    if (!isValidArtifactPlace(place)) return { kind: 'start' }
    const key = placeKey(place)
    return {
      kind: 'place',
      place,
      index: places.findIndex((p) => isValidWalkPlace(p) && p.key === key),
    }
  }
  if (input.arrived) return null
  if (source === 'created') return { kind: 'start' }
  const first = places.findIndex(isValidWalkPlace)
  // A link says where to look, not that something is new, so what is new keeps its dot.
  if (source === 'link') return null
  if (range && first >= 0) return { kind: 'change', index: first }
  if (source === 'updated') return { kind: 'start' }
  if (!input.kept) return null
  if (!isValidArtifactPlace(input.kept)) return { kind: 'start' }
  return { kind: 'place', place: input.kept, index: -1 }
}

/**
 * Where a link lands in a version: a slide found by its title's slug, nearest its number when
 * several match, so a link still finds its slide after slides move; by number when it has no slug,
 * none matches, or the version could not be read. Other places land as written.
 */
export function landingPlace(
  place: ArtifactPlace,
  outline: ArtifactOutline | null | undefined,
): ArtifactPlace {
  if (place.kind !== 'slide' || !outline) return place
  const found = resolvePlace(place, outline)
  return found?.kind === 'slide' ? { ...place, number: found.number } : place
}

/**
 * The pages all of whose frames changed, by id: one is marked itself, in place of each of its
 * frames.
 */
export function whollyChanged(
  frames: readonly { id: string; canvas: string }[],
  changed: ReadonlySet<string>,
): Set<string> {
  const whole = new Set(frames.map((frame) => frame.canvas))
  for (const frame of frames) if (!changed.has(frame.id)) whole.delete(frame.canvas)
  return whole
}
