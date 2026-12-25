// Artifacts, as the agent host serves them to the interface.

import type { ArtifactOfficeFile } from './artifact-office-file'
import { artifactPathProblem, isHtmlPath } from './artifact-files'
import { isDiagramId } from './diagram/format'
import type { ArtifactPlace } from './artifact-links'
import type { ArtifactTypeInfo, ArtifactTypeName } from './artifact-types'

/** `art_` and a ULID: 26 characters of Crockford's base32, the first ten the creation time. */
export const ARTIFACT_ID = /^art_[0-9A-HJKMNP-TV-Z]{26}$/

/**
 * How a window names an artifact to main: its id, or for an artifact of another host the host's id
 * before it, so two hosts' artifacts never meet, even under one id.
 */
const ARTIFACT_REF = /^(?:([0-9a-f]{32}):)?(art_[0-9A-HJKMNP-TV-Z]{26})$/

export function artifactRef(hostId: string | null, id: string): string {
  return hostId === null ? id : `${hostId}:${id}`
}

/** The host and id a reference names, the host null for this computer's; null for anything else. */
export function parseArtifactRef(ref: unknown): { hostId: string | null; id: string } | null {
  const match = typeof ref === 'string' ? ARTIFACT_REF.exec(ref) : null
  return match ? { hostId: match[1] ?? null, id: match[2]! } : null
}

export const ARTIFACT_TITLE_CHARS = 120

/** The session id of an artifact the user imported, which no session created. */
export const NO_SESSION = ''

/**
 * Why an import failed: a file or the whole over the limits, more files than a version holds, a
 * folder without an `index.html`, a name no artifact file may have, HTML that is not UTF-8, or
 * what could not be read; `unavailable` when the agent host cannot take it.
 */
export type ArtifactImportFailure =
  | 'too_large'
  | 'too_many'
  | 'no_index'
  | 'bad_canvas'
  | 'bad_name'
  | 'not_utf8'
  | 'unreadable'
  | 'unavailable'

/**
 * `artifact:import`: the new artifact's id, or why the file or folder could not be imported; null
 * when the user cancelled the dialog.
 */
export type ArtifactImportResult = { id: string } | { failed: ArtifactImportFailure } | null

/** What `artifact:import` asks the user for: one HTML file, or a folder with an `index.html`. */
export type ArtifactImportKind = 'file' | 'folder'

/**
 * The viewer's frame: the page runs scripts on its own origin and may offer a download, but opens
 * no window, never moves the app's frame and cannot block on alert().
 */
export const ARTIFACT_FRAME_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-downloads'

/**
 * The web client's frames: its artifacts all load on the page's own origin, so a frame never has
 * same-origin, and the host serves them on an opaque origin besides.
 */
export const WEB_ARTIFACT_FRAME_SANDBOX = 'allow-scripts allow-forms allow-downloads'

/** Longer than `max` as JSON Schema counts length: in code points, not UTF-16 units. */
export function longer(text: string, max: number): boolean {
  if (text.length <= max) return false
  let n = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) i++
    if (++n > max) return true
  }
  return false
}

/** How long a deleted artifact stays in Recently deleted before the purge removes it. */
export const ARTIFACT_KEEP_DELETED_MS = 30 * 24 * 60 * 60 * 1000

/**
 * The `reason` in the data of an error for a version whose stored files are gone from the host,
 * which reading again cannot bring back.
 */
export const CONTENT_MISSING = 'content_missing'

export interface ArtifactSummary {
  id: string
  title: string
  project: string // the project's folder, or a scratch folder for No project
  scratch: boolean // `project` is a scratch folder, so the artifact is under No project
  sessionId: string // the session it shows under: its latest version's, else its creator
  version: number // the latest
  pages: number // two or more is a canvas
  canvas: boolean // the latest version is a canvas document, whatever its page count
  files: number // of the latest version
  size: number // of the latest version, in bytes
  createdAt: number // when the artifact was made
  updatedAt: number // when the latest version was made
  deletedAt: number | null
  editing: string[] // the sessions whose running turn changed it
  /** Where agents write it as the list was read; `artifacts.writing` tells of each move after. */
  writing?: ArtifactWritingPlace
  type: ArtifactTypeName | null // the type it was made from, shown by the type's viewer
  /**
   * The newest version its owner had open in a viewer, on any device; a card in a thread does not
   * count. Null until they open it; absent from hosts that keep no such record.
   */
  seen?: number | null
  /**
   * The file of its project a document is kept in sync with, relative to the project; null when
   * none, absent from hosts that keep no such record.
   */
  projectFile?: string | null
  /**
   * The Office file of its project the artifact was opened from; null when none, absent from
   * hosts that keep no such record.
   */
  officeFile?: ArtifactOfficeFile | null
}

