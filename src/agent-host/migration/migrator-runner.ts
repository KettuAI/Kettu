// On-demand downloader, strict SHA-256 verifier, cache manager, and short-lived isolated
// read-only Node child process runner for `KettuAI/migrate` (`kettu-migrate.mjs`).
// Designed for direct reuse by both Settings › Import & Migration (#3451) and Unified Import Bot (#6809).

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { NodeRuntime } from '@shared/host-control'
import {
  MIGRATOR_BUNDLE_FILENAME,
  MIGRATOR_MANIFEST_FILENAME,
  MIGRATOR_MAX_BUNDLE_BYTES,
  MIGRATOR_MAX_MANIFEST_BYTES,
  MIGRATOR_RELEASES_URL,
  PINNED_MIGRATOR,
  validateMigrationPlanV1,
  validateMigratorManifest,
  type MigrationCacheStatus,
  type MigrationPlanV1,
  type MigrationProgressEvent,
  type MigrationSourceId,
  type MigratorReleaseManifest,
  type PinnedMigrator,
} from '@shared/migration-contract'
import type { Platform } from '@shared/platform'
import { HostError, invalidParams } from '../errors'
import type { Env } from '../find-command'
import { t } from '../i18n'
import { proxyFetch } from '../proxy-fetch'
import { isLoopbackHost } from '../proxy-resolve'
import { sanitizeMigrationPlanSecrets } from './secret-scan'

const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30_000
const DEFAULT_SCAN_TIMEOUT_MS = 60_000
const MAX_STDOUT_BYTES = 16 * 1024 * 1024
const MAX_STDERR_BYTES = 256 * 1024
const FORCE_KILL_DELAY_MS = 1_500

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
  readonly code = 'sha256_mismatch'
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
  /** Base URL for `manifest.json` and `kettu-migrate.mjs` (overridable via `KETTU_MIGRATE_BASE_URL`). */
  releaseBaseUrl?: string
  /** The helper to run, `PINNED_MIGRATOR` by default; tests pass their own. */
  pinned?: PinnedMigrator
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

/** A pinned helper whose size and SHA-256 are both known. */
interface TrustedMigrator extends PinnedMigrator {
  sizeBytes: number
  sha256: string
}

function sha256Hex(buffer: Uint8Array): string {
  return createHash('sha256').update(buffer).digest('hex')
}

