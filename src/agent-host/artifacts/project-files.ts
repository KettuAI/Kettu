// Documents saved into their project as Markdown files: `<name>.md` with its pictures under
// `images/` beside it. A file kept in sync is written again with every new version of its
// artifact; which artifact keeps which file is kept on the host in
// `state/artifact-project-files.json`. Artifacts opened from an Office file of their project keep
// a link to it there too, and are saved back to it in its own format.

import path from 'node:path'
import {
  OFFICE_FORMATS,
  OFFICE_TYPES,
  officeFileProblem,
  type ArtifactOfficeFile,
  type OfficeFormat,
} from '@shared/artifact-office-file'
import {
  documentFileName,
  normalizeProjectFile,
  projectFileProblem,
} from '@shared/artifact-project-file'
import { HostError } from '../errors'
import { JsonFile, type LogFn } from '../storage'
import type { FoundVersion } from './store'

export interface SyncedFile {
  /** Relative to the artifact's project, `/`-separated. */
  path: string
  /** When syncing started. */
  at: number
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
  /** When it was opened. */
  at: number
  /** For a CSV file. */
  csv?: CsvShape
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `name.md` as `name 2.md` and on, for the n-th try at a free name. */
function nthName(file: string, n: number): string {
  return n === 1 ? file : `${file.slice(0, -3)} ${n}.md`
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
    synced[id] = { path: normalizeProjectFile(file), at }
  }
  const office: Record<string, OfficeLink> = {}
  for (const [id, value] of Object.entries(isRecord(data.office) ? data.office : {})) {
    if (!ARTIFACT_ID.test(id) || !isRecord(value)) continue
    const { path: file, format, at, sync, ask, csv, stamp, stopped } = value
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
  /** The version as one file in `format`, as an export makes it; a CSV of its first sheet. */
  office(found: FoundVersion, format: OfficeFormat): Promise<Uint8Array>
  /**
   * Writes a file of the project at `project`, a path relative to it, making the folders above it,
   * and refuses one that leads out of the project; `replace` overwrites, else a file there is
   * `conflict`.
   */
  write(project: string, relative: string, bytes: Uint8Array, replace: boolean): Promise<void>
  /** The file at `relative` in the project at `project` as it is on disk; null when it is gone. */
  stamp(project: string, relative: string): Promise<FileStamp | null>
  /** Whether `project` is a scratch folder, which has no project to save into. */
  scratch(project: string): boolean
  /** Which file an artifact keeps in sync changed. */
  changed(): void
  /** Syncing an Office file stopped on its own, since the file changed outside Kettu. */
  syncStopped?(id: string, file: string): void
  now?: () => number
}

export class ArtifactProjectFiles {
  private readonly file: JsonFile<ProjectFilesData>
  private data: ProjectFilesData = { version: 1, synced: {}, office: {} }
  readonly ready: Promise<void>
  /** The writes of each artifact in turn, so an older version never lands after a newer one. */
  private readonly writing = new Map<string, Promise<void>>()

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
   * asks first; with `sync`, every later version is written to it.
   */
  async link(
    id: string,
    file: string,
    sync: boolean,
    stamp: FileStamp | null,
    csv?: CsvShape,
  ): Promise<void> {
    const problem = officeFileProblem(file)
    if (problem) throw new HostError('invalid_params', `path ${problem}`)
    const path = normalizeProjectFile(file)
    const format = path.slice(path.lastIndexOf('.') + 1).toLowerCase() as OfficeFormat
    await this.setOffice(id, {
      path,
      format,
      at: (this.deps.now ?? Date.now)(),
      sync,
      ask: true,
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
    await this.ready
    const link = this.data.office?.[input.id]
    if (!link) throw new HostError('invalid_params', 'The artifact was not opened from a file')
    const found = await this.deps.read(input.id, input.version)
    await this.queue(input.id, () => this.writeOffice(input.id, found, input.replace === true))
    const now = this.data.office?.[input.id] ?? link
    const next: OfficeLink = { ...now, sync: input.sync ?? now.sync, ask: input.ask ?? now.ask }
    if (next.sync) delete next.stopped
    if (next.sync !== now.sync || next.ask !== now.ask || next.stopped !== now.stopped) {
      await this.setOffice(input.id, next)
    }
    return link.path
  }

  /**
   * Writes `version` of a document into its project at `file`, with its pictures beside it, and
   * with `sync` keeps that file in step with every later version. Returns the path written.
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
    const found = await this.document(input.id, input.version)
    await this.queue(input.id, () => this.writeVersion(found, file, input.replace))
    await this.keep(input.id, input.sync ? file : null)
    return file
  }

  /**
   * Saves a new document into `folder` of its project under a name of its own, never over a file
   * there, and keeps it in sync. Returns the path written; null for one in a scratch folder.
   */
  async saveNew(id: string, folder = DOCUMENTS_FOLDER): Promise<string | null> {
    const latest = await this.deps.read(id)
    if (this.deps.scratch(latest.artifact.project)) return null
    const found = await this.document(id, latest.version.version)
    const first = documentFileName(found.artifact.title, folder)
    for (let n = 1; n <= FREE_NAMES; n++) {
      const file = nthName(first, n)
      try {
        await this.queue(id, () => this.writeVersion(found, file, false))
      } catch (error) {
        if (error instanceof HostError && error.code === 'conflict') continue
        throw error
      }
      await this.keep(id, file)
      return file
    }
    throw new HostError('conflict', `No free name for ${first} in the project`)
  }

  /** Stops writing the artifact's file; the file stays in the project, and an Office one linked. */
  async stop(id: string): Promise<void> {
    await this.keep(id, null)
    const link = this.data.office?.[id]
    if (link?.sync) await this.setOffice(id, { ...link, sync: false })
    else if (link?.stopped) {
      const next = { ...link }
      delete next.stopped
      await this.setOffice(id, next)
    }
  }

  /**
   * A new version of the artifact: written to the file it keeps in sync, if any. A failure is
   * logged and syncing goes on with the next version.
   */
  versioned(id: string, version: number): Promise<void> {
    return this.ready.then(() => {
      const link = this.data.office?.[id]
      const office = !link?.sync
        ? undefined
        : this.queue(id, async () => {
            const now = this.data.office?.[id]
            if (!now?.sync || now.path !== link.path) return
            await this.writeOffice(id, await this.deps.read(id, version), false)
          }).catch(async (error: unknown) => {
            this.deps.log(
              'warn',
              `Could not write ${id} v${version} to ${link.path}: ${(error as Error).message}`,
            )
            // Changed outside Kettu: syncing stops, so the next save asks instead of replacing it.
            const now = this.data.office?.[id]
            if (error instanceof HostError && error.code === 'conflict' && now?.sync) {
              await this.setOffice(id, { ...now, sync: false, stopped: 'changed' })
              this.deps.syncStopped?.(id, now.path)
            }
          })
      const kept = this.data.synced[id]
      if (!kept) return office
      return this.queue(id, async () => {
        // Stopped, or saved elsewhere, while the write waited.
        if (this.data.synced[id]?.path !== kept.path) return
        const found = await this.deps.read(id, version)
        if (found.type?.name !== 'document') return
        await this.writeVersion(found, kept.path, true)
      }).catch((error: unknown) => {
        this.deps.log(
          'warn',
          `Could not write ${id} v${version} to ${kept.path}: ${(error as Error).message}`,
        )
      })
    })
  }

  /** Waits for the writes in flight. */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.writing.values()])
    await this.file.flush()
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

