// Documents saved into their project as Markdown files: `<name>.md` with its pictures under a
// document-scoped folder inside `images/` beside it. A file kept in sync is written again with
// every new version of its artifact; which artifact keeps which file is kept on the host in
// `state/artifact-project-files.json`. Artifacts opened from an Office file of their project keep
// a link to it there too, and are saved back to it in its own format.

import path from 'node:path'
import { rewriteMarkdownImages } from '@shared/artifact-document'
import {
  OFFICE_FORMATS,
  OFFICE_TYPES,
  officeFileProblem,
  parseOfficeLosses,
  type ArtifactOfficeFile,
  type OfficeLoss,
  type OfficeFormat,
} from '@shared/artifact-office-file'
import {
  documentFileName,
  normalizeProjectFile,
  projectFileProblem,
} from '@shared/artifact-project-file'
import { IMAGES_FOLDER } from '@shared/artifact-types'
import { HostError } from '../errors'
import { t } from '../i18n'
import { JsonFile, type LogFn } from '../storage'
import type { FoundVersion } from './store'

export interface SyncedFile {
  /** Relative to the artifact's project, `/`-separated. */
  path: string
  /** When syncing started. */
  at: number
  /** Folder under the Markdown file's parent holding its pictures, e.g. `images/plan`. */
  imagesDir?: string
}

/** How a CSV file was written, so saving it back changes only its cells. */
export interface CsvShape {
  bom: boolean
  crlf: boolean
}

/** A file as it was on disk, to tell whether something else wrote it since. */
export interface FileStamp {
  /** Modified time in milliseconds. */
  mtime: number
  size: number
}

/** The Office file of its project an artifact was opened from. */
export interface OfficeLink extends ArtifactOfficeFile {
  /**
   * What of the file was not read in, for which it is never written over; empty when all of it
   * was, and absent from links made before it was counted.
   */
  lost?: OfficeLoss[]
  /** When it was opened. */
  at: number
  /** For a CSV file. */
  csv?: CsvShape
  /**
   * What the file hides and protects was kept or counted; absent from links made before it was,
   * whose sheet would show it all.
   */
  hides?: true
  /**
   * The file when it was opened or Kettu last wrote it; absent from links made before it was
   * kept, whose next save writes without asking.
   */
  stamp?: FileStamp
}

export interface ProjectFilesData {
  version: 1
  /** By artifact id. */
  synced: Record<string, SyncedFile>
  /** By artifact id; absent from files written before Office files were opened. */
  office?: Record<string, OfficeLink>
}

/** Where a document is saved when the user or the setting gives no folder of its own. */
export const DOCUMENTS_FOLDER = 'docs'
/** The most names tried for a new document's file before giving up. */
const FREE_NAMES = 50
const ARTIFACT_ID = /^art_[0-9A-HJKMNP-TV-Z]{26}$/
const IMAGES_FOLDER_MAX_CHARS = 64
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

function isNotFound(error: unknown): boolean {
  if (error instanceof HostError) return error.code === 'not_found'
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `name.md` as `name 2.md` and on, for the n-th try at a free name. */
function nthName(file: string, n: number): string {
  return n === 1 ? file : `${file.slice(0, -3)} ${n}.md`
}

function parentFolderOf(file: string): string {
  return file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : ''
}

/** Stable, URL- and filesystem-safe folder name derived from a Markdown file's stem. */
function imageFolderName(file: string): string {
  const base = file.includes('/') ? file.slice(file.lastIndexOf('/') + 1) : file
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  const cleaned = stem
    .replace(/[\s<>:"/\\|?*%#()[\]\p{Cc}]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
  const capped = Array.from(cleaned)
    .slice(0, IMAGES_FOLDER_MAX_CHARS)
    .join('')
    .replace(/[.-]+$/, '')
  if (
    capped === '' ||
    capped === '.' ||
    capped === '..' ||
    capped.toLowerCase() === '.git' ||
    WINDOWS_RESERVED.test(capped)
  ) {
    return 'document'
  }
  return capped
}

function normalizeImagesDir(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 256 ||
    value.includes('\0')
  ) {
    return null
  }
  if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value)) return null
  const segments = value.split(/[\\/]/).filter((s) => s !== '' && s !== '.')
  if (segments.length !== 2 || segments[0] !== 'images') return null
  const dir = segments[1]!
  if (dir === '..' || dir.toLowerCase() === '.git') return null
  return `${IMAGES_FOLDER}${dir}`
}

function mappedPicturePath(imagesDir: string, picturePath: string): string {
  const rest = picturePath.startsWith(IMAGES_FOLDER)
    ? picturePath.slice(IMAGES_FOLDER.length)
    : picturePath
  return `${imagesDir}/${rest}`
}