/**
 * When an artifact's content was last modified: `updatedAt` when present and valid, falling back
 * to `createdAt` for legacy rows missing `updatedAt`, or `null` when neither timestamp is valid.
 */
export function artifactModifiedAt(
  artifact: Pick<ArtifactSummary, 'updatedAt' | 'createdAt'>,
): number | null {
  if (
    typeof artifact.updatedAt === 'number' &&
    Number.isFinite(artifact.updatedAt) &&
    artifact.updatedAt > 0
  ) {
    return artifact.updatedAt
  }
  if (
    typeof artifact.createdAt === 'number' &&
    Number.isFinite(artifact.createdAt) &&
    artifact.createdAt > 0
  ) {
    return artifact.createdAt
  }
  return null
}

/** Compares two artifacts newest content modification first, placing missing timestamps last. */
export function compareArtifactsByModifiedAt(
  a: Pick<ArtifactSummary, 'id' | 'updatedAt' | 'createdAt'>,
  b: Pick<ArtifactSummary, 'id' | 'updatedAt' | 'createdAt'>,
): number {
  const aAt = artifactModifiedAt(a) ?? 0
  const bAt = artifactModifiedAt(b) ?? 0
  return bAt - aAt || a.id.localeCompare(b.id)
}

/** A session using an artifact now: its running turn read it, or changed it. */
export interface ArtifactSession {
  sessionId: string
  editing: boolean // its running turn changed it; false while it only reads
  /** What it did last, which its pointer shows: read, write a file, add a page or move one. */
  doing?: ArtifactDoing
  /** Where it did it: a file, the start tag of the element it changed in that file, a canvas page. */
  focus?: ArtifactFocus
  /**
   * What its running turn wrote, which takes no direct edit of the user's until the turn ends;
   * comments are not held. Absent from hosts that hold nothing.
   */
  held?: ArtifactPiece[]
  /** Where its call is writing now, or wrote last in this turn; absent from older hosts. */
  writing?: ArtifactWriting
  /** Comment thread id this session is currently working on, when known with confidence; null when unknown. */
  activeThreadId?: string | null
  /** Active comment batch id this session is working through; null when none. */
  activeBatchId?: string | null
}

/**
 * Where an agent's write lands: the place in the artifact, null when no place could be told, and
 * the file. An agent whose arguments stream also has the text it wrote so far and the text that
 * text replaces; one whose arguments arrive whole has neither. `live` is false once the write
 * landed, failed or was refused, and the place stays until the turn ends.
 */
export interface ArtifactWriting {
  /** The tool call, so two writes of one turn tell apart. */
  call: string
  place: ArtifactPlace | null
  path: string | null
  text: string | null
  replacing: string | null
  live: boolean
  /**
   * What the place is called in the version the write starts from: a section's heading, a slide's
   * title, a frame's or a sheet's name with its range; null when it has none, absent from older hosts.
   */
  name?: string | null
}

/**
 * The version an agent's running turn is on, with `head` the latest: the next one only while a
 * write is going on, as one that landed made `head` itself.
 */
export function versionInHand(head: number, writing: ArtifactWriting | null | undefined): number {
  return writing?.live ? head + 1 : head
}

/** Where agents write an artifact now, as a card in a thread names it. */
export interface ArtifactWritingPlace {
  place: ArtifactPlace
  name: string | null
}

/**
 * A piece of an artifact a turn wrote: a canvas frame by its id and file, a document's section by
 * its slug, a slide from 1, a diagram's node on its page, or the whole artifact, as a web page is one piece and a new artifact
 * is all its turn's.
 */
export type ArtifactPiece =
  | { kind: 'frame'; id: string; file: string }
  | { kind: 'section'; slug: string }
  | { kind: 'slide'; number: number }
  | { kind: 'node'; page: string; id: string }
  | { kind: 'whole' }

export type ArtifactDoing = 'read' | 'write' | 'draw' | 'move'

export interface ArtifactFocus {
  path: string | null
  offset: number | null
  page: string | null
}

export interface VersionSummary {
  version: number
  createdAt: number
  author: string | null // a session id; null for the user
  note: string | null
  size: number
  /** Comment batch id when written while addressing a comment batch; null/absent otherwise. */
  batchId?: string | null
}

/** A file of an artifact's version: its path, its size in bytes and the type it is served with. */
export interface ArtifactFileInfo {
  path: string
  size: number
  type: string
  /** The bytes' hash, the same in every version that has the same file; absent from older hosts. */
  hash?: string
}

