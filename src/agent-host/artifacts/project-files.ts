// Documents saved into their project as Markdown files: `<name>.md` with its pictures under
// `images/` beside it. A file kept in sync is written again with every new version of its
// artifact; which artifact keeps which file is kept on the host in
// `state/artifact-project-files.json`.

import path from 'node:path'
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

export interface ProjectFilesData {
  version: 1
  /** By artifact id. */
  synced: Record<string, SyncedFile>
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

export function parseProjectFilesData(data: Record<string, unknown>): ProjectFilesData | string {
  if (!isRecord(data.synced)) return '"synced" must be an object'
  const synced: Record<string, SyncedFile> = {}
  for (const [id, value] of Object.entries(data.synced)) {
    if (!ARTIFACT_ID.test(id) || !isRecord(value)) continue
    const { path: file, at } = value
    if (typeof file !== 'string' || projectFileProblem(file) !== null) continue
    if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) continue
    synced[id] = { path: normalizeProjectFile(file), at }
  }
  return { version: 1, synced }
}

export interface ProjectFilesDeps {
  userDataPath: string
  log: LogFn
  /** The latest version without `version`; throws when the artifact is gone. */
  read(id: string, version?: number): Promise<FoundVersion>
  /** The version's Markdown and its pictures under their artifact paths, as an export makes them. */
  markdown(found: FoundVersion): Promise<{ path: string; bytes: Uint8Array }[]>
  /**
   * Writes a file of the project at `project`, a path relative to it, making the folders above it,
   * and refuses one that leads out of the project; `replace` overwrites, else a file there is
   * `conflict`.
   */
  write(project: string, relative: string, bytes: Uint8Array, replace: boolean): Promise<void>
  /** Whether `project` is a scratch folder, which has no project to save into. */
  scratch(project: string): boolean
  /** Which file an artifact keeps in sync changed. */
  changed(): void
  now?: () => number
}

export class ArtifactProjectFiles {
  private readonly file: JsonFile<ProjectFilesData>
  private data: ProjectFilesData = { version: 1, synced: {} }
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

  /** Stops writing the artifact's file; the file stays in the project. */
  async stop(id: string): Promise<void> {
    await this.keep(id, null)
  }

  /**
   * A new version of the artifact: written to the file it keeps in sync, if any. A failure is
   * logged and syncing goes on with the next version.
   */
  versioned(id: string, version: number): Promise<void> {
    return this.ready.then(() => {
      const kept = this.data.synced[id]
      if (!kept) return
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
    this.data = { version: 1, synced }
    this.file.save(this.data)
    this.deps.changed()
  }
}