function reservationKey(project: string, folder: string, imagesDir: string): string {
  return `${project}\0${folder.toLowerCase()}\0${imagesDir.toLowerCase()}`
}

const isTime = (at: unknown): at is number =>
  typeof at === 'number' && Number.isSafeInteger(at) && at >= 0

const isStamp = (value: unknown): value is FileStamp =>
  isRecord(value) &&
  typeof value.mtime === 'number' &&
  Number.isFinite(value.mtime) &&
  value.mtime >= 0 &&
  isTime(value.size)

/** Whether the file on disk is still the one Kettu last saw; a gone file counts as changed. */
export function sameStamp(kept: FileStamp, now: FileStamp | null): boolean {
  return now !== null && now.size === kept.size && now.mtime === kept.mtime
}

export function parseProjectFilesData(data: Record<string, unknown>): ProjectFilesData | string {
  if (!isRecord(data.synced)) return '"synced" must be an object'
  const synced: Record<string, SyncedFile> = {}
  for (const [id, value] of Object.entries(data.synced)) {
    if (!ARTIFACT_ID.test(id) || !isRecord(value)) continue
    const { path: file, at } = value
    if (typeof file !== 'string' || projectFileProblem(file) !== null) continue
    if (!isTime(at)) continue
    const imagesDir = normalizeImagesDir(value.imagesDir)
    synced[id] = {
      path: normalizeProjectFile(file),
      at,
      ...(imagesDir ? { imagesDir } : {}),
    }
  }
  const office: Record<string, OfficeLink> = {}
  for (const [id, value] of Object.entries(isRecord(data.office) ? data.office : {})) {
    if (!ARTIFACT_ID.test(id) || !isRecord(value)) continue
    const { path: file, format, at, sync, ask, csv, stamp, stopped } = value
    const lost = parseOfficeLosses(value.lost)
    if (typeof file !== 'string' || officeFileProblem(file) !== null) continue
    if (!(OFFICE_FORMATS as readonly unknown[]).includes(format) || !isTime(at)) continue
    if (typeof sync !== 'boolean' || typeof ask !== 'boolean') continue
    office[id] = {
      path: normalizeProjectFile(file),
      format: format as OfficeFormat,
      at,
      sync,
      ask,
      ...(isRecord(csv) && { csv: { bom: csv.bom === true, crlf: csv.crlf === true } }),
      ...(isStamp(stamp) && { stamp: { mtime: stamp.mtime, size: stamp.size } }),
      ...(stopped === 'changed' && !sync && { stopped }),
      ...(lost && { lost }),
      ...(value.hides === true && { hides: true }),
    }
  }
  return { version: 1, synced, office }
}

/**
 * A CSV export, which starts with a BOM and ends its lines with CRLF, written as the file it came
 * from was.
 */
export function csvAs(bytes: Uint8Array, shape: CsvShape): Uint8Array {
  let text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
  if (!shape.crlf) text = text.replace(/\r\n/g, '\n')
  const body = new TextEncoder().encode(text)
  if (shape.bom) return body
  return body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf ? body.subarray(3) : body
}

/** How a CSV file is written, from its bytes. */
export function csvShapeOf(bytes: Uint8Array): CsvShape {
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const lf = bytes.indexOf(0x0a)
  return { bom, crlf: lf > 0 && bytes[lf - 1] === 0x0d }
}

export interface ProjectFilesDeps {
  userDataPath: string
  log: LogFn
  /** The latest version without `version`; throws when the artifact is gone. */
  read(id: string, version?: number): Promise<FoundVersion>
  /** The version's Markdown and its pictures under their artifact paths, as an export makes them. */
  markdown(found: FoundVersion): Promise<{ path: string; bytes: Uint8Array }[]>
  /**
   * The version as one file in `format`; a CSV of its first sheet, written as `file`, the one on
   * disk, writes what is the same.
   */
  office(found: FoundVersion, format: OfficeFormat, file: Uint8Array | null): Promise<Uint8Array>
  /**
   * Writes a file of the project at `project`, a path relative to it, making the folders above it,
   * and refuses one that leads out of the project; `replace` overwrites, else a file there is
   * `conflict`. When `expectedStamp` is passed, replacement must still match that file state or
   * fail with `conflict`. Returns the stamp of the file actually written.
   */
  write(
    project: string,
    relative: string,
    bytes: Uint8Array,
    replace: boolean,
    expectedStamp?: FileStamp,
  ): Promise<FileStamp>
  /** The file at `relative` in the project at `project` as it is on disk; null when it is gone. */
  stamp(project: string, relative: string): Promise<FileStamp | null>
  /** The file at `relative` in the project at `project`; throws when it does not read. */
  bytes(project: string, relative: string): Promise<Uint8Array>
  /**
   * What of a file named `relative` opening it as an artifact leaves out, `before` for one opened
   * before what a sheet hides was kept; throws when it is no such file.
   */
  lost(relative: string, bytes: Uint8Array, before: boolean): Promise<OfficeLoss[]>
  /** Whether `project` is a scratch folder, which has no project to save into. */
  scratch(project: string): boolean
  /** Which file an artifact keeps in sync changed. */
  changed(): void
  /**
   * Syncing an Office file stopped on its own, since the file changed outside Kettu or holds more
   * than was read in.
   */
  syncStopped?(id: string, file: string, reason: 'changed' | 'incomplete'): void
  now?: () => number
}

