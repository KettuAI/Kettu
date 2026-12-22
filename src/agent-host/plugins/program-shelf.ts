// The programs plugins bring, on this computer: the one file of each that runs here, downloaded
// and checked on its own before the change that needs it, then moved into the plugin's folder.
// Before every start all of it is compared with what was checked.

import { randomBytes, randomUUID } from 'node:crypto'
import { chmod, copyFile, cp, lstat, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  isFolderProgram,
  programBar,
  programFor,
  type FolderProgram,
  type InstalledProgramStatus,
  type ListedNative,
  type PlannedProgram,
  type PluginNative,
  type PluginProgram,
  type ProgramComputer,
  type ProgramHere,
  type ReleasedProgram,
} from '@shared/plugin-native'
import { HostError } from '../errors'
import { t } from '../i18n'
import { logText } from '../localized-error'
import { renameWithRetry, type LogFn } from '../storage'
import { firstStartOf, markDownloaded } from './mac-app'
import { archiveOf, releaseFile } from './native-manifest'
import { unpackProgram } from './program-archive'
import { downloadProgram } from './program-download'
import { listProgram, programHash, type ProgramFile } from './program-files'
import { safePackagePath } from './package'
import type { KeptProgram } from './store'

/** Where programs wait until they are moved, beside the plugins' folders. */
const WAITING = '.programs'

/** A change needs a program that is not here yet: `fetch` it, then make the change again. */
export class ProgramNeeded extends Error {
  constructor(
    readonly program: PluginProgram,
    /** The plugin's own folder, which it is for. */
    readonly home: string,
    /** The folder a plugin that is being written is in. */
    readonly folder: string | null,
  ) {
    super('The program is not downloaded yet')
  }
}

export interface ProgramShelfDeps {
  /** Where the plugins' folders are. */
  root: string
  computer: ProgramComputer
  fetch: typeof fetch
  log: LogFn
  mac?: { firstStartOf: typeof firstStartOf; markDownloaded: typeof markDownloaded }
}

type Waiting = Omit<KeptProgram, 'dir'> & { at: string }

function fileOf(program: PluginProgram): string {
  return isFolderProgram(program) ? program.path : releaseFile(program.url)
}

/** What a fetched program waits under: two plugins that bring the same one each get their own. */
function keyOf({
  program,
  home,
  folder,
}: Pick<ProgramNeeded, 'program' | 'home' | 'folder'>): string {
  return JSON.stringify([
    home,
    ...(isFolderProgram(program)
      ? [folder, program.path]
      : [program.sha256, archiveOf(fileOf(program))]),
  ])
}

/** What a program that is a file of its own is called on the disk. */
function plainName(program: PluginProgram): string {
  const name = fileOf(program).split('/').at(-1) ?? ''
  return !name.includes('/') && !name.startsWith('.') && safePackagePath(name) ? name : 'program'
}

export class ProgramShelf {
  private readonly waiting = new Map<string, Waiting>()
  private readonly fetching = new Map<string, Promise<void>>()
  private cleaned: Promise<void> | null = null

  constructor(private readonly deps: ProgramShelfDeps) {}

  /** Why the plugin's program does not run on this computer; null when it does. */
  bar(native: PluginNative): ReturnType<typeof programBar> {
    return programBar(native, this.deps.computer)
  }

  private here(native: PluginNative): ProgramHere {
    return { bar: this.bar(native), own: programFor(native, this.deps.computer) }
  }

  /** The program of a package that is not installed yet, with its build as the listing names it. */
  planned(native: PluginNative, listed: ListedNative | null | undefined): PlannedProgram {
    const here = this.here(native)
    const built = listed?.programs.find(
      (program) =>
        here.own !== null &&
        !isFolderProgram(here.own) &&
        program.url === here.own.url &&
        program.sha256 === here.own.sha256,
    )
    return { ...here, build: built?.build ?? null }
  }

  /** The program of an installed plugin, with what it does now when it is on. */
  status(
    native: PluginNative,
    kept: KeptProgram | null | undefined,
    now: Pick<InstalledProgramStatus, 'state' | 'problem'> | null | undefined,
  ): InstalledProgramStatus {
    const { state, problem } = now ?? { state: 'stopped', problem: null }
    return { ...this.here(native), state, problem, firstStart: kept?.firstStart ?? null }
  }

