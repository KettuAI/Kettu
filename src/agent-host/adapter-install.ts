// Installs the ACP adapters from npm into the data directory, once per version or update, so a
// launch runs `node <entry>` with no registry round trip.

import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { spawnArguments, type SpawnImpl } from './agent-process'
import { failureLine } from './failure-output'
import { needsShell, type Env } from './find-command'
import { staleInstalls } from './harness-versions'
import { t } from './i18n'
import { processControl, QUIT_REASON, type ProcessControl, type ToolOptions } from './process-tree'
import { redactCredentialsInText } from './proxy-resolve'
import { TextRing } from './ring'
import {
  DEFAULT_SPAWN_BUSY_RETRY_DELAYS_MS,
  isTransientSpawnBusyFailure,
  sleepWithAbort,
} from './spawn-retry'
import { compareVersions } from './versions'

export const INSTALLED_FILE = 'installed.json'
export const PARTIAL_PREFIX = '.partial-'
/** Default upper bound on retained `stdout` bytes in `runProgram`. */
export const DEFAULT_MAX_STDOUT_BYTES = 8 * 1024 * 1024

/** Every word is a constant, so an `npm.cmd` may run through cmd.exe. */
export const NPM_INSTALL_ARGS = [
  'install',
  '--omit=dev',
  '--ignore-scripts',
  '--no-audit',
  '--no-fund',
  '--no-update-notifier',
  '--loglevel=http',
] as const

/** Leaves out the platform packages that hold the adapter's own CLI, its only optional ones. */
export const OMIT_CLI_ARG = '--omit=optional'

export interface InstalledRecord {
  package: string
  version: string
  node: string | null
  npm: string | null
  installedAt: number
  withoutCli?: true
}

/** An install is named by its `installed.json`, not its directory, so one version can have two. */
export interface InstalledAdapter {
  version: string
  dir: string
  /** The absolute path to the package's bin entry. */
  entry: string
  installedAt: number
  /** Installed without the CLI it brings, which the user's own CLI replaces. */
  withoutCli?: true
}

function isRecord(value: unknown): value is InstalledRecord {
  const r = value as InstalledRecord | null
  return (
    typeof r === 'object' &&
    r !== null &&
    typeof r.package === 'string' &&
    typeof r.version === 'string' &&
    typeof r.installedAt === 'number'
  )
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as unknown
  } catch {
    return null
  }
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}

/**
 * The package's `bin`: its only entry, or the one named after the package without its scope. A
 * library without one, which the host loads instead of running, gives its `main`.
 */