interface SyncCursor {
  path: string
  synced: number
  notified: number
}

interface EnablingSync {
  count: number
  maxVersion: number
}

export class ArtifactProjectFiles {
  private readonly file: JsonFile<ProjectFilesData>
  private data: ProjectFilesData = { version: 1, synced: {}, office: {} }
  readonly ready: Promise<void>
  /** The writes of each artifact in turn, so an older version never lands after a newer one. */
  private readonly writing = new Map<string, Promise<void>>()
  /** Highest synced and notified versions per artifact, keeping synced files monotonic. */
  private readonly docCursor = new Map<string, SyncCursor>()
  private readonly officeCursor = new Map<string, SyncCursor>()
  /** Highest version notified while an initial sync-enabling save is in flight. */
  private readonly docEnabling = new Map<string, EnablingSync>()
  private readonly officeEnabling = new Map<string, EnablingSync>()
  /** Document image folders reserved by saves currently in flight. */
  private readonly reservedImages = new Map<string, string>()
  /** Monotonic per-artifact counter incremented by stop() to cancel pre-stop sync writes. */
  private readonly stopGeneration = new Map<string, number>()

  constructor(private readonly deps: ProjectFilesDeps) {
    this.file = new JsonFile<ProjectFilesData>({
      file: path.join(deps.userDataPath, 'state', 'artifact-project-files.json'),
      version: 1,
      migrations: {},
      parse: parseProjectFilesData,
      empty: () => ({ version: 1, synced: {} }),
      log: deps.log,
      debounceMs: 500,
    })
    this.ready = this.file.load().then(
      (data) => {
        this.data = data
      },
      () => undefined,
    )
  }

  /** The file the artifact keeps in sync, relative to its project; null when none. */
  async synced(id: string): Promise<string | null> {
    await this.ready
    return this.data.synced[id]?.path ?? null
  }

  /** Every artifact's synced file, by artifact id. */
  async all(): Promise<ReadonlyMap<string, string>> {
    await this.ready
    return new Map(Object.entries(this.data.synced).map(([id, kept]) => [id, kept.path]))
  }

  /** Every artifact's Office file, by artifact id. */
  async allOffice(): Promise<ReadonlyMap<string, ArtifactOfficeFile>> {
    await this.ready
    return new Map(
      Object.entries(this.data.office ?? {}).map(([id, link]) => [id, officeFileOf(link)]),
    )
  }

  /** The Office file the artifact was opened from; null when none. */
  async office(id: string): Promise<ArtifactOfficeFile | null> {
    await this.ready
    const link = this.data.office?.[id]
    return link ? officeFileOf(link) : null
  }

  /**
   * Links an artifact just made from the Office file at `file` of its project to it. Saving back
   * asks first; with `sync`, every later version is written to it. A file `lost` says was not all
   * read in is never written.
   */
  async link(
    id: string,
    file: string,
    sync: boolean,
    stamp: FileStamp | null,
    csv?: CsvShape,
    lost: OfficeLoss[] = [],
  ): Promise<void> {
    const problem = officeFileProblem(file)
    if (problem) throw new HostError('invalid_params', `path ${problem}`)
    const path = normalizeProjectFile(file)
    const format = path.slice(path.lastIndexOf('.') + 1).toLowerCase() as OfficeFormat
    this.officeCursor.delete(id)
    await this.setOffice(id, {
      path,
      format,
      at: (this.deps.now ?? Date.now)(),
      sync: sync && lost.length === 0,
      ask: true,
      lost,
      hides: true,
      ...(format === 'csv' && csv && { csv }),
      ...(stamp && { stamp }),
    })
  }