  /** The program that runs here; null when none does. */
  private own(native: PluginNative | null | undefined): PluginProgram | null {
    return native && this.bar(native) === null ? programFor(native, this.deps.computer) : null
  }

  /** Whether the program that runs here is one its author builds in the plugin's folder. */
  fromFolder(native: PluginNative | null | undefined): boolean {
    const program = this.own(native)
    return program !== null && isFolderProgram(program)
  }

  /**
   * The program for a version in the plugin's folder `home`: one of `had` that is still what was
   * checked, or the one that was fetched. Null when the version brings none that runs here. Throws
   * `ProgramNeeded` when it has to be fetched first.
   */
  async take(
    native: PluginNative | null | undefined,
    home: string,
    folder: string | null,
    had: readonly (KeptProgram | null | undefined)[],
  ): Promise<KeptProgram | null> {
    const program = this.own(native)
    if (!program) return null
    const kept = await this.kept(program, home, had)
    if (kept) return kept
    const key = keyOf({ program, home, folder })
    const found = this.waiting.get(key)
    if (!found) throw new ProgramNeeded(program, home, folder)
    this.waiting.delete(key)
    const dir = `p-${randomBytes(6).toString('hex')}`
    await mkdir(home, { recursive: true })
    await renameWithRetry(found.at, path.join(home, dir))
    const { sha256, archive, hash, firstStart } = found
    return { dir, sha256, archive, hash, firstStart }
  }

  /** Throws `ProgramNeeded` when `take` would, and changes nothing. */
  async expect(
    native: PluginNative | null | undefined,
    home: string,
    folder: string | null,
    had: readonly (KeptProgram | null | undefined)[],
  ): Promise<void> {
    const program = this.own(native)
    if (!program || this.waiting.has(keyOf({ program, home, folder }))) return
    if (!(await this.kept(program, home, had))) throw new ProgramNeeded(program, home, folder)
  }

  private async kept(
    program: PluginProgram,
    home: string,
    had: readonly (KeptProgram | null | undefined)[],
  ): Promise<KeptProgram | null> {
    for (const kept of had) {
      if (kept && this.fits(kept, program) && (await this.intact(home, kept))) return kept
    }
    return null
  }

  /** Whether a kept program is the file the manifest names. */
  private fits(kept: KeptProgram, program: PluginProgram): boolean {
    return (
      !isFolderProgram(program) &&
      kept.sha256 === program.sha256 &&
      kept.archive === archiveOf(fileOf(program))
    )
  }

  /**
   * The path to start, once the program was found to be what was checked. Null when it is not, or
   * is not the one this computer needs.
   */
  async ready(
    native: PluginNative,
    home: string,
    kept: KeptProgram | null | undefined,
  ): Promise<{ file: string; app: boolean } | null> {
    const program = this.own(native)
    if (!program || !kept) return null
    if (isFolderProgram(program) ? kept.sha256 !== null : !this.fits(kept, program)) return null
    if (!(await this.intact(home, kept))) return null
    const name = program.run ?? plainName(program)
    return {
      file: path.join(home, kept.dir, ...name.split('/')),
      app: program.platform === 'darwin',
    }
  }

  /** Whether every file of a kept program is as it was unpacked, with none more and none less. */
  private async intact(home: string, kept: KeptProgram): Promise<boolean> {
    try {
      const files = await listProgram(path.join(home, kept.dir), this.windows)
      return programHash(files) === kept.hash
    } catch {
      return false
    }
  }

  /** Downloads and checks a program that is needed; nothing of the plugin changes meanwhile. */
  fetch(needed: ProgramNeeded): Promise<void> {
    const key = keyOf(needed)
    let run = this.fetching.get(key)
    if (!run) {
      run = this.bring(needed.program, needed.folder)
        .then((waiting) => {
          const before = this.waiting.get(key)
          this.waiting.set(key, waiting)
          if (before) void this.drop(before.at)
        })
        .finally(() => this.fetching.delete(key))
      this.fetching.set(key, run)
    }
    return run
  }

  /** Lets go of a fetched program that no change took. */
  async release(needed: ProgramNeeded): Promise<void> {
    const key = keyOf(needed)
    const left = this.waiting.get(key)
    this.waiting.delete(key)
    if (left) await this.drop(left.at)
  }

  private get windows(): boolean {
    return this.deps.computer.platform === 'win32'
  }