function isPinnedBundle(bytes: Uint8Array, pinned: PinnedMigrator): boolean {
  return bytes.byteLength === pinned.sizeBytes && sha256Hex(bytes) === pinned.sha256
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
  private readonly bundlePath: string
  private readonly pinned: PinnedMigrator
  private readonly downloadTimeoutMs: number
  private readonly scanTimeoutMs: number
  private readonly activeScans = new Map<string, AbortController>()

  constructor(private readonly options: MigratorRunnerOptions) {
    this.cacheDir = path.resolve(options.cacheDir)
    this.manifestPath = path.join(this.cacheDir, MIGRATOR_MANIFEST_FILENAME)
    this.bundlePath = path.join(this.cacheDir, MIGRATOR_BUNDLE_FILENAME)
    this.pinned = options.pinned ?? PINNED_MIGRATOR
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS
    this.scanTimeoutMs = options.scanTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS
  }

  /** The helper this version of Kettu may run; throws when it carries no checksum for one. */
  private trustedMigrator(): TrustedMigrator {
    const { sizeBytes, sha256 } = this.pinned
    if (sizeBytes === null || sha256 === null) {
      throw new HostError('unavailable', t('migration.helperNotTrusted'))
    }
    return { ...this.pinned, sizeBytes, sha256 }
  }

  /** The folder the helper is downloaded from: https, or http from this computer for tests. */
  private releaseBaseUrl(): string {
    const envOverride = process.env.KETTU_MIGRATE_BASE_URL?.trim()
    const raw =
      this.options.releaseBaseUrl?.trim() ||
      envOverride ||
      `${MIGRATOR_RELEASES_URL}/${this.pinned.tag}`
    const url = URL.canParse(raw) ? new URL(raw) : null
    const allowed =
      url?.protocol === 'https:' || (url?.protocol === 'http:' && isLoopbackHost(url.hostname))
    if (!allowed) throw invalidParams(t('migration.helperAddressNotHttps'))
    return raw.replace(/\/+$/, '')
  }

  private fetcher(): typeof globalThis.fetch {
    if (this.options.fetchImpl) return this.options.fetchImpl
    const getEnv = this.options.getEnv ?? (() => process.env)
    return proxyFetch(getEnv, this.options.platform)
  }

  /** Inspects the cached `kettu-migrate.mjs` and checks it against the pinned size and SHA-256. */
  async getCacheStatus(): Promise<MigrationCacheStatus> {
    try {
      const [manifestRaw, bundleBytes, bundleStat] = await Promise.all([
        readFile(this.manifestPath, 'utf8'),
        readFile(this.bundlePath),
        stat(this.bundlePath),
      ])
      const parsed = validateMigratorManifest(JSON.parse(manifestRaw))
      if (!parsed.ok) {
        return {
          cached: false,
          version: null,
          sizeBytes: 0,
          sha256: null,
          verified: false,
          updatedAt: null,
        }
      }
      return {
        cached: true,
        version: parsed.manifest.version,
        sizeBytes: bundleBytes.byteLength,
        sha256: sha256Hex(bundleBytes),
        verified: isPinnedBundle(bundleBytes, this.pinned),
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
   * Fetches `manifest.json` and `kettu-migrate.mjs` on demand, checks both against the pinned
   * size and SHA-256 before trusting or caching the bundle, and deletes any corrupt/mismatched
   * partial file immediately.
   */
  async ensureMigrator(options: {
    scanId: string
    source: MigrationSourceId
    signal?: AbortSignal
    onProgress?: (event: MigrationProgressEvent) => void
  }): Promise<EnsureMigratorResult> {
    const { scanId, source, signal, onProgress } = options
    const emit = (patch: Omit<MigrationProgressEvent, 'scanId' | 'source'>): void => {
      onProgress?.({ scanId, source, ...patch })
    }

    if (signal?.aborted) throw new MigratorCancelledError()

    const trusted = this.trustedMigrator()
    const baseUrl = this.releaseBaseUrl()

    emit({ stage: 'downloading', percent: 10 })

    const doFetch = this.fetcher()

    const fetchWithTimeout = async (
      url: string,
      label: string,
      maxBytes: number,
    ): Promise<Buffer> => {
      const timeoutController = new AbortController()
      const timer = setTimeout(() => timeoutController.abort(), this.downloadTimeoutMs)
      const onOuterAbort = (): void => timeoutController.abort()
      signal?.addEventListener('abort', onOuterAbort, { once: true })
      try {
        const response = await doFetch(url, {
          method: 'GET',
          signal: timeoutController.signal,
          headers: { Accept: 'application/json, application/javascript, */*' },
        })
        if (!response.ok) {
          throw new Error(`Failed to fetch ${label}: HTTP ${response.status}`)
        }
        return await readResponseBounded(response, maxBytes, label)
      } catch (error) {
        if (signal?.aborted) throw new MigratorCancelledError()
        throw error
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onOuterAbort)
      }
    }

    const manifestUrl = `${baseUrl}/${MIGRATOR_MANIFEST_FILENAME}`
    const manifestBytes = await fetchWithTimeout(
      manifestUrl,
      MIGRATOR_MANIFEST_FILENAME,
      MIGRATOR_MAX_MANIFEST_BYTES,
    )
    let parsedManifestJson: unknown
    try {
      parsedManifestJson = JSON.parse(manifestBytes.toString('utf8'))
    } catch {
      throw new Error('Migrator manifest.json is not valid JSON')
    }
    const manifestCheck = validateMigratorManifest(parsedManifestJson)
    if (!manifestCheck.ok) {
      throw new Error(manifestCheck.error)
    }
    const manifest = manifestCheck.manifest
    if (
      manifest.version !== trusted.version ||
      manifest.bundle.sizeBytes !== trusted.sizeBytes ||
      manifest.bundle.sha256 !== trusted.sha256
    ) {
      throw new MigratorIntegrityError(
        `The downloaded manifest does not describe kettu-migrate v${trusted.version} (sha256 ${trusted.sha256.slice(0, 12)}…), the only one this version of Kettu runs`,
      )
    }

    if (signal?.aborted) throw new MigratorCancelledError()

    // Check whether an already-cached bundle is the pinned one.
    try {
      const cachedBytes = await readFile(this.bundlePath)
      if (isPinnedBundle(cachedBytes, trusted)) {
        await mkdir(this.cacheDir, { recursive: true })
        await writeFile(this.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
        emit({
          stage: 'verifying',
          percent: 65,
          version: manifest.version,
          sizeBytes: manifest.bundle.sizeBytes,
          sha256Prefix: manifest.bundle.sha256.slice(0, 8),
        })
        return { bundlePath: this.bundlePath, manifest, fromCache: true }
      }
    } catch {
      // Cache miss — proceed to download on demand.
    }

    emit({
      stage: 'downloading',
      percent: 30,
      version: manifest.version,
      sizeBytes: manifest.bundle.sizeBytes,
    })

    const bundleUrl = `${baseUrl}/${manifest.bundle.filename}`
    const bundleBytes = await fetchWithTimeout(
      bundleUrl,
      manifest.bundle.filename,
      MIGRATOR_MAX_BUNDLE_BYTES,
    )

    if (signal?.aborted) throw new MigratorCancelledError()

    await mkdir(this.cacheDir, { recursive: true })
    const partialPath = path.join(
      this.cacheDir,
      `${MIGRATOR_BUNDLE_FILENAME}.partial-${randomBytes(6).toString('hex')}`,
    )

    try {
      await writeFile(partialPath, bundleBytes)

      emit({
        stage: 'verifying',
        percent: 60,
        version: manifest.version,
        sizeBytes: bundleBytes.byteLength,
      })

      // Strictly re-read and hash the written partial file before ever moving it into place.
      const diskBytes = await readFile(partialPath)
      const actualSha = sha256Hex(diskBytes)

      if (diskBytes.byteLength !== trusted.sizeBytes) {
        throw new MigratorIntegrityError(
          `Migrator size mismatch: expected ${trusted.sizeBytes} bytes, got ${diskBytes.byteLength} bytes`,
        )
      }
      if (actualSha !== trusted.sha256) {
        throw new MigratorIntegrityError(
          `SHA-256 verification failed for ${manifest.bundle.filename}: expected ${trusted.sha256.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…`,
        )
      }

      if (signal?.aborted) throw new MigratorCancelledError()

      await rename(partialPath, this.bundlePath)
      await writeFile(this.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

      emit({
        stage: 'verifying',
        percent: 70,
        version: manifest.version,
        sizeBytes: manifest.bundle.sizeBytes,
        sha256Prefix: actualSha.slice(0, 8),
      })

      this.options.log?.(
        'info',
        `Verified kettu-migrate v${manifest.version} (${manifest.bundle.sizeBytes} bytes, sha256=${actualSha.slice(0, 12)})`,
      )
      return { bundlePath: this.bundlePath, manifest, fromCache: false }
    } catch (error) {
      // Hard safety guarantee: delete any unverified or partial bundle immediately.
      await rm(partialPath, { force: true }).catch(() => {})
      throw error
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
    const trusted = this.trustedMigrator()
    this.releaseBaseUrl()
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
      const preExecBytes = await readFile(ensured.bundlePath)
      if (!isPinnedBundle(preExecBytes, trusted)) {
        await this.clearCache().catch(() => {})
        throw new MigratorIntegrityError(
          'Cached migrator failed pre-execution SHA-256 verification and was deleted',
        )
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