  /**
   * Writes `version` to the Office file the artifact was opened from, in that file's format, and
   * takes on `sync` and `ask` where given. A file changed outside Kettu since it was opened or
   * last written is `conflict`, and left as it is, unless `replace`. Returns the path written.
   */
  async saveBack(input: {
    id: string
    version: number
    sync?: boolean
    ask?: boolean
    replace?: boolean
  }): Promise<string> {
    const gen = this.generationOf(input.id)
    await this.ready
    const link = this.data.office?.[input.id]
    if (!link) throw new HostError('invalid_params', 'The artifact was not opened from a file')
    const found = await this.deps.read(input.id, input.version)
    const enabling = input.sync === true || (input.sync === undefined && link.sync)
    if (enabling) this.beginEnabling(this.officeEnabling, input.id, found.version.version)
    let pending = 0
    let syncedAfter = false
    let writtenPath = link.path
    let writtenVersion = found.version.version
    try {
      await this.queue(input.id, async () => {
        const current = this.data.office?.[input.id]
        if (!current) {
          throw new HostError('invalid_params', 'The artifact was not opened from a file')
        }
        const stoppedBefore = this.generationOf(input.id) !== gen
        const willSync = stoppedBefore ? false : (input.sync ?? current.sync)
        const existingCursor = this.officeCursor.get(input.id)
        const superseded =
          willSync &&
          current.sync &&
          existingCursor !== undefined &&
          existingCursor.path === current.path &&
          found.version.version < existingCursor.synced
        if (superseded) {
          if (found.type?.name !== OFFICE_TYPES[current.format]) {
            throw new HostError(
              'invalid_params',
              `Only a ${OFFICE_TYPES[current.format]} is saved as .${current.format}`,
            )
          }
          await this.refuseIncomplete(input.id, current, found.artifact.project)
          writtenVersion = existingCursor.synced
        } else {
          await this.writeOffice(input.id, found, input.replace === true)
          writtenVersion = found.version.version
        }
        const now = this.data.office?.[input.id] ?? current
        writtenPath = now.path
        const stopped = this.generationOf(input.id) !== gen
        const next: OfficeLink = {
          ...now,
          sync: stopped ? false : (input.sync ?? now.sync),
          ask: input.ask ?? now.ask,
        }
        if (next.sync) delete next.stopped
        if (next.sync !== now.sync || next.ask !== now.ask || next.stopped !== now.stopped) {
          await this.setOffice(input.id, next)
        }
        syncedAfter = next.sync
        if (next.sync) {
          const cursor = this.cursorFor(this.officeCursor, input.id, next.path)
          cursor.synced = Math.max(cursor.synced, writtenVersion)
          cursor.notified = Math.max(cursor.notified, writtenVersion)
        } else {
          this.officeCursor.delete(input.id)
        }
      })
    } finally {
      if (enabling) pending = this.endEnabling(this.officeEnabling, input.id)
    }
    if (syncedAfter && this.generationOf(input.id) === gen) {
      await this.catchUpOffice(input.id, writtenPath, writtenVersion, pending, gen)
    }
    return writtenPath
  }

  /**
   * Writes `version` of a document into its project at `file`, with its pictures isolated under
   * `images/`, and with `sync` keeps that file in step with every later version. Returns the path
   * written.
   */
  async save(input: {
    id: string
    version: number
    file: string
    sync: boolean
    replace: boolean
  }): Promise<string> {
    const problem = projectFileProblem(input.file)
    if (problem) throw new HostError('invalid_params', `path ${problem}`)
    const file = normalizeProjectFile(input.file)
    const gen = this.generationOf(input.id)
    await this.ready
    const found = await this.document(input.id, input.version)
    if (input.sync) this.beginEnabling(this.docEnabling, input.id, found.version.version)
    let pending = 0
    try {
      await this.queue(input.id, async () => {
        const existing = this.data.synced[input.id]
        const knownImagesDir = existing?.path === file ? existing.imagesDir : undefined
        const imagesDir = await this.writeVersion(found, file, input.replace, {
          knownImagesDir,
          allowExistingImages: input.replace,
        })
        if (input.sync && this.generationOf(input.id) === gen) {
          await this.keep(input.id, file, imagesDir)
          const cursor = this.cursorFor(this.docCursor, input.id, file)
          cursor.synced = Math.max(cursor.synced, found.version.version)
          cursor.notified = Math.max(cursor.notified, found.version.version)
        } else {
          await this.keep(input.id, null)
          this.docCursor.delete(input.id)
        }
      })
    } finally {
      if (input.sync) pending = this.endEnabling(this.docEnabling, input.id)
    }
    if (input.sync && this.generationOf(input.id) === gen) {
      await this.catchUpDocument(input.id, file, found.version.version, pending, gen)
    }
    return file
  }

