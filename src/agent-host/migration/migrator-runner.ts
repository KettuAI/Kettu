// On-demand downloader, signature verifier, cache manager, and short-lived isolated read-only Node
// child process runner for `KettuAI/migrate` (`kettu-migrate.mjs`). The helper is released on its
// own: Kettu takes the newest one that a key built into Kettu has signed.
// Designed for direct reuse by both Settings › Import & Migration (#3451) and Unified Import Bot (#6809).

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { NodeRuntime } from '@shared/host-control'
import {
  MIGRATOR_BUNDLE_FILENAME,
  MIGRATOR_GITHUB_URL,
  MIGRATOR_MANIFEST_FILENAME,
  MIGRATOR_MAX_BUNDLE_BYTES,
  MIGRATOR_MAX_MANIFEST_BYTES,
  MIGRATOR_MIN_VERSION,
  MIGRATOR_MIRROR_URL,
  MIGRATOR_SIGNATURE_FILENAME,
  validateMigrationPlanV1,
  validateMigratorManifest,
  type MigrationCacheStatus,
  type MigrationPlanV1,
  type MigrationProgressEvent,
  type MigrationSourceId,
  type MigratorReleaseManifest,
} from '@shared/migration-contract'
import type { Platform } from '@shared/platform'
import { compareReleaseVersions } from '@shared/updates'
import KEYS from '../../main/update-keys.json'
import { verifyUpdateFile } from '../../main/update-sources'
import { HostError, invalidParams } from '../errors'
import type { Env } from '../find-command'
import { t } from '../i18n'
import { fetchThrough } from '../network'
import { isLoopbackHost } from '../proxy-resolve'
import { sanitizeMigrationPlanSecrets } from './secret-scan'

const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30_000
const DEFAULT_SCAN_TIMEOUT_MS = 60_000
const MAX_STDOUT_BYTES = 16 * 1024 * 1024
const MAX_STDERR_BYTES = 256 * 1024
const FORCE_KILL_DELAY_MS = 1_500
const MAX_SIGNATURE_BYTES = 256

/** A signature under either key is accepted, so a key can be replaced without stranding anyone. */
export const MIGRATE_KEYS: readonly string[] = [KEYS.migrate.current, KEYS.migrate.next]
/** The name signed with the manifest, so nothing else signed with these keys passes as one. */
export const MIGRATOR_SIGNED_NAME = 'kettu-migrate/manifest.json'

/** Environment keys safely forwarded to the isolated read-only migrator child process. */
const SAFE_CHILD_ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'PATH',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'ComSpec',
  'LANG',
  'LC_ALL',
  'ORCA_DATA_DIR',
  'T3_DATA_DIR',
  'PASEO_HOME',
] as const

export class MigratorIntegrityError extends Error {
  readonly code = 'untrusted_helper'
  constructor(message: string) {
    super(message)
    this.name = 'MigratorIntegrityError'
  }
}

export class MigratorCancelledError extends Error {
  readonly code = 'cancelled'
  constructor(message = 'Migration scan was cancelled') {
    super(message)
    this.name = 'MigratorCancelledError'
  }
}

export interface MigratorRunnerOptions {
  /** Cache directory for the on-demand script (typically `<userDataPath>/cache/kettu-migrate`). */
  cacheDir: string
  /** Node runtime used to spawn `kettu-migrate.mjs` (electronNodeRuntime on desktop, node on daemon). */
  nodeRuntime: NodeRuntime
  platform: Platform
  /** Optional home dir passed via `--home-dir` when testing or overriding default home. */
  homeDir?: string
  /** Returns proxy-aware environment variables for downloads. */
  getEnv?: () => Env
  /** Whether Kettu's download service may be asked, before GitHub; true by default. */
  useMirror?: () => boolean
  /** The one place to download from, laid out as GitHub's releases (also `KETTU_MIGRATE_BASE_URL`). */
  releaseBaseUrl?: string
  /** The keys a release may be signed with, Kettu's own by default; tests pass theirs. */
  keys?: readonly string[]
  /** Injectable fetch implementation for deterministic unit/integration tests. */
  fetchImpl?: typeof globalThis.fetch
  downloadTimeoutMs?: number
  scanTimeoutMs?: number
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

export interface EnsureMigratorResult {
  bundlePath: string
  manifest: MigratorReleaseManifest
  fromCache: boolean
}

export interface RunMigratorScanOptions {
  scanId: string
  source: MigrationSourceId
  sourceDir?: string
  signal?: AbortSignal
  onProgress?: (event: MigrationProgressEvent) => void
}

export interface RunMigratorScanResult {
  plan: MigrationPlanV1
  manifest: MigratorReleaseManifest
  fromCache: boolean
}

function sha256Hex(buffer: Uint8Array): string {
  return createHash('sha256').update(buffer).digest('hex')
}

/** A manifest whose signature was checked, with the bytes it was made over. */
interface SignedManifest {
  manifest: MigratorReleaseManifest
  bytes: Buffer
  signature: Buffer
}

function matchesManifest(
  bundle: Uint8Array,
  { bundle: expected }: MigratorReleaseManifest,
): boolean {
  return bundle.byteLength === expected.sizeBytes && sha256Hex(bundle) === expected.sha256
}

async function readResponseBounded(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  if (!response.body) {
    const ab = await response.arrayBuffer()
    if (ab.byteLength > maxBytes) {
      throw new Error(`${label} exceeds maximum allowed size (${maxBytes} bytes)`)
    }
    return Buffer.from(ab)
  }
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new Error(`${label} exceeds maximum allowed size (${maxBytes} bytes)`)
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks, total)
}

