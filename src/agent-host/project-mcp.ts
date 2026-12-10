import type { ProjectMcpDecision } from '@shared/thread'
import type { JsonFile, ProjectMcpFile, ProjectMcpFolder } from './storage'

/** A server a folder declares, as its answer is kept: by name and by a digest of its content. */
export interface AnsweredServer {
  name: string
  digest: string
  /** The digest of its names alone, which an earlier version kept answers by. */
  namesDigest?: string
}

/**
 * The user's answers about the MCP servers a folder's own config declares, by the folder's path
 * key and each server's content digest, so a changed command, argument, URL, variable or header,
 * value included, asks again. A server nobody answered for is held like a refused one, so a
 * repository cannot start a program before the user agrees.
 */
export class ProjectMcpAnswers {
  private folders: ProjectMcpFile['folders'] = {}

  constructor(private readonly file: JsonFile<ProjectMcpFile>) {}

  async load(): Promise<void> {
    this.folders = (await this.file.load()).folders
  }

  flush(): Promise<void> {
    return this.file.flush()
  }

  /** Whether the server may start in the folder: null while nobody answered for it. */
  allowed(folder: string, server: AnsweredServer): boolean | null {
    const answers = this.of(folder)
    if (!answers) return null
    if (Object.hasOwn(answers.servers, server.digest)) {
      if (answers.servers[server.digest] === false) return false
    } else {
      const kept = this.takeOver(folder, answers, server)
      if (kept !== null) return kept
    }
    if (answers.all) return true
    return Object.hasOwn(answers.servers, server.digest) ? answers.servers[server.digest]! : null
  }

  /**
   * Read-only version of `allowed` that evaluates stored decisions (including legacy `earlier` and
   * `named` entries) without migrating or writing to disk.
   */
  peekAllowed(folder: string, server: AnsweredServer): boolean | null {
    const answers = this.of(folder)
    if (!answers) return null
    if (Object.hasOwn(answers.servers, server.digest)) {
      if (answers.servers[server.digest] === false) return false
      return true
    }
    if (
      server.namesDigest !== undefined &&
      answers.earlier &&
      Object.hasOwn(answers.earlier, server.namesDigest)
    ) {
      return answers.earlier[server.namesDigest]!
    }
    if (answers.named) {
      if (answers.named.skip.includes(server.name)) return false
      if (answers.named.use.includes(server.name)) return true
    }
    return answers.all ? true : null
  }

  /**
   * An answer an older version kept, by the server's names alone or by its name, stands for the
   * server as it is now and is kept by its digest from then on.
   */
  private takeOver(
    folder: string,
    answers: ProjectMcpFolder,
    server: AnsweredServer,
  ): boolean | null {
    const earlier = answers.earlier ?? {}
    if (server.namesDigest !== undefined && Object.hasOwn(earlier, server.namesDigest)) {
      const kept = earlier[server.namesDigest]!
      const rest = Object.fromEntries(
        Object.entries(earlier).filter(([digest]) => digest !== server.namesDigest),
      )
      this.set(folder, {
        ...answers,
        servers: { ...answers.servers, [server.digest]: kept },
        earlier: Object.keys(rest).length > 0 ? rest : undefined,
      })
      return kept
    }
    if (!answers.named) return null
    const { use, skip } = answers.named
    const kept = skip.includes(server.name) ? false : use.includes(server.name) ? true : null
    if (kept === null) return null
    const without = (list: string[]) => list.filter((name) => name !== server.name)
    const named = { use: without(use), skip: without(skip) }
    this.set(folder, {
      ...answers,
      servers: { ...answers.servers, [server.digest]: kept },
      named: named.use.length > 0 || named.skip.length > 0 ? named : undefined,
    })
    return kept
  }

  /** Read-only snapshot of all recorded folder answers, keyed by canonical folder path key. */
  snapshot(): Readonly<Record<string, ProjectMcpFolder>> {
    return this.folders
  }

  /** Whether any folder currently holds a skipped MCP server decision. */
  hasAnySkipped(): boolean {
    for (const folder of Object.keys(this.folders)) {
      if (this.hasSkipped(folder)) return true
    }
    return false
  }

  /** Whether `folder` has at least one explicitly skipped MCP server decision. */
  hasSkipped(folder: string): boolean {
    const answers = this.of(folder)
    if (!answers) return false
    if (Object.values(answers.servers).some((allowed) => !allowed)) return true
    if (answers.earlier && Object.values(answers.earlier).some((allowed) => !allowed)) return true
    if (answers.named && answers.named.skip.length > 0) return true
    return false
  }

  /**
   * Flips previously skipped MCP server digests in `folder` to allowed without granting `all`,
   * preserving digest-based verification for any future or modified server definitions.
   */
  allowSkipped(folder: string): boolean {
    const before = this.of(folder)
    if (!before || !this.hasSkipped(folder)) return false
    const servers: Record<string, boolean> = {}
    for (const [digest, allowed] of Object.entries(before.servers)) {
      servers[digest] = true
      void allowed
    }
    const earlier = before.earlier
      ? Object.fromEntries(Object.keys(before.earlier).map((digest) => [digest, true]))
      : undefined
    const named = before.named
      ? {
          use: [...new Set([...before.named.use, ...before.named.skip])],
          skip: [],
        }
      : undefined
    const after: ProjectMcpFolder = {
      ...(before.all ? { all: true as const } : {}),
      servers,
      ...(earlier && Object.keys(earlier).length > 0 ? { earlier } : {}),
      ...(named && named.use.length > 0 ? { named } : {}),
    }
    this.set(folder, after)
    return true
  }

  /** Removes all recorded MCP server decisions for `folder` so the next attach asks fresh. */
  reset(folder: string): boolean {
    if (!Object.hasOwn(this.folders, folder)) return false
    const next = { ...this.folders }
    delete next[folder]
    this.folders = next
    this.file.save({ version: 3, folders: this.folders })
    return true
  }

  /** Of `servers`, those that may not start in the folder. */
  held<T extends AnsweredServer>(folder: string, servers: readonly T[]): T[] {
    return servers.filter((server) => this.allowed(folder, server) !== true)
  }

  answer(folder: string, servers: readonly AnsweredServer[], decision: ProjectMcpDecision): void {
    const existing = this.of(folder)
    if (!existing && servers.length === 0 && decision !== 'all') return
    const before = existing ?? { servers: {} }
    const allowed = decision !== 'skip'
    const after: ProjectMcpFolder = {
      ...before,
      ...(decision === 'all' || before.all ? { all: true as const } : {}),
      servers: {
        ...before.servers,
        ...Object.fromEntries(servers.map((server) => [server.digest, allowed])),
      },
    }
    this.set(folder, after)
  }

  private set(folder: string, answers: ProjectMcpFolder): void {
    if (answers.named === undefined) delete answers.named
    if (answers.earlier === undefined) delete answers.earlier
    this.folders = { ...this.folders, [folder]: answers }
    this.file.save({ version: 3, folders: this.folders })
  }

  private of(folder: string): ProjectMcpFolder | undefined {
    return Object.hasOwn(this.folders, folder) ? this.folders[folder] : undefined
  }
}