  /**
   * Saves a new document into `folder` of its project under a name of its own, never over a file
   * there, and keeps it in sync. Returns the path written; null for one in a scratch folder.
   */
  async saveNew(id: string, folder = DOCUMENTS_FOLDER): Promise<string | null> {
    const gen = this.generationOf(id)
    await this.ready
    const latest = await this.deps.read(id)
    if (this.deps.scratch(latest.artifact.project)) return null
    const found = await this.document(id, latest.version.version)
    const first = documentFileName(found.artifact.title, folder)
    this.beginEnabling(this.docEnabling, id, found.version.version)
    let savedFile: string | null = null
    let pending: number
    try {
      for (let n = 1; n <= FREE_NAMES; n++) {
        const file = nthName(first, n)
        try {
          await this.queue(id, async () => {
            const imagesDir = await this.writeVersion(found, file, false)
            if (this.generationOf(id) === gen) {
              await this.keep(id, file, imagesDir)
              const cursor = this.cursorFor(this.docCursor, id, file)
              cursor.synced = Math.max(cursor.synced, found.version.version)
              cursor.notified = Math.max(cursor.notified, found.version.version)
            }
          })
        } catch (error) {
          if (error instanceof HostError && error.code === 'conflict') continue
          throw error
        }
        savedFile = file
        break
      }
    } finally {
      pending = this.endEnabling(this.docEnabling, id)
    }
    if (savedFile === null) {
      throw new HostError('conflict', `No free name for ${first} in the project`)
    }
    if (this.generationOf(id) === gen) {
      await this.catchUpDocument(id, savedFile, found.version.version, pending, gen)
    }
    return savedFile
  }

  /** Stops writing the artifact's file; the file stays in the project, and an Office one linked. */
  async stop(id: string): Promise<void> {
    this.stopGeneration.set(id, this.generationOf(id) + 1)
    await this.ready
    await this.queue(id, async () => {
      this.docCursor.delete(id)
      this.officeCursor.delete(id)
      await this.keep(id, null)
      const link = this.data.office?.[id]
      if (link?.sync) await this.setOffice(id, { ...link, sync: false })
      else if (link?.stopped) {
        const next = { ...link }
        delete next.stopped
        await this.setOffice(id, next)
      }
    })
  }

  /**
   * A new version of the artifact: written to the file it keeps in sync, if any. A failure is
   * logged and syncing goes on with the next version. Out-of-order notifications for older
   * versions are ignored so synced files advance monotonically.
   */
  versioned(id: string, version: number): Promise<void> {
    const gen = this.generationOf(id)
    const docPending = this.docEnabling.get(id)
    if (docPending && version > docPending.maxVersion) docPending.maxVersion = version
    const officePending = this.officeEnabling.get(id)
    if (officePending && version > officePending.maxVersion) officePending.maxVersion = version
    return this.ready.then(async () => {
      if (this.generationOf(id) !== gen) return
      const tasks: Promise<void>[] = []
      const link = this.data.office?.[id]
      if (link?.sync) {
        tasks.push(this.syncOfficeVersion(id, link.path, version, gen))
      }
      const kept = this.data.synced[id]
      if (kept) {
        tasks.push(this.syncDocumentVersion(id, kept.path, version, gen))
      }
      if (tasks.length === 1) return tasks[0]
      if (tasks.length > 1) await Promise.all(tasks)
    })
  }

  /** Waits for the writes in flight. */
  async flush(): Promise<void> {
    while (this.writing.size > 0) {
      await Promise.allSettled([...this.writing.values()])
    }
    await this.file.flush()
  }

  private generationOf(id: string): number {
    return this.stopGeneration.get(id) ?? 0
  }

  private beginEnabling(map: Map<string, EnablingSync>, id: string, version: number): void {
    const existing = map.get(id)
    if (existing) {
      existing.count += 1
      existing.maxVersion = Math.max(existing.maxVersion, version)
    } else {
      map.set(id, { count: 1, maxVersion: version })
    }
  }

  private endEnabling(map: Map<string, EnablingSync>, id: string): number {
    const existing = map.get(id)
    if (!existing) return 0
    const maxVersion = existing.maxVersion
    existing.count -= 1
    if (existing.count <= 0) map.delete(id)
    return maxVersion
  }

  private cursorFor(map: Map<string, SyncCursor>, id: string, file: string): SyncCursor {
    const existing = map.get(id)
    if (existing && existing.path === file) return existing
    const fresh: SyncCursor = { path: file, synced: 0, notified: 0 }
    map.set(id, fresh)
    return fresh
  }