export async function binEntry(dir: string, packageName: string): Promise<string | null> {
  const packageDir = path.join(dir, 'node_modules', packageName)
  const manifest = (await readJson(path.join(packageDir, 'package.json'))) as {
    bin?: string | Record<string, string>
    main?: string
  } | null
  const bin = manifest?.bin
  let relative: string | undefined
  if (typeof bin === 'string') relative = bin
  else if (bin && typeof bin === 'object') {
    const entries = Object.values(bin)
    relative = entries.length === 1 ? entries[0] : bin[packageName.replace(/^@[^/]+\//, '')]
  } else if (bin === undefined) relative = manifest?.main
  if (typeof relative !== 'string') return null
  const entry = path.resolve(packageDir, relative)
  const inside = path.relative(packageDir, entry)
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return null
  return (await isFile(entry)) ? entry : null
}

/** The install in `dir`, if it is complete and holds this package. */
export async function readInstall(
  dir: string,
  packageName: string,
): Promise<InstalledAdapter | null> {
  const record = await readJson(path.join(dir, INSTALLED_FILE))
  if (!isRecord(record) || record.package !== packageName) return null
  const entry = await binEntry(dir, packageName)
  if (!entry) return null
  const install = { version: record.version, dir, entry, installedAt: record.installedAt }
  return record.withoutCli === true ? { ...install, withoutCli: true } : install
}

/** Older first: by version, then by install time, so a later install of one version wins. */
export function compareInstalls(a: InstalledAdapter, b: InstalledAdapter): number {
  return compareVersions(a.version, b.version) || a.installedAt - b.installedAt
}

async function installDirs(root: string, agentId: string): Promise<string[]> {
  try {
    const names = await readdir(path.join(root, agentId))
    return names.filter((name) => !name.startsWith(PARTIAL_PREFIX))
  } catch {
    return []
  }
}

/** Installed versions of the package, newest first. */
export async function listInstalled(
  root: string,
  agentId: string,
  packageName: string,
): Promise<InstalledAdapter[]> {
  const names = await installDirs(root, agentId)
  const found = await Promise.all(
    names.map((name) => readInstall(path.join(root, agentId, name), packageName)),
  )
  return found.filter((adapter) => adapter !== null).sort((a, b) => compareInstalls(b, a))
}

/**
 * Deletes the installs `staleInstalls` names once `keep` runs, so the one before it stays to fall
 * back to, and directories that hold no complete install; returns the directory names removed.
 */
export async function removeStaleInstalls(
  root: string,
  agentId: string,
  packageName: string,
  keep: InstalledAdapter,
): Promise<string[]> {
  const found = await Promise.all(
    (await installDirs(root, agentId)).map(async (name) => {
      const dir = path.join(root, agentId, name)
      return { name, dir, install: await readInstall(dir, packageName) }
    }),
  )
  const installs = found.flatMap(({ install }) => (install ? [install] : []))
  const stale = new Set(staleInstalls(installs, keep).map((install) => install.dir))
  const removed = found
    .filter(({ dir, install }) => (install ? stale.has(dir) : dir !== keep.dir))
    .map(({ name }) => name)
  await Promise.all(
    removed.map((name) => rm(path.join(root, agentId, name), { recursive: true, force: true })),
  )
  return removed
}

/** What an install recorded, for diagnostics. */
export async function readInstallFiles(
  dir: string,
): Promise<{ installed: unknown; lock: unknown }> {
  const [installed, lock] = await Promise.all([
    readJson(path.join(dir, INSTALLED_FILE)),
    readJson(path.join(dir, 'package-lock.json')),
  ])
  return { installed, lock }
}

/** Deletes one install, for a reinstall. */
export async function removeInstall(dir: string): Promise<void> {
  await removeTree(dir)
}

/**
 * Deletes a directory npm just wrote to. On Windows a virus scan or npm's own child may hold a
 * file for a moment, so EBUSY and EPERM are retried, as for the rename below.
 */
export async function removeTree(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

export interface ProgramRun {
  code: number | null
  signal: string | null
  /** Set when the process could not be started at all. */
  error?: string
  /** Optional errno code (such as `EBUSY`, `ETXTBSY`, or `ENOENT`) when spawning failed. */
  errorCode?: string
  timedOut: boolean
  aborted: boolean
  output: TextRing
  stdout: string
  /** True when `stdout` reached `maxStdoutBytes` and subsequent chunks were dropped. */
  stdoutTruncated?: boolean
}

export type NpmRun = ProgramRun

export interface ProgramOptions {
  /** An absolute path; its arguments are constants, so a `.cmd` may run through cmd.exe. */
  program: string
  args: readonly string[]
  cwd: string
  env: Env
  platform: Platform
  timeoutMs: number
  signal?: AbortSignal
  /** Maximum UTF-8 bytes retained in `ProgramRun.stdout` (0 skips capture). Defaults to 8 MiB. */
  maxStdoutBytes?: number
  onOutput?(text: string): void
  /** Receives each UTF-8 stdout chunk without stderr interleaving. */
  onStdout?(text: string): void
  /** Written to its stdin, which is closed after it; stdin is closed at once without it. */
  input?: string
  /** Keep stdin open after writing `input` until the process exits, times out, or aborts. */
  keepStdinOpen?: boolean
  /** The process tools that stop it; tests pass their own. */
  control?: ProcessControl
  /** Optional `child_process.spawn` override for tests. */
  spawnImpl?: SpawnImpl
  /** Bounded backoff delays (ms) when spawn fails with transient `EBUSY`/`ETXTBSY`. */
  retryDelaysMs?: readonly number[]
  /** Optional abortable sleep override for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean>
}

export interface NpmOptions extends Omit<ProgramOptions, 'program'> {
  npm: string
}

/** Ends a program and what it started: its group on macOS and Linux, its tree on Windows. */
function stopTree(
  pid: number,
  platform: Platform,
  exited: Promise<unknown>,
  tools: ToolOptions,
  control: ProcessControl = processControl(platform),
): void {
  if (platform === 'win32') {
    void control.taskkill([pid], tools).catch(() => {})
    return
  }
  const signal = (name: NodeJS.Signals): void => {
    try {
      process.kill(-pid, name)
    } catch {
      // Already gone.
    }
  }
  signal('SIGTERM')
  const timer = setTimeout(() => signal('SIGKILL'), 3_000)
  void exited.then(() => clearTimeout(timer))
}

function cleanupFailedProgramChild(child: ChildProcess): void {
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    if (!stream) continue
    stream.removeAllListeners()
    stream.on('error', () => {})
    if (!stream.destroyed) stream.destroy()
  }
  child.removeAllListeners()
  child.on('error', () => {})
}

type ProgramAttemptResult =
  | { kind: 'done'; code: number | null; signal: string | null }
  | { kind: 'spawn-error'; error: string; errorCode?: string }

/** Returns the longest valid UTF-8 prefix of `text` fitting within `maxBytes`. */
function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  let endCodeUnits = Math.min(text.length, maxBytes)
  if (endCodeUnits < text.length) {
    const lastCode = text.charCodeAt(endCodeUnits - 1)
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) endCodeUnits -= 1
  }
  const prefix = endCodeUnits === text.length ? text : text.slice(0, endCodeUnits)
  const buf = Buffer.from(prefix, 'utf8')
  if (buf.byteLength <= maxBytes) return prefix
  let end = maxBytes
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1
  return buf.subarray(0, end).toString('utf8')
}

/**
 * Runs a tool such as npm, brew, or a harness CLI to its end, its time limit, or the signal's
 * abort. Retries transient `EBUSY`/`ETXTBSY` spawn errors within the overall timeout budget.
 */
export async function runProgram(options: ProgramOptions): Promise<ProgramRun> {
  const { platform } = options
  const output = new TextRing(16 * 1024)
  const maxStdoutBytes =
    options.maxStdoutBytes !== undefined && Number.isFinite(options.maxStdoutBytes)
      ? Math.max(0, Math.floor(options.maxStdoutBytes))
      : DEFAULT_MAX_STDOUT_BYTES
  const stdoutChunks: string[] = []
  let stdoutBytes = 0
  let stdoutTruncated = false
  let timedOut = false
  let aborted = false
  const makeRun = (
    base: Omit<ProgramRun, 'timedOut' | 'aborted' | 'output' | 'stdout' | 'stdoutTruncated'>,
  ): ProgramRun => ({
    ...base,
    timedOut,
    aborted,
    output,
    stdout: stdoutChunks.length > 0 ? stdoutChunks.join('') : '',
    ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
  })
  if (options.signal?.aborted) {
    aborted = true
    return makeRun({ code: null, signal: null })
  }

  const spawnFn = options.spawnImpl ?? spawn
  const delays = options.retryDelaysMs ?? DEFAULT_SPAWN_BUSY_RETRY_DELAYS_MS
  const sleep = options.sleep ?? sleepWithAbort
  const attemptAbort = new AbortController()

  const timer = setTimeout(() => {
    timedOut = true
    attemptAbort.abort()
  }, options.timeoutMs)
  const onExternalAbort = (): void => {
    aborted = true
    attemptAbort.abort()
  }
  options.signal?.addEventListener('abort', onExternalAbort, { once: true })

  const runOnce = (): Promise<ProgramAttemptResult> =>
    new Promise<ProgramAttemptResult>((resolve) => {
      stdoutChunks.length = 0
      stdoutBytes = 0
      stdoutTruncated = false
      let child: ChildProcessWithoutNullStreams
      try {
        const { file, args, windowsVerbatimArguments } = spawnArguments({
          command: options.program,
          args: [...options.args],
          shell: needsShell(options.program, platform),
        })
        child = spawnFn(file, args, {
          cwd: options.cwd,
          env: options.env as NodeJS.ProcessEnv,
          stdio: 'pipe',
          detached: platform !== 'win32',
          windowsHide: true,
          windowsVerbatimArguments,
        }) as ChildProcessWithoutNullStreams
      } catch (error) {
        // Node throws instead of emitting `error` when a start fails for any reason but a missing or
        // forbidden file, such as a locked binary (`spawn EBUSY`) or one Windows cannot run (`spawn UNKNOWN`).
        const message = error instanceof Error ? error.message : String(error)
        const code = (error as NodeJS.ErrnoException).code
        resolve({
          kind: 'spawn-error',
          error: message,
          ...(typeof code === 'string' && code ? { errorCode: code } : {}),
        })
        return
      }

      let settled = false
      // A program that exits before reading it all closes the pipe, which is no failure of ours.
      child.stdin?.on('error', () => {})
      if (options.keepStdinOpen) {
        if (options.input !== undefined) child.stdin?.write(options.input)
      } else {
        child.stdin?.end(options.input)
      }
      const exited = new Promise<void>((done) => child.once('close', () => done()))
      const take = (text: string): void => {
        output.push(text)
        options.onOutput?.(text)
      }
      const onStdout = (text: string): void => {
        if (!stdoutTruncated && text.length > 0) {
          if (maxStdoutBytes === 0) {
            stdoutTruncated = true
          } else {
            const chunkBytes = Buffer.byteLength(text, 'utf8')
            if (stdoutBytes + chunkBytes <= maxStdoutBytes) {
              stdoutChunks.push(text)
              stdoutBytes += chunkBytes
            } else {
              const remaining = maxStdoutBytes - stdoutBytes
              const kept = sliceUtf8Bytes(text, remaining)
              if (kept.length > 0) {
                stdoutChunks.push(kept)
                stdoutBytes += Buffer.byteLength(kept, 'utf8')
              }
              stdoutTruncated = true
            }
          }
        }
        options.onStdout?.(text)
        take(text)
      }
      child.stdout?.setEncoding('utf8').on('data', onStdout)
      child.stderr?.setEncoding('utf8').on('data', take)

      const stop = (tools: ToolOptions): void => {
        if (options.keepStdinOpen && child.stdin && !child.stdin.writableEnded) child.stdin.end()
        if (child.pid) stopTree(child.pid, platform, exited, tools, options.control)
      }
      const onAttemptAbort = (): void => {
        stop({ quitting: aborted && options.signal?.reason === QUIT_REASON })
      }
      const cleanup = (): void => {
        attemptAbort.signal.removeEventListener('abort', onAttemptAbort)
        child.off('error', onError)
        child.off('close', onClose)
        child.stdout?.off('data', onStdout)
        child.stderr?.off('data', take)
      }
      const finish = (result: ProgramAttemptResult): void => {
        if (settled) return
        settled = true
        cleanup()
        if (result.kind === 'spawn-error') cleanupFailedProgramChild(child)
        resolve(result)
      }
      const onError = (error: Error): void => {
        if (!child.pid) {
          const code = (error as NodeJS.ErrnoException).code
          finish({
            kind: 'spawn-error',
            error: error.message,
            ...(typeof code === 'string' && code ? { errorCode: code } : {}),
          })
        }
      }
      const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
        finish({ kind: 'done', code, signal })
      }

      attemptAbort.signal.addEventListener('abort', onAttemptAbort, { once: true })
      child.once('error', onError)
      child.once('close', onClose)
      if (attemptAbort.signal.aborted) onAttemptAbort()
    })

  try {
    for (let attempt = 0; ; attempt++) {
      if (aborted || timedOut) {
        return makeRun({ code: null, signal: null })
      }
      const result = await runOnce()
      if (result.kind === 'done') {
        return makeRun({ code: result.code, signal: result.signal })
      }
      if (aborted || timedOut) {
        return makeRun({ code: null, signal: null })
      }
      if (isTransientSpawnBusyFailure(result.errorCode, result.error) && attempt < delays.length) {
        const waited = await sleep(delays[attempt]!, attemptAbort.signal)
        if (!waited || aborted || timedOut) {
          return makeRun({ code: null, signal: null })
        }
        continue
      }
      return makeRun({
        code: null,
        signal: null,
        error: result.error,
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      })
    }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onExternalAbort)
  }
}