  private async bring(program: PluginProgram, folder: string | null): Promise<Waiting> {
    const base = path.join(this.deps.root, WAITING)
    await (this.cleaned ??= this.clean(base))
    await mkdir(base, { recursive: true })
    const at = path.join(base, randomUUID())
    await mkdir(at)
    try {
      return isFolderProgram(program)
        ? await this.copied(program, folder, at)
        : await this.downloaded(program, at)
    } catch (error) {
      await this.drop(at)
      if (error instanceof HostError) throw error
      this.deps.log('warn', `Could not get a plugin's program: ${logText(error)}`)
      throw new HostError(
        'unavailable',
        t('plugins.program.notFetched', { reason: (error as Error).message }),
      )
    }
  }

  private async downloaded(program: ReleasedProgram, at: string): Promise<Waiting> {
    const file = `${at}.download`
    const archive = archiveOf(fileOf(program))
    let files: ProgramFile[]
    try {
      await downloadProgram(program, file, { fetch: this.deps.fetch })
      if (archive) files = await unpackProgram(file, archive, at)
      else {
        const name = plainName(program)
        await renameWithRetry(file, path.join(at, name))
        files = [{ path: name, sha256: program.sha256, size: program.size, runs: false }]
      }
    } finally {
      await rm(file, { force: true }).catch(() => {})
    }
    const hash = programHash(await this.runnable(program, at, files))
    // Kept from what was checked, and compared once with what the disk made of it.
    if (hash !== programHash(await listProgram(at, this.windows))) {
      throw new Error(t('plugins.program.notWritten'))
    }
    const waiting = { at, sha256: program.sha256, archive, hash, firstStart: null }
    if (program.platform !== 'darwin') return waiting
    const mac = this.deps.mac ?? { firstStartOf, markDownloaded }
    const app = path.join(at, ...(program.run ?? '').split('/'))
    const firstStart = await mac.firstStartOf(app)
    await mac.markDownloaded(app)
    return { ...waiting, firstStart }
  }

  /** A program its author built here: it was not downloaded, so nothing marks it as that. */
  private async copied(
    program: FolderProgram,
    folder: string | null,
    at: string,
  ): Promise<Waiting> {
    const missing = (): Error => new Error(t('plugins.program.noFile', { path: program.path }))
    if (folder === null) throw missing()
    const root = await realpath(folder)
    const from = await realpath(path.join(root, ...program.path.split('/'))).catch(() => null)
    if (from === null || !from.startsWith(root + path.sep)) throw missing()
    const info = await stat(from)
    const archive = archiveOf(program.path)
    if (info.isDirectory()) {
      if (program.platform !== 'darwin' || archive) throw missing()
      await cp(from, path.join(at, plainName(program)), { recursive: true, verbatimSymlinks: true })
    } else if (archive) await unpackProgram(from, archive, at)
    else await copyFile(from, path.join(at, plainName(program)))
    const files = await listProgram(at, this.windows)
    const hash = programHash(await this.runnable(program, at, files))
    return { at, sha256: null, archive, hash, firstStart: null }
  }

  /**
   * What is started has to be there: an app is a folder, any other program a file, which gets its
   * run bit here. Gives the list of files as they are then.
   */
  private async runnable(
    program: PluginProgram,
    at: string,
    files: readonly ProgramFile[],
  ): Promise<ProgramFile[]> {
    const name = program.run ?? plainName(program)
    const file = path.join(at, ...name.split('/'))
    const info = await lstat(file).catch(() => null)
    const app = program.platform === 'darwin'
    if (!info || !(app ? info.isDirectory() : info.isFile())) {
      throw new Error(t('plugins.program.noRun', { path: name }))
    }
    if (app || this.windows) return [...files]
    await chmod(file, 0o755)
    return files.map((entry) =>
      entry.path === name && !('link' in entry) ? { ...entry, runs: true } : entry,
    )
  }

  /** What an earlier run left waiting is of no use any more. */
  private async clean(base: string): Promise<void> {
    const names = await readdir(base).catch(() => [])
    await Promise.all(names.map((name) => this.drop(path.join(base, name))))
  }

  private async drop(at: string): Promise<void> {
    await rm(at, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }).catch(
      (error: unknown) =>
        this.deps.log('warn', `Could not remove ${path.basename(at)}: ${logText(error)}`),
    )
  }
}