  private syncDocumentVersion(
    id: string,
    targetPath: string,
    version: number,
    gen: number,
  ): Promise<void> {
    if (this.generationOf(id) !== gen) return Promise.resolve()
    const cursor = this.cursorFor(this.docCursor, id, targetPath)
    if (version <= cursor.synced || version < cursor.notified) return Promise.resolve()
    cursor.notified = Math.max(cursor.notified, version)
    return this.queue(id, async () => {
      try {
        if (this.generationOf(id) !== gen) return
        const kept = this.data.synced[id]
        // Stopped, or saved elsewhere, while the write waited.
        if (!kept || kept.path !== targetPath) return
        const current = this.cursorFor(this.docCursor, id, targetPath)
        if (version <= current.synced || version < current.notified) return
        const found = await this.deps.read(id, version)
        if (this.generationOf(id) !== gen) return
        if (found.type?.name !== 'document') return
        const imagesDir = await this.writeVersion(found, kept.path, true, {
          knownImagesDir: kept.imagesDir,
          allowExistingImages: false,
          shouldWrite: () =>
            this.generationOf(id) === gen && this.data.synced[id]?.path === targetPath,
        })
        if (this.generationOf(id) === gen && this.data.synced[id]?.path === targetPath) {
          current.synced = Math.max(current.synced, found.version.version)
          if (imagesDir && this.data.synced[id]?.imagesDir !== imagesDir) {
            await this.keep(id, targetPath, imagesDir)
          }
        }
      } catch (error: unknown) {
        this.deps.log(
          'warn',
          `Could not write ${id} v${version} to ${targetPath}: ${(error as Error).message}`,
        )
      }
    })
  }

  private syncOfficeVersion(
    id: string,
    targetPath: string,
    version: number,
    gen: number,
  ): Promise<void> {
    if (this.generationOf(id) !== gen) return Promise.resolve()
    const cursor = this.cursorFor(this.officeCursor, id, targetPath)
    if (version <= cursor.synced || version < cursor.notified) return Promise.resolve()
    cursor.notified = Math.max(cursor.notified, version)
    return this.queue(id, async () => {
      try {
        if (this.generationOf(id) !== gen) return
        const now = this.data.office?.[id]
        if (!now?.sync || now.path !== targetPath) return
        const current = this.cursorFor(this.officeCursor, id, targetPath)
        if (version <= current.synced || version < current.notified) return
        const found = await this.deps.read(id, version)
        if (this.generationOf(id) !== gen) return
        const wrote = await this.writeOffice(
          id,
          found,
          false,
          () =>
            this.generationOf(id) === gen &&
            this.data.office?.[id]?.sync === true &&
            this.data.office?.[id]?.path === targetPath,
        )
        if (wrote && this.generationOf(id) === gen && this.data.office?.[id]?.path === targetPath) {
          current.synced = Math.max(current.synced, found.version.version)
        }
      } catch (error: unknown) {
        this.deps.log(
          'warn',
          `Could not write ${id} v${version} to ${targetPath}: ${(error as Error).message}`,
        )
        const now = this.data.office?.[id]
        if (now?.sync && now.lost?.length && this.generationOf(id) === gen) {
          await this.setOffice(id, { ...now, sync: false })
          this.officeCursor.delete(id)
          this.deps.syncStopped?.(id, now.path, 'incomplete')
          return
        }
        // Changed outside Kettu: syncing stops, so the next save asks instead of replacing it.
        if (
          error instanceof HostError &&
          error.code === 'conflict' &&
          now?.sync &&
          this.generationOf(id) === gen
        ) {
          await this.setOffice(id, { ...now, sync: false, stopped: 'changed' })
          this.officeCursor.delete(id)
          this.deps.syncStopped?.(id, now.path, 'changed')
        }
      }
    })
  }

  private async catchUpDocument(
    id: string,
    file: string,
    writtenVersion: number,
    notifiedDuringSave: number,
    gen: number,
  ): Promise<void> {
    if (this.generationOf(id) !== gen || this.data.synced[id]?.path !== file) return
    const latest = await this.deps.read(id).catch(() => null)
    if (this.generationOf(id) !== gen || this.data.synced[id]?.path !== file) return
    const cursor = this.cursorFor(this.docCursor, id, file)
    const target = Math.max(
      latest?.version.version ?? 0,
      latest?.artifact.head ?? 0,
      notifiedDuringSave,
      cursor.notified,
    )
    if (target <= writtenVersion) return
    await this.syncDocumentVersion(id, file, target, gen)
  }

  private async catchUpOffice(
    id: string,
    file: string,
    writtenVersion: number,
    notifiedDuringSave: number,
    gen: number,
  ): Promise<void> {
    const link = this.data.office?.[id]
    if (this.generationOf(id) !== gen || !link?.sync || link.path !== file) return
    const latest = await this.deps.read(id).catch(() => null)
    const now = this.data.office?.[id]
    if (this.generationOf(id) !== gen || !now?.sync || now.path !== file) return
    const cursor = this.cursorFor(this.officeCursor, id, file)
    const target = Math.max(
      latest?.version.version ?? 0,
      latest?.artifact.head ?? 0,
      notifiedDuringSave,
      cursor.notified,
    )
    if (target <= writtenVersion) return
    await this.syncOfficeVersion(id, file, target, gen)
  }

  private async document(id: string, version?: number): Promise<FoundVersion> {
    const found = await this.deps.read(id, version)
    if (found.type?.name !== 'document') {
      throw new HostError('invalid_params', 'Only a document is saved to its project')
    }
    if (this.deps.scratch(found.artifact.project)) {
      throw new HostError('invalid_params', 'The artifact is in no project')
    }
    return found
  }