export interface ArtifactContent {
  title: string
  version: number
  /** The entry page's text; empty for an artifact made from a type, whose viewer is its page, and for a canvas document without one. */
  html: string
  files: ArtifactFileInfo[]
  type?: ArtifactTypeInfo | null
  /** Whether the latest version declares capabilities requiring strict offline isolation; omitted by older hosts. */
  strict?: boolean
  /** As the summary's `seen`; absent from hosts that keep no such record. */
  seen?: number | null
}

/** A card's thumbnail renders at this size, a page's viewport, before main scales it down. */
export const THUMBNAIL_WIDTH = 1280
export const THUMBNAIL_HEIGHT = 800
/** Room around a canvas's pages in its thumbnail, in thumbnail pixels. */
export const THUMBNAIL_INSET = 64
/** The most pages a canvas's thumbnail lays out. */
export const THUMBNAIL_PAGES = 500

/**
 * One piece of a version with a thumbnail of its own, beside the version's: a canvas frame by its
 * id in the canvas document, a slide from 1, a workbook's sheet from 0, or a document drawn in the light or the dark theme,
 * whole or from one of its sections down.
 */
export type ThumbnailPart =
  | { frame: string }
  | { slide: number }
  | { theme: 'light' | 'dark' }
  // A web page's HTML file, at the size its thumbnail draws the entry.
  | { file: string }
  // A workbook's sheet, from 0.
  | { sheet: number }
  // A diagram's page by its id.
  | { page: string }
  // A document's section by its slug, drawn from its heading down in one theme.
  | { section: string; theme: 'light' | 'dark' }

const FRAME_ID = /^[A-Za-z0-9_-]{1,64}$/
const MAX_SLIDE = 10_000
const MAX_SHEETS = 64
// As a link names a section.
const SECTION_SLUG = /^[\p{L}\p{N}_-]{1,120}$/u

/** A part as a client asked for it, checked; null for anything else. */
export function parseThumbnailPart(value: unknown): ThumbnailPart | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const o = value as Record<string, unknown>
  const keys = Object.keys(o)
  if (keys.length === 2 && typeof o.section === 'string' && SECTION_SLUG.test(o.section)) {
    return o.theme === 'light' || o.theme === 'dark' ? { section: o.section, theme: o.theme } : null
  }
  if (keys.length !== 1) return null
  if (typeof o.frame === 'string' && FRAME_ID.test(o.frame)) return { frame: o.frame }
  if (
    Number.isSafeInteger(o.slide) &&
    (o.slide as number) >= 1 &&
    (o.slide as number) <= MAX_SLIDE
  ) {
    return { slide: o.slide as number }
  }
  if (isDiagramId(o.page)) return { page: o.page }
  if (o.theme === 'light' || o.theme === 'dark') return { theme: o.theme }
  if (
    Number.isSafeInteger(o.sheet) &&
    (o.sheet as number) >= 0 &&
    (o.sheet as number) < MAX_SHEETS
  ) {
    return { sheet: o.sheet as number }
  }
  if (typeof o.file === 'string' && artifactPathProblem(o.file) === null && isHtmlPath(o.file)) {
    return { file: o.file }
  }
  return null
}

/** One page of a canvas laid out for its thumbnail, in canvas pixels, from the canvas's origin. */
export interface ThumbnailPage {
  group: number // the body's `data-page-group` child it is in, from 1, or 0 outside any
  index: number // its place among the pages there, from 1
  file?: string // a canvas document's page: its own HTML file
  x: number
  y: number
  width: number
  height: number
}

/** Where a canvas's pages land in its thumbnail: scaled to fit inside the inset and centred. */
export function fitThumbnail(pages: readonly ThumbnailPage[]): {
  scale: number
  x: number
  y: number
} {
  let width = 0
  let height = 0
  for (const page of pages) {
    width = Math.max(width, page.x + page.width)
    height = Math.max(height, page.y + page.height)
  }
  if (width === 0 || height === 0) return { scale: 1, x: 0, y: 0 }
  const scale = Math.min(
    (THUMBNAIL_WIDTH - 2 * THUMBNAIL_INSET) / width,
    (THUMBNAIL_HEIGHT - 2 * THUMBNAIL_INSET) / height,
  )
  return {
    scale,
    x: (THUMBNAIL_WIDTH - width * scale) / 2,
    y: (THUMBNAIL_HEIGHT - height * scale) / 2,
  }
}

/**
 * The state an `artifacts.*` request that fails with `conflict` found, as its error's data: the
 * latest version, and whether the artifact is in Recently deleted.
 */
export interface ArtifactState {
  version: number
  deleted: boolean
  /** For a write refused because someone changed what it writes: those files, since its base. */
  changed?: string[]
  /** For a direct edit refused because an agent's running turn wrote it: the sessions and pieces. */
  held?: { sessionId: string; pieces: ArtifactPiece[] }[]
}