export function runNpm(options: NpmOptions): Promise<NpmRun> {
  const { npm, ...rest } = options
  return runProgram({ ...rest, program: npm })
}

/** npm's own error lines, else the line that names the error, else the last lines of the output. */
export function npmFailure(output: TextRing): string {
  const lines = output.lastLines(40)
  const errors = lines.filter((line) => /^npm (error|ERR!)/.test(line))
  if (errors.length > 0) return redactCredentialsInText(errors.slice(-3).join(' '))
  return redactCredentialsInText(
    failureLine(output.lastLines(Infinity)) ?? lines.slice(-3).join(' '),
  )
}

/** Why a run did not succeed, or null when it exited with 0; the tool's part stays in English. */
export function programFailure(name: string, run: ProgramRun, timeoutMs: number): string | null {
  if (run.aborted) return t('agent.installStopped')
  if (run.timedOut) {
    return timeoutMs >= 60_000
      ? t('agent.program.timedOutMinutes', { name, minutes: Math.round(timeoutMs / 60_000) })
      : t('agent.program.timedOutSeconds', { name, seconds: timeoutMs / 1000 })
  }
  if (run.error) return t('agent.program.notStarted', { name, error: run.error })
  if (run.code === 0) return null
  const detail = npmFailure(run.output)
  return (
    run.signal
      ? t('agent.program.stopped', { name, signal: run.signal, detail })
      : t('agent.program.exited', { name, code: String(run.code), detail })
  ).trim()
}