  private async imagesDirClaimedByOther(
    id: string,
    project: string,
    file: string,
    folder: string,
    candidate: string,
  ): Promise<boolean> {
    const folderLower = folder.toLowerCase()
    const fileLower = file.toLowerCase()
    const candidateLower = candidate.toLowerCase()
    for (const [otherId, other] of Object.entries(this.data.synced)) {
      if (otherId === id) continue
      if (other.imagesDir?.toLowerCase() !== candidateLower) continue
      if (parentFolderOf(other.path).toLowerCase() !== folderLower) continue
      if (other.path.toLowerCase() === fileLower) continue
      if ((await this.deps.stamp(project, other.path)) !== null) return true
    }
    return false
  }

  private async anyPictureExists(
    project: string,
    folder: string,
    candidate: string,
    pictures: readonly { path: string; bytes: Uint8Array }[],
  ): Promise<boolean> {
    for (const picture of pictures) {
      const mapped = mappedPicturePath(candidate, picture.path)
      const relative = folder === '' ? mapped : `${folder}/${mapped}`
      if ((await this.deps.stamp(project, relative)) !== null) return true
    }
    return false
  }

  private async allocateImagesDir(
    id: string,
    project: string,
    file: string,
    pictures: readonly { path: string; bytes: Uint8Array }[],
    allowExistingImages: boolean,
    knownImagesDir?: string,
  ): Promise<{ imagesDir: string; owned: boolean; release: () => void }> {
    const folder = parentFolderOf(file)
    const reserve = (imagesDir: string): (() => void) => {
      const key = reservationKey(project, folder, imagesDir)
      this.reservedImages.set(key, id)
      return () => {
        if (this.reservedImages.get(key) === id) this.reservedImages.delete(key)
      }
    }
    if (knownImagesDir) {
      return { imagesDir: knownImagesDir, owned: true, release: reserve(knownImagesDir) }
    }
    const base = imageFolderName(file)
    const canReuseDiskDir = allowExistingImages
      ? (await this.deps.stamp(project, file)) !== null
      : false
    for (let n = 1; n <= FREE_NAMES; n++) {
      const candidate = n === 1 ? `${IMAGES_FOLDER}${base}` : `${IMAGES_FOLDER}${base}-${n}`
      const key = reservationKey(project, folder, candidate)
      const holder = this.reservedImages.get(key)
      if (holder !== undefined && holder !== id) continue
      if (await this.imagesDirClaimedByOther(id, project, file, folder, candidate)) continue
      if (!canReuseDiskDir && (await this.anyPictureExists(project, folder, candidate, pictures))) {
        continue
      }
      const afterAwaitHolder = this.reservedImages.get(key)
      if (afterAwaitHolder !== undefined && afterAwaitHolder !== id) continue
      return { imagesDir: candidate, owned: false, release: reserve(candidate) }
    }
    throw new HostError('conflict', `No free image folder for ${file} in the project`)
  }

  /** The Markdown first, so a file already there stops the save before any picture is written. */
  private async writeVersion(
    found: FoundVersion,
    file: string,
    replace: boolean,
    options: {
      knownImagesDir?: string
      allowExistingImages?: boolean
      shouldWrite?: () => boolean
    } = {},
  ): Promise<string | undefined> {
    const project = found.artifact.project
    const folder = parentFolderOf(file)
    const files = await this.deps.markdown(found)
    if (options.shouldWrite && !options.shouldWrite()) return undefined
    const entry = files[0]!
    const pictures = files.slice(1)
    if (pictures.length === 0) {
      await this.deps.write(project, file, entry.bytes, replace)
      return options.knownImagesDir
    }
    const { imagesDir, owned, release } = await this.allocateImagesDir(
      found.artifact.id,
      project,
      file,
      pictures,
      options.allowExistingImages ?? replace,
      options.knownImagesDir,
    )
    try {
      if (options.shouldWrite && !options.shouldWrite()) return undefined
      const targets = new Map<string, string>()
      for (const picture of pictures) {
        targets.set(picture.path, mappedPicturePath(imagesDir, picture.path))
      }
      const source = Buffer.from(entry.bytes).toString('utf8')
      const rewritten = rewriteMarkdownImages(source, targets)
      const mdBytes = rewritten === source ? entry.bytes : Buffer.from(rewritten, 'utf8')
      await this.deps.write(project, file, mdBytes, replace)
      const replacePictures = owned || (options.allowExistingImages ?? replace)
      for (const picture of pictures) {
        const mapped = targets.get(picture.path)!
        const relative = folder === '' ? mapped : `${folder}/${mapped}`
        await this.deps.write(project, relative, picture.bytes, replacePictures)
      }
      return imagesDir
    } finally {
      release()
    }
  }

