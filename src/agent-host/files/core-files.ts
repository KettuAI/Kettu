// The lists of projects' files made by `kettu-core` (native/core), which keeps what it read of a
// project, watches its folder and looks again only at what changed. The lists are those of
// `FilesService.list`, which makes them once the program has failed.

import type { FileList } from '@shared/files'
import type { Platform } from '@shared/platform'
import type { CoreMessage, CoreProgram, CoreService } from '../core/program'
import { HostError } from '../errors'
import { CHILD_ENV, commandFailureText, type ExecResult } from '../git/exec'
import { findWindowsExecutable } from '../git/executable'
import { DEFAULT_LIMITS, type FilesLimits } from '../files'
import type { LogFn } from '../storage'

type ListLimits = Pick<FilesLimits, 'list' | 'folders' | 'folderScan' | 'depth'>

type Reply = CoreMessage &
  (
    | { type: 'list'; id: number; list: FileList }
    | {
        type: 'error'
        id: number
        error: {
          /** Git that did not end well, with the command's name. */
          git?: Pick<ExecResult, 'failure' | 'message' | 'stderr'> & { label: string }
          message?: string
        }
      }
    | { type: 'changed'; root: string; names?: string[] }
    | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string }
  )

export interface CoreFilesOptions {
  platform: Platform
  /** What git is run with, as the host's own commands are. */
  env: () => NodeJS.ProcessEnv
  log: LogFn
  limits?: ListLimits
}

/** Hears of one project's folder. */
export interface CoreWatchListener {
  /** Entries changed, by their paths from the project's root, or null when not all are known. */
  changed(names: readonly string[] | null): void
  /** The program failed and tells nothing more. */
  failed(): void
}

export interface CoreWatch {
  /** A folder read on its own, as an ignored one opened in the tree. */
  read(folder: string): void
  close(): void
}

export class CoreFiles {
  private service: CoreService | null = null
  private asked = 0
  private readonly lists = new Map<
    number,
    { resolve(list: FileList | null): void; reject(error: Error): void }
  >()
  private readonly watches = new Map<string, CoreWatch & { listener: CoreWatchListener }>()
  /** Where Windows has git, and the PATH it was found in. */
  private found: { path: string | undefined; file: string } | null = null
  /** What the program was told last of git. */
  private told = ''
  private stopped = false

  constructor(
    private readonly program: CoreProgram,
    private readonly options: CoreFilesOptions,
  ) {}

  /**
   * What `answerFileList` gives for the list of `root`, a canonical project path. Null when it is for
   * the host to make the list, or to say why there is none.
   */
  async list(root: string, known?: string, background = false): Promise<FileList | null> {
    if (!this.open()) return null
    await this.tellGit()
    const { service } = this
    if (!service) return null
    return new Promise((resolve, reject) => {
      const id = ++this.asked
      this.lists.set(id, { resolve, reject })
      service.send({ op: 'list', id, root, known, background })
    })
  }

  /** Tells of changes in `root` from now on; null when the program cannot. One for each root. */
  watch(root: string, listener: CoreWatchListener): CoreWatch | null {
    const service = this.open()
    if (!service) return null
    const watch = {
      listener,
      read: (folder: string) => service.send({ op: 'read', root, folder }),
      close: () => {
        if (this.watches.get(root) !== watch) return
        this.watches.delete(root)
        service.send({ op: 'unwatch', root })
      },
    }
    this.watches.set(root, watch)
    service.send({ op: 'watch', root })
    return watch
  }

  async stop(): Promise<void> {
    this.stopped = true
    const { service } = this
    this.service = null
    this.watches.clear()
    this.release()
    await service?.close()
  }

  private open(): CoreService | null {
    if (this.service || this.stopped) return this.service
    const { list, folders, folderScan, depth } = this.options.limits ?? DEFAULT_LIMITS
    this.service = this.program.open(
      'files',
      { list, folders, folderScan, depth },
      {
        message: (message) => this.receive(message as Reply),
        failed: () => {
          this.service = null
          const watches = [...this.watches.values()]
          this.watches.clear()
          this.release()
          for (const { listener } of watches) listener.failed()
        },
      },
    )
    return this.service
  }

  /** Leaves the lists that were asked for to the host. */
  private release(): void {
    const lists = [...this.lists.values()]
    this.lists.clear()
    for (const { resolve } of lists) resolve(null)
  }

  /** Git and its environment, which follow the settings, before a list that needs them. */
  private async tellGit(): Promise<void> {
    const env = { ...this.options.env(), ...CHILD_ENV }
    let git = 'git'
    if (this.options.platform === 'win32') {
      const path = env.PATH ?? env.Path
      if (this.found?.path !== path) this.found = null
      const file = this.found?.file ?? (await findWindowsExecutable('git', env))
      // A miss is not kept: git may be installed a moment later.
      if (file !== null) this.found = { path, file }
      git = file ?? ''
    }
    const now = JSON.stringify([git, env])
    if (now === this.told || !this.service) return
    this.told = now
    this.service.send({ op: 'git', git, env })
  }

  private receive(reply: Reply): void {
    if (reply.type === 'changed') {
      this.watches.get(reply.root)?.listener.changed(reply.names ?? null)
      return
    }
    if (reply.type === 'log') {
      this.options.log(reply.level, reply.message)
      return
    }
    const waiting = this.lists.get(reply.id)
    if (!waiting) return
    this.lists.delete(reply.id)
    if (reply.type === 'list') {
      waiting.resolve(reply.list)
      return
    }
    const { git, message } = reply.error
    if (git) {
      const result = { ...git, code: null, stdout: '', durationMs: 0 }
      waiting.reject(new HostError('git_error', commandFailureText(git.label, result)))
      return
    }
    if (message) this.options.log('warn', `The host lists a project itself: ${message}`)
    waiting.resolve(null)
  }
}