const RETRYABLE = new Set(['EPERM', 'EACCES', 'EBUSY'])

/** Windows may hold a fresh file open for a moment, for a virus scan; npm retries the same way. */
export async function renameWithRetry(from: string, to: string, platform: Platform): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (platform !== 'win32' || !RETRYABLE.has(code) || attempt >= 5) throw error
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt))
    }
  }
}

/** Partial directories older than this belong to no install still running. */
export async function removeStalePartials(dir: string, olderThanMs: number): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[])
  await Promise.all(
    names
      .filter((name) => name.startsWith(PARTIAL_PREFIX))
      .map(async (name) => {
        const full = path.join(dir, name)
        const info = await stat(full).catch(() => null)
        if (info && Date.now() - info.mtimeMs > olderThanMs) {
          await rm(full, { recursive: true, force: true })
        }
      }),
  )
}

export interface InstallOptions {
  /** `<userData>/agents`. */
  root: string
  agentId: string
  package: string
  version: string
  /** What `package.json` asks npm for: the version, or a local tarball in tests. */
  spec?: string
  npm: string
  nodeVersion: string | null
  platform: Platform
  env: Env
  timeoutMs: number
  signal?: AbortSignal
  onOutput?(text: string): void
  /**
   * Installs beside an existing install of the same version, in `<version>~<installedAt>`, as an
   * update does when a fresh install of the version brings a newer CLI.
   */
  alongside?: boolean
  /** Leaves out the CLI the adapter brings, since the user's own runs instead. */
  withoutCli?: boolean
}

