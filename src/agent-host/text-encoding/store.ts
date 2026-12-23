// The encodings the user chose for files shown wrong, kept by project on the host that reads them in
// `state/file-encodings.json`, so every client shows the same.

import path from 'node:path'
import { isTextEncoding, type TextEncoding } from '@shared/text-encoding'
import { JsonFile, type LogFn } from '../storage'
import type { EncodingChoice } from './decode'

export const ENCODING_FILES_LIMIT = 500
export const ENCODING_PROJECTS_LIMIT = 200

interface KeptEncoding {
  encoding: TextEncoding
  at: number
  /** Chosen although the text reads badly in it. */
  insisted?: true
}

interface ProjectEncodings {
  /** Tried first for the project's other files that are not UTF-8: the last legacy one chosen. */
  encoding: TextEncoding | null
  at: number
  files: Record<string, KeptEncoding>
}

export interface FileEncodings {
  version: 1
  projects: Record<string, ProjectEncodings>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const timeOf = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0

function newest<T extends { at: number }>(record: Record<string, T>, limit: number) {
  const entries = Object.entries(record)
  if (entries.length <= limit) return record
  return Object.fromEntries(entries.sort(([, a], [, b]) => b.at - a.at).slice(0, limit))
}

/** The file's data with every choice checked; what does not read is dropped, not the file. */
export function parseFileEncodings(data: Record<string, unknown>): FileEncodings | string {
  if (!isRecord(data.projects)) return '"projects" must be an object'
  const projects: Record<string, ProjectEncodings> = {}
  for (const [folder, kept] of Object.entries(data.projects)) {
    if (!isRecord(kept) || !isRecord(kept.files)) continue
    const files: Record<string, KeptEncoding> = {}
    for (const [file, value] of Object.entries(kept.files)) {
      if (!isRecord(value) || !isTextEncoding(value.encoding)) continue
      files[file] = {
        encoding: value.encoding,
        at: timeOf(value.at),
        ...(value.insisted === true && { insisted: true }),
      }
    }
    projects[folder] = {
      encoding: isTextEncoding(kept.encoding) ? kept.encoding : null,
      at: timeOf(kept.at),
      files: newest(files, ENCODING_FILES_LIMIT),
    }
  }
  return { version: 1, projects: newest(projects, ENCODING_PROJECTS_LIMIT) }
}

export class FileEncodingStore {
  private readonly file: JsonFile<FileEncodings>
  private data: FileEncodings = { version: 1, projects: {} }
  readonly ready: Promise<void>

  constructor(
    userDataPath: string,
    log: LogFn,
    private readonly now: () => number = Date.now,
  ) {
    this.file = new JsonFile<FileEncodings>({
      file: path.join(userDataPath, 'state', 'file-encodings.json'),
      version: 1,
      migrations: {},
      parse: parseFileEncodings,
      empty: () => ({ version: 1, projects: {} }),
      log,
    })
    this.ready = this.file.load().then(
      (data) => {
        this.data = data
      },
      () => undefined,
    )
  }

  /** Whether nothing was ever chosen, as for most users. */
  async isEmpty(): Promise<boolean> {
    await this.ready
    return Object.keys(this.data.projects).length === 0
  }

  async get(project: string, file: string): Promise<EncodingChoice> {
    await this.ready
    const kept = Object.hasOwn(this.data.projects, project) ? this.data.projects[project]! : null
    const own = kept && Object.hasOwn(kept.files, file) ? kept.files[file]! : null
    return {
      file: own?.encoding ?? null,
      project: kept?.encoding ?? null,
      ...(own?.insisted && { insisted: true }),
    }
  }

  /**
   * Keeps a choice for the file, and a legacy one for its project; null makes both automatic. To
   * choose what the file already has is to insist on it.
   */
  async set(
    project: string,
    file: string,
    encoding: TextEncoding | null,
    insisted = false,
  ): Promise<void> {
    await this.ready
    const at = this.now()
    const was = Object.hasOwn(this.data.projects, project) ? this.data.projects[project]! : null
    const files = { ...was?.files }
    const again = Object.hasOwn(files, file) && files[file]!.encoding === encoding
    delete files[file]
    if (encoding !== null) {
      files[file] = { encoding, at, ...((insisted || again) && { insisted: true }) }
    }
    const legacy = encoding !== null && !encoding.startsWith('utf-')
    const next: ProjectEncodings = {
      encoding: encoding === null ? null : legacy ? encoding : (was?.encoding ?? null),
      at,
      files: newest(files, ENCODING_FILES_LIMIT),
    }
    this.keep(project, next)
  }

  /** Drops the file's own choice, unless another was made since; its project's stays. */
  async forget(project: string, file: string, encoding: TextEncoding): Promise<void> {
    await this.ready
    const was = Object.hasOwn(this.data.projects, project) ? this.data.projects[project]! : null
    if (!was || !Object.hasOwn(was.files, file) || was.files[file]!.encoding !== encoding) return
    const files = { ...was.files }
    delete files[file]
    this.keep(project, { ...was, files })
  }

  private keep(project: string, next: ProjectEncodings): void {
    const projects = { ...this.data.projects }
    delete projects[project]
    if (next.encoding !== null || Object.keys(next.files).length > 0) projects[project] = next
    this.data = { version: 1, projects: newest(projects, ENCODING_PROJECTS_LIMIT) }
    this.file.save(this.data)
  }

  flush(): Promise<void> {
    return this.file.flush()
  }
}