  /** Read inside the artifact's queue, so the stamp is the one the last write left. */
  private async writeOffice(
    id: string,
    found: FoundVersion,
    replace: boolean,
    shouldWrite?: () => boolean,
  ): Promise<boolean> {
    const link = this.data.office?.[id]
    if (!link) throw new HostError('invalid_params', 'The artifact was not opened from a file')
    if (shouldWrite && !shouldWrite()) return false
    if (found.type?.name !== OFFICE_TYPES[link.format]) {
      throw new HostError(
        'invalid_params',
        `Only a ${OFFICE_TYPES[link.format]} is saved as .${link.format}`,
      )
    }
    const project = found.artifact.project
    await this.refuseIncomplete(id, link, project)
    if (shouldWrite && !shouldWrite()) return false
    const expectedStamp = !replace ? link.stamp : undefined
    if (expectedStamp) {
      const now = await this.deps.stamp(project, link.path)
      if (shouldWrite && !shouldWrite()) return false
      if (!sameStamp(expectedStamp, now)) {
        throw new HostError('conflict', `${link.path} changed outside Kettu since it was opened`)
      }
    }
    const csv = link.format === 'csv'
    let file: Uint8Array | null = null
    if (csv) {
      try {
        file = await this.deps.bytes(project, link.path)
      } catch (error) {
        if (!isNotFound(error)) throw error
      }
    }
    let bytes = await this.deps.office(found, link.format, file)
    if (shouldWrite && !shouldWrite()) return false
    if (csv && !file) bytes = csvAs(bytes, link.csv ?? { bom: false, crlf: false })
    if (expectedStamp) {
      const now = await this.deps.stamp(project, link.path)
      if (shouldWrite && !shouldWrite()) return false
      if (!sameStamp(expectedStamp, now)) {
        throw new HostError('conflict', `${link.path} changed outside Kettu since it was opened`)
      }
    }
    const stamp = await this.deps.write(project, link.path, bytes, true, expectedStamp)
    const latest = this.data.office?.[id]
    if (latest && latest.path === link.path) {
      await this.setOffice(id, { ...latest, stamp })
    }
    return true
  }

  /**
   * Stops a write over a file that was not all read in, whatever asked for it. A link made before
   * that was counted has the file on disk counted now.
   */
  private async refuseIncomplete(id: string, link: OfficeLink, project: string): Promise<void> {
    let lost = link.lost
    const before = link.format === 'xlsx' && !link.hides
    if (!lost || before) {
      // A file that is gone has nothing left to lose.
      if ((await this.deps.stamp(project, link.path)) === null) return
      lost = await this.deps.lost(link.path, await this.deps.bytes(project, link.path), before)
      const latest = this.data.office?.[id]
      if (latest?.path === link.path) await this.setOffice(id, { ...latest, lost, hides: true })
    }
    if (lost.length === 0) return
    throw new HostError('invalid_params', t('artifacts.officeIncomplete', { path: link.path }))
  }

  private async setOffice(id: string, link: OfficeLink): Promise<void> {
    await this.ready
    this.data = { ...this.data, office: { ...this.data.office, [id]: link } }
    this.file.save(this.data)
    this.deps.changed()
  }

  private queue(id: string, run: () => Promise<void>): Promise<void> {
    const next = (this.writing.get(id) ?? Promise.resolve()).catch(() => undefined).then(run)
    const settled = next.catch(() => undefined)
    this.writing.set(id, settled)
    void settled.then(() => {
      if (this.writing.get(id) === settled) this.writing.delete(id)
    })
    return next
  }

  private async keep(id: string, file: string | null, imagesDir?: string): Promise<void> {
    await this.ready
    const existing = this.data.synced[id]
    const was = existing?.path ?? null
    const nextImagesDir = imagesDir ?? (was === file ? existing?.imagesDir : undefined)
    if (was === file && existing?.imagesDir === nextImagesDir) return
    const synced = { ...this.data.synced }
    if (file === null) delete synced[id]
    else {
      synced[id] = {
        path: file,
        at: was === file && existing ? existing.at : (this.deps.now ?? Date.now)(),
        ...(nextImagesDir ? { imagesDir: nextImagesDir } : {}),
      }
    }
    this.data = { ...this.data, synced }
    this.file.save(this.data)
    if (was !== file) this.deps.changed()
  }
}

function officeFileOf(link: OfficeLink): ArtifactOfficeFile {
  return {
    path: link.path,
    format: link.format,
    sync: link.sync,
    ask: link.ask,
    ...(link.stopped && { stopped: link.stopped }),
    ...(link.lost?.length && { lost: link.lost }),
  }
}