/**
 * Installs one version in a partial directory and renames it into place once complete, so an
 * install directory is either whole or absent.
 */
export async function installAdapter(options: InstallOptions): Promise<InstalledAdapter> {
  const { root, agentId, platform } = options
  const agentDir = path.join(root, agentId)
  await mkdir(agentDir, { recursive: true })
  await removeStalePartials(agentDir, options.timeoutMs)
  const partial = path.join(agentDir, `${PARTIAL_PREFIX}${randomBytes(6).toString('hex')}`)
  await mkdir(partial)
  const run = (
    args: readonly string[],
    timeoutMs: number,
    progress: boolean,
    maxStdoutBytes?: number,
  ): Promise<NpmRun> =>
    runNpm({
      npm: options.npm,
      args,
      cwd: partial,
      env: options.env,
      platform,
      timeoutMs,
      ...(maxStdoutBytes !== undefined ? { maxStdoutBytes } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(progress && options.onOutput ? { onOutput: options.onOutput } : {}),
    })
  try {
    const probe = await run(['--version'], 30_000, false)
    if (probe.aborted) throw new Error(t('agent.installStopped'))
    if (probe.error) {
      throw new Error(t('agent.program.notStarted', { name: 'npm', error: probe.error }))
    }
    const npmVersion = probe.code === 0 ? probe.stdout.trim() || null : null
    await writeFile(
      path.join(partial, 'package.json'),
      `${JSON.stringify(
        {
          name: `kettu-${agentId}`,
          private: true,
          dependencies: { [options.package]: options.spec ?? options.version },
        },
        null,
        2,
      )}\n`,
    )
    const args = options.withoutCli ? [...NPM_INSTALL_ARGS, OMIT_CLI_ARG] : NPM_INSTALL_ARGS
    const result = await run(args, options.timeoutMs, true, 0)
    const failure = programFailure('npm', result, options.timeoutMs)
    if (failure) throw new Error(failure)
    if (!(await binEntry(partial, options.package))) {
      throw new Error(t('agent.noProgram', { name: options.package }))
    }
    const record: InstalledRecord = {
      package: options.package,
      version: options.version,
      node: options.nodeVersion,
      npm: npmVersion,
      installedAt: Date.now(),
      ...(options.withoutCli ? { withoutCli: true as const } : {}),
    }
    await writeFile(path.join(partial, INSTALLED_FILE), `${JSON.stringify(record, null, 2)}\n`)
    let target = path.join(agentDir, options.version)
    if (options.alongside && (await stat(target).catch(() => null))) {
      target = path.join(agentDir, `${options.version}~${record.installedAt}`)
      await renameWithRetry(partial, target, platform)
    } else {
      try {
        await renameWithRetry(partial, target, platform)
      } catch (error) {
        // Another instance finished the same version first; an incomplete one is replaced.
        const existing = await readInstall(target, options.package)
        if (existing?.version === options.version) {
          await removeTree(partial)
          return existing
        }
        if (!(await stat(target).catch(() => null))) throw error
        await removeTree(target)
        await renameWithRetry(partial, target, platform)
      }
    }
    const installed = await readInstall(target, options.package)
    if (installed?.version !== options.version) {
      throw new Error(
        t('agent.incompleteInstall', { name: `${options.package} ${options.version}` }),
      )
    }
    return installed
  } catch (error) {
    // A partial left behind anyway goes with the stale ones at a later install.
    await removeTree(partial).catch(() => {})
    throw error
  }
}