  /** The Markdown first, so a file already there stops the save before any picture is written. */
  private async writeVersion(found: FoundVersion, file: string, replace: boolean): Promise<void> {
    const project = found.artifact.project
    const folder = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : ''
    const files = await this.deps.markdown(found)
    const entry = files[0]!
    await this.deps.write(project, file, entry.bytes, replace)
    for (const picture of files.slice(1)) {
      await this.deps.write(
        project,
        folder === '' ? picture.path : `${folder}/${picture.path}`,
        picture.bytes,
        true,
      )
    }
  }

  /** Read inside the artifact's queue, so the stamp is the one the last write left. */
  private async writeOffice(id: string, found: FoundVersion, replace: boolean): Promise<void> {
    const link = this.data.office?.[id]
    if (!link) throw new HostError('invalid_params', 'The artifact was not opened from a file')
    if (found.type?.name !== OFFICE_TYPES[link.format]) {
      throw new HostError(
        'invalid_params',
        `Only a ${OFFICE_TYPES[link.format]} is saved as .${link.format}`,
      )
    }
    const project = found.artifact.project
    if (!replace && link.stamp) {
      const now = await this.deps.stamp(project, link.path)
      if (!sameStamp(link.stamp, now)) {
        throw new HostError('conflict', `${link.path} changed outside Kettu since it was opened`)
      }
    }
    let bytes = await this.deps.office(found, link.format)
    if (link.format === 'csv') bytes = csvAs(bytes, link.csv ?? { bom: false, crlf: false })
    await this.deps.write(project, link.path, bytes, true)
    const stamp = await this.deps.stamp(project, link.path).catch(() => null)
    const latest = this.data.office?.[id]
    if (latest && latest.path === link.path) {
      const next: OfficeLink = { ...latest }
      if (stamp) next.stamp = stamp
      else delete next.stamp
      await this.setOffice(id, next)
    }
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

  private async keep(id: string, file: string | null): Promise<void> {
    await this.ready
    const was = this.data.synced[id]?.path ?? null
    if (was === file) return
    const synced = { ...this.data.synced }
    if (file === null) delete synced[id]
    else synced[id] = { path: file, at: (this.deps.now ?? Date.now)() }
    this.data = { ...this.data, synced }
    this.file.save(this.data)
    this.deps.changed()
  }
}

function officeFileOf(link: OfficeLink): ArtifactOfficeFile {
  return {
    path: link.path,
    format: link.format,
    sync: link.sync,
    ask: link.ask,
    ...(link.stopped && { stopped: link.stopped }),
  }
}