function buildIsolatedChildEnv(
  nodeRuntime: NodeRuntime,
  baseEnv: NodeJS.ProcessEnv,
  platform: Platform,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  const keys = Object.keys(baseEnv)
  const lookup = (wanted: string): string | undefined => {
    if (platform !== 'win32') return baseEnv[wanted]
    const lower = wanted.toLowerCase()
    const key = keys.find((k) => k.toLowerCase() === lower)
    return key ? baseEnv[key] : undefined
  }
  for (const key of SAFE_CHILD_ENV_KEYS) {
    const val = lookup(key)
    if (val !== undefined) out[key] = val
  }
  if (nodeRuntime.env) {
    for (const [k, v] of Object.entries(nodeRuntime.env)) {
      if (v !== undefined) out[k] = v
    }
  }
  return out
}

function terminateChild(child: ChildProcess): void {
  if (child.exitCode !== null || child.killed) return
  try {
    child.kill('SIGTERM')
  } catch {
    return
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore already exited child.
      }
    }
  }, FORCE_KILL_DELAY_MS)
  timer.unref()
}

export class MigratorRunner {
  private readonly cacheDir: string
  private readonly manifestPath: string
  private readonly signaturePath: string
  private readonly bundlePath: string
  private readonly keys: readonly string[]
  private readonly downloadTimeoutMs: number
  private readonly scanTimeoutMs: number
  private readonly activeScans = new Map<string, AbortController>()

  constructor(private readonly options: MigratorRunnerOptions) {
    this.cacheDir = path.resolve(options.cacheDir)
    this.manifestPath = path.join(this.cacheDir, MIGRATOR_MANIFEST_FILENAME)
    this.bundlePath = path.join(this.cacheDir, MIGRATOR_BUNDLE_FILENAME)
    this.signaturePath = path.join(this.cacheDir, MIGRATOR_SIGNATURE_FILENAME)
    this.keys = options.keys ?? MIGRATE_KEYS
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS
    this.scanTimeoutMs = options.scanTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS
  }

  /** Hosts of older versions say no here, since they could run no published helper. */
  canMigrate(): boolean {
    return this.keys.length > 0
  }

  /** The folders to download from, in order: https, or http from this computer for tests. */
  private releaseUrls(): string[] {
    const own = this.options.releaseBaseUrl?.trim() || process.env.KETTU_MIGRATE_BASE_URL?.trim()
    if (!own) {
      const mirror = this.options.useMirror?.() ?? true
      return mirror ? [MIGRATOR_MIRROR_URL, MIGRATOR_GITHUB_URL] : [MIGRATOR_GITHUB_URL]
    }
    const url = URL.canParse(own) ? new URL(own) : null
    const allowed =
      url?.protocol === 'https:' || (url?.protocol === 'http:' && isLoopbackHost(url.hostname))
    if (!allowed) throw invalidParams(t('migration.helperAddressNotHttps'))
    return [own.replace(/\/+$/, '')]
  }

  /** Reads a manifest only once its signature is known to be good; throws when it is not. */
  private trust(bytes: Buffer, signature: Buffer): SignedManifest {
    if (!verifyUpdateFile(MIGRATOR_SIGNED_NAME, bytes, signature, this.keys)) {
      throw new MigratorIntegrityError(t('migration.helperNotTrusted'))
    }
    const checked = validateMigratorManifest(JSON.parse(bytes.toString('utf8')))
    if (!checked.ok) throw new Error(checked.error)
    if (!(compareReleaseVersions(checked.manifest.version, MIGRATOR_MIN_VERSION) >= 0)) {
      throw new MigratorIntegrityError(
        t('migration.helperTooOld', {
          version: checked.manifest.version,
          min: MIGRATOR_MIN_VERSION,
        }),
      )
    }
    return { manifest: checked.manifest, bytes, signature }
  }

  /** The cached helper when it is signed, whole and unchanged. */
  private async readCache(): Promise<SignedManifest | null> {
    try {
      const [bytes, signature, bundle] = await Promise.all([
        readFile(this.manifestPath),
        readFile(this.signaturePath),
        readFile(this.bundlePath),
      ])
      const signed = this.trust(bytes, signature)
      return matchesManifest(bundle, signed.manifest) ? signed : null
    } catch {
      return null
    }
  }

  private fetcher(): typeof globalThis.fetch {
    if (this.options.fetchImpl) return this.options.fetchImpl
    const getEnv = this.options.getEnv ?? (() => process.env)
    return fetchThrough(getEnv, this.options.platform)
  }

  /** What the cache holds, and whether Kettu would run it. */
  async getCacheStatus(): Promise<MigrationCacheStatus> {
    try {
      const [bundle, bundleStat, signed] = await Promise.all([
        readFile(this.bundlePath),
        stat(this.bundlePath),
        this.readCache(),
      ])
      return {
        cached: true,
        version: signed?.manifest.version ?? null,
        sizeBytes: bundle.byteLength,
        sha256: sha256Hex(bundle),
        verified: signed !== null,
        updatedAt: bundleStat.mtime.toISOString(),
      }
    } catch {
      return {
        cached: false,
        version: null,
        sizeBytes: 0,
        sha256: null,
        verified: false,
        updatedAt: null,
      }
    }
  }

  /** Removes the local on-demand migrator cache directory completely. */
  async clearCache(): Promise<boolean> {
    try {
      await stat(this.cacheDir)
    } catch {
      return false
    }
    await rm(this.cacheDir, { recursive: true, force: true })
    this.options.log?.('info', 'Cleared on-demand kettu-migrate cache')
    return true
  }

  /** Cancels an active scan (download, verify, or child process) immediately. */
  cancelScan(scanId: string): boolean {
    const controller = this.activeScans.get(scanId)
    if (!controller) return false
    controller.abort()
    return true
  }

  /** Cancels all running scans (called during AgentHost shutdown). */
  dispose(): void {
    for (const controller of this.activeScans.values()) {
      controller.abort()
    }
    this.activeScans.clear()
  }

  /**
   * Finds the newest signed release and has its helper in the cache, downloading what is missing.
   * Without a connection, a helper that is already there and still trusted does.
   */
  async ensureMigrator(options: {
    scanId: string
    source: MigrationSourceId
    signal?: AbortSignal
    onProgress?: (event: MigrationProgressEvent) => void
  }): Promise<EnsureMigratorResult> {
    const { scanId, source, signal, onProgress } = options
    const emit = (stage: 'downloading' | 'verifying', percent: number, of?: SignedManifest): void =>
      onProgress?.({
        scanId,
        source,
        stage,
        percent,
        ...(of ? { version: of.manifest.version, sizeBytes: of.manifest.bundle.sizeBytes } : {}),
        ...(of && stage === 'verifying'
          ? { sha256Prefix: of.manifest.bundle.sha256.slice(0, 8) }
          : {}),
      })

    if (signal?.aborted) throw new MigratorCancelledError()
    const releases = this.releaseUrls()
    emit('downloading', 10)

    const cached = await this.readCache()
    let latest: SignedManifest
    try {
      latest = await this.firstOf(releases, async (base) => {
        const from = `${base}/latest/download`
        const [bytes, signature] = await Promise.all([
          this.download(
            `${from}/${MIGRATOR_MANIFEST_FILENAME}`,
            MIGRATOR_MAX_MANIFEST_BYTES,
            signal,
          ),
          this.download(`${from}/${MIGRATOR_SIGNATURE_FILENAME}`, MAX_SIGNATURE_BYTES, signal),
        ])
        return this.trust(bytes, signature)
      })
    } catch (error) {
      if (error instanceof MigratorCancelledError || !cached) throw error
      this.options.log?.('warn', `Using the cached kettu-migrate: ${String(error)}`)
      latest = cached
    }

    // A mirror that is behind never replaces a newer helper that is already here.
    if (cached && compareReleaseVersions(cached.manifest.version, latest.manifest.version) >= 0) {
      emit('verifying', 65, cached)
      return { bundlePath: this.bundlePath, manifest: cached.manifest, fromCache: true }
    }

    emit('downloading', 30, latest)
    const { manifest } = latest
    const bundle = await this.firstOf(releases, async (base) => {
      const bytes = await this.download(
        `${base}/download/v${manifest.version}/${MIGRATOR_BUNDLE_FILENAME}`,
        MIGRATOR_MAX_BUNDLE_BYTES,
        signal,
      )
      if (!matchesManifest(bytes, manifest)) {
        throw new MigratorIntegrityError(t('migration.helperNotTrusted'))
      }
      return bytes
    })
    if (signal?.aborted) throw new MigratorCancelledError()
    await this.writeCache(latest, bundle)
    emit('verifying', 70, latest)
    this.options.log?.(
      'info',
      `Verified kettu-migrate v${manifest.version} (${manifest.bundle.sizeBytes} bytes, sha256=${manifest.bundle.sha256.slice(0, 12)})`,
    )
    return { bundlePath: this.bundlePath, manifest, fromCache: false }
  }

  /** Tries each release folder in order; an untrusted answer is the error shown, if there was one. */
  private async firstOf<T>(
    bases: readonly string[],
    read: (base: string) => Promise<T>,
  ): Promise<T> {
    let refused: MigratorIntegrityError | null = null
    let reason = ''
    for (const base of bases) {
      try {
        return await read(base)
      } catch (error) {
        if (error instanceof MigratorCancelledError) throw error
        if (error instanceof MigratorIntegrityError) refused ??= error
        reason = error instanceof Error ? error.message : String(error)
        this.options.log?.('warn', `kettu-migrate from ${base}: ${reason}`)
      }
    }
    throw refused ?? new HostError('unavailable', t('migration.helperUnreachable', { reason }))
  }

  private async download(url: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
    const timeout = AbortSignal.timeout(this.downloadTimeoutMs)
    try {
      const response = await this.fetcher()(url, {
        method: 'GET',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { Accept: 'application/json, application/javascript, */*' },
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return await readResponseBounded(response, maxBytes, path.posix.basename(url))
    } catch (error) {
      if (signal?.aborted) throw new MigratorCancelledError()
      throw error
    }
  }

  private async writeCache(signed: SignedManifest, bundle: Buffer): Promise<void> {
    await mkdir(this.cacheDir, { recursive: true })
    const files: [string, Buffer][] = [
      [this.bundlePath, bundle],
      [this.manifestPath, signed.bytes],
      [this.signaturePath, signed.signature],
    ]
    for (const [target, bytes] of files) {
      const partial = `${target}.partial-${randomBytes(6).toString('hex')}`
      try {
        await writeFile(partial, bytes)
        await rename(partial, target)
      } catch (error) {
        await rm(partial, { force: true }).catch(() => {})
        throw error
      }
    }
  }

  /**
   * Executes a verified `kettu-migrate.mjs` script in a short-lived isolated read-only Node
   * child process, validates its JSON output against `MigrationPlanV1`, and runs defense-in-depth
   * secret sanitization.
   */
  async scan(scanOptions: RunMigratorScanOptions): Promise<RunMigratorScanResult> {
    const { scanId, source, sourceDir, onProgress } = scanOptions
    // Before any progress, so that a refused scan never shows a download or a check as done.
    this.releaseUrls()
    const controller = new AbortController()
    this.activeScans.set(scanId, controller)
    const onExternalAbort = (): void => controller.abort()
    scanOptions.signal?.addEventListener('abort', onExternalAbort, { once: true })

    try {
      const ensured = await this.ensureMigrator({
        scanId,
        source,
        signal: controller.signal,
        onProgress,
      })

      if (controller.signal.aborted) throw new MigratorCancelledError()

      // Re-verify cached file hash right before spawn (eliminates TOCTOU tampering between verify & exec).
      if (!(await this.readCache())) {
        await this.clearCache().catch(() => {})
        throw new MigratorIntegrityError(t('migration.helperNotTrusted'))
      }

      onProgress?.({
        scanId,
        source,
        stage: 'scanning',
        percent: 80,
        version: ensured.manifest.version,
        sizeBytes: ensured.manifest.bundle.sizeBytes,
        sha256Prefix: ensured.manifest.bundle.sha256.slice(0, 8),
      })

      const rawStdout = await this.runIsolatedChild({
        bundlePath: ensured.bundlePath,
        source,
        sourceDir,
        signal: controller.signal,
      })

      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(rawStdout)
      } catch {
        throw new Error('Migrator produced invalid JSON output')
      }

      const validated = validateMigrationPlanV1(parsedJson)
      if (!validated.ok) {
        throw new Error(`Invalid migration plan: ${validated.error}`)
      }

      const sanitized = sanitizeMigrationPlanSecrets(validated.plan)

      onProgress?.({
        scanId,
        source,
        stage: 'done',
        percent: 100,
        version: ensured.manifest.version,
        sizeBytes: ensured.manifest.bundle.sizeBytes,
        sha256Prefix: ensured.manifest.bundle.sha256.slice(0, 8),
      })

      return {
        plan: sanitized,
        manifest: ensured.manifest,
        fromCache: ensured.fromCache,
      }
    } catch (error) {
      if (error instanceof MigratorCancelledError || controller.signal.aborted) {
        onProgress?.({
          scanId,
          source,
          stage: 'cancelled',
          percent: 0,
        })
        throw error instanceof MigratorCancelledError ? error : new MigratorCancelledError()
      }
      onProgress?.({
        scanId,
        source,
        stage: 'error',
        percent: 0,
        message: error instanceof Error ? error.message : String(error),
      })
      throw error
    } finally {
      scanOptions.signal?.removeEventListener('abort', onExternalAbort)
      this.activeScans.delete(scanId)
    }
  }

  private runIsolatedChild(params: {
    bundlePath: string
    source: MigrationSourceId
    sourceDir?: string
    signal: AbortSignal
  }): Promise<string> {
    return new Promise<string>((resolvePromise, rejectPromise) => {
      const { bundlePath, source, sourceDir, signal } = params
      if (signal.aborted) {
        rejectPromise(new MigratorCancelledError())
        return
      }

      const args = [bundlePath, 'scan', '--source', source, '--json']
      if (sourceDir) args.push('--source-dir', sourceDir)
      if (this.options.homeDir) args.push('--home-dir', this.options.homeDir)

      const env = buildIsolatedChildEnv(
        this.options.nodeRuntime,
        this.options.getEnv?.() ?? process.env,
        this.options.platform,
      )

      const child = spawn(this.options.nodeRuntime.command, args, {
        cwd: this.cacheDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      })

      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let stdoutLen = 0
      let stderrLen = 0
      let settled = false

      const finish = (err: Error | null, output?: string): void => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        signal.removeEventListener('abort', onAbort)
        if (err) rejectPromise(err)
        else resolvePromise(output ?? '')
      }

      const onAbort = (): void => {
        terminateChild(child)
        finish(new MigratorCancelledError())
      }
      signal.addEventListener('abort', onAbort, { once: true })

      const timeout = setTimeout(() => {
        terminateChild(child)
        finish(new Error(`Migrator scan timed out after ${Math.round(this.scanTimeoutMs / 1000)}s`))
      }, this.scanTimeoutMs)
      timeout.unref()

      child.stdout?.on('data', (chunk: Buffer) => {
        if (settled) return
        stdoutLen += chunk.byteLength
        if (stdoutLen > MAX_STDOUT_BYTES) {
          terminateChild(child)
          finish(new Error('Migrator output exceeded maximum size limit'))
          return
        }
        stdoutChunks.push(chunk)
      })

      child.stderr?.on('data', (chunk: Buffer) => {
        if (settled) return
        if (stderrLen < MAX_STDERR_BYTES) {
          const remaining = MAX_STDERR_BYTES - stderrLen
          stderrChunks.push(chunk.subarray(0, remaining))
          stderrLen += Math.min(chunk.byteLength, remaining)
        }
      })

      child.on('error', (err) => {
        finish(new Error(`Failed to launch isolated migrator process: ${err.message}`))
      })

      child.on('close', (code, sig) => {
        if (settled) return
        if (signal.aborted) {
          finish(new MigratorCancelledError())
          return
        }
        if (code !== 0) {
          const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim()
          finish(
            new Error(
              stderrText ||
                `Migrator exited abnormally (code=${String(code)}, signal=${String(sig)})`,
            ),
          )
          return
        }
        finish(null, Buffer.concat(stdoutChunks, stdoutLen).toString('utf8'))
      })
    })
  }
}
