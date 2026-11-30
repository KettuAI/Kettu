// Direct release-manifest installer and in-place updater for single-binary CLIs (such as
// Antigravity's `agy`). Fetches the vendor's platform JSON manifest (`{ version, url, sha512 }`),
// streams the payload through the host's proxy-aware fetch while verifying SHA-512, extracts the
// binary when shipped as a `.tar.gz`, and atomically replaces the active target path (whether
// user-chosen or default).

import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { chmod, mkdir, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import type { Platform } from '@shared/platform'
import { renameWithRetry } from './adapter-install'
import { getEnv, type Env } from './find-command'
import { t } from './i18n'
import { proxyFetch, type Fetch } from './proxy-fetch'
import { readLimited } from './registry'
import { normalizeVersion } from './versions'

const MIB = 1024 * 1024
/** How many bytes a download grows between two progress lines. */
const REPORT_BYTES = 4 * MIB
/** Release manifests are tiny JSON documents; refuse anything far larger. */
const MAX_MANIFEST_BYTES = 256 * 1024
/** Exact lowercase/uppercase hex length of a SHA-512 digest. */
const SHA512_HEX = /^[0-9a-f]{128}$/i

const AGY_MANIFEST_ORIGIN = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app'
const AGY_ALLOWED_DOWNLOAD_HOSTS = new Set([
  'storage.googleapis.com',
  'antigravity-cli-auto-updater-974169037036.us-central1.run.app',
])

export interface ManifestBinaryRelease {
  version: string
  url: string
  sha512: string
}

export interface ManifestBinarySpec {
  /** HTTPS release manifest URLs for this platform and architecture, tried in order. */
  urls(platform: Platform, arch: string): readonly string[]
  /** Parses `{ version, url, sha512 }` from a manifest JSON body. */
  parse(body: string): ManifestBinaryRelease | null
  /** Executable filename inside `.tar.gz` archives (e.g. `antigravity`). */
  archiveEntry: string
  /** Default install target path when installing fresh rather than replacing an existing copy. */
  defaultTarget(env: Env, platform: Platform, home: string): string
}

export interface ManifestBinaryInstallOptions {
  /** Display name of the agent, used in error messages. */
  name: string
  spec: ManifestBinarySpec
  /** Absolute path to the binary file to install or replace in place. */
  targetPath: string
  platform: Platform
  arch?: string
  env: Env
  timeoutMs: number
  signal?: AbortSignal
  /** The host's proxy-aware fetch; defaults to `proxyFetch(() => env, platform)`. */
  fetch?: Fetch
  onOutput?(text: string): void
}

export interface InstalledManifestBinary {
  version: string
  path: string
  url: string
  sha512: string
}

type Decompress = (input: string, output: string) => Promise<unknown>

let cachedMusl: boolean | null = null

function isMuslLinux(): boolean {
  if (cachedMusl !== null) return cachedMusl
  cachedMusl =
    process.platform === 'linux' &&
    (existsSync('/lib/libc.musl-x86_64.so.1') || existsSync('/lib/libc.musl-aarch64.so.1'))
  return cachedMusl
}

/**
 * Official Antigravity CLI release manifest URLs for the given platform and architecture, matching
 * the official `install.sh` and `install.ps1` installers.
 */
export function agyManifestUrls(platform: Platform, arch: string, musl?: boolean): string[] {
  const osName = platform === 'win32' ? 'windows' : platform
  const machine = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : null
  if (!machine || (osName !== 'darwin' && osName !== 'linux' && osName !== 'windows')) {
    return []
  }
  if (osName === 'linux' && (musl ?? isMuslLinux())) {
    return [
      `${AGY_MANIFEST_ORIGIN}/manifests/linux_${machine}_musl.json`,
      `${AGY_MANIFEST_ORIGIN}/manifests/linux_${machine}.json`,
    ]
  }
  return [`${AGY_MANIFEST_ORIGIN}/manifests/${osName}_${machine}.json`]
}

/** Parses and validates an Antigravity release manifest `{ version, url, sha512 }`. */
export function parseAgyManifest(body: string): ManifestBinaryRelease | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(body) as unknown
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const version = normalizeVersion(record.version)
  if (!version) return null
  if (typeof record.url !== 'string') return null
  let parsedUrl: URL
  try {
    parsedUrl = new URL(record.url)
  } catch {
    return null
  }
  if (parsedUrl.protocol !== 'https:' || !AGY_ALLOWED_DOWNLOAD_HOSTS.has(parsedUrl.hostname)) {
    return null
  }
  if (typeof record.sha512 !== 'string' || !SHA512_HEX.test(record.sha512)) return null
  return {
    version,
    url: parsedUrl.href,
    sha512: record.sha512.toLowerCase(),
  }
}

/** Default binary path used when installing Antigravity CLI fresh. */
export function agyDefaultTarget(env: Env, platform: Platform, home: string): string {
  if (platform === 'win32') {
    const local = getEnv(env, 'LOCALAPPDATA', platform) ?? path.win32.join(home, 'AppData', 'Local')
    return path.win32.join(local, 'agy', 'bin', 'agy.exe')
  }
  const userHome = getEnv(env, 'HOME', platform) ?? home
  return path.posix.join(userHome, '.local', 'bin', 'agy')
}

export const AGY_MANIFEST_UPDATE: ManifestBinarySpec = {
  urls: (platform, arch) => agyManifestUrls(platform, arch),
  parse: parseAgyManifest,
  archiveEntry: 'antigravity',
  defaultTarget: agyDefaultTarget,
}

/** Human-readable command line describing an in-place manifest update to `targetPath`. */
export function manifestUpdateCommand(manifestUrl: string, targetPath: string): string {
  return `${manifestUrl} -> ${targetPath}`
}

function platformPath(platform: Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix
}

function downloadName(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() ?? url) || url
  } catch {
    return url
  }
}

function formatSeconds(ms: number): string {
  return String(Math.round(ms / 100) / 10)
}

function formatSize(bytes: number): string {
  if (bytes >= MIB) return `${(bytes / MIB).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

function isTarGzUrl(url: string): boolean {
  try {
    const pathname = new URL(url).pathname.toLowerCase()
    return pathname.endsWith('.tar.gz') || pathname.endsWith('.tgz')
  } catch {
    return false
  }
}

async function loadDecompress(): Promise<Decompress> {
  const module = (await import('decompress')) as unknown as { default?: Decompress }
  return module.default ?? (module as unknown as Decompress)
}

function downloadFailure(
  url: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  timeout: AbortSignal,
  error: unknown,
): Error {
  if (signal?.aborted) return new Error(t('agent.installStopped'))
  if (timeout.aborted) {
    return new Error(
      t('agent.binaryInstall.downloadTimedOut', {
        name: downloadName(url),
        seconds: formatSeconds(timeoutMs),
      }),
    )
  }
  return new Error(
    t('agent.binaryInstall.downloadError', {
      name: downloadName(url),
      reason: (error as Error).message,
    }),
  )
}

/** Fetches and parses the first valid release manifest from `urls`. */
export async function fetchManifestRelease(options: {
  name: string
  urls: readonly string[]
  parse(body: string): ManifestBinaryRelease | null
  timeoutMs: number
  signal?: AbortSignal
  fetch?: Fetch
}): Promise<ManifestBinaryRelease> {
  const urls = options.urls.filter((url) => url.startsWith('https://'))
  if (urls.length === 0) throw new Error(t('agent.update.noVersion', { package: options.name }))
  let lastError: Error | null = null
  for (const url of urls) {
    const timeout = AbortSignal.timeout(options.timeoutMs)
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    let response: Response
    try {
      response = await (options.fetch ?? fetch)(url, { signal, redirect: 'follow' })
    } catch {
      if (options.signal?.aborted) throw new Error(t('agent.update.stopped'))
      lastError = timeout.aborted
        ? new Error(t('agent.update.timeout', { seconds: String(options.timeoutMs / 1000) }))
        : new Error(t('agent.update.offline'))
      continue
    }
    if (!response.ok) {
      void response.body?.cancel()
      lastError = new Error(
        t('agent.binaryInstall.downloadFailed', { url, status: String(response.status) }),
      )
      continue
    }
    let body: string | null
    try {
      body = await readLimited(response, MAX_MANIFEST_BYTES)
    } catch {
      if (options.signal?.aborted) throw new Error(t('agent.update.stopped'))
      lastError = timeout.aborted
        ? new Error(t('agent.update.timeout', { seconds: String(options.timeoutMs / 1000) }))
        : new Error(t('agent.update.offline'))
      continue
    }
    const release = body === null ? null : options.parse(body)
    if (release) return release
    lastError = new Error(t('agent.update.noVersion', { package: options.name }))
  }
  throw lastError ?? new Error(t('agent.update.noVersion', { package: options.name }))
}

/** Locates the extracted binary inside `dir`, matching `entryName` at top level or one level down. */
async function findExtractedBinary(
  dir: string,
  entryName: string,
  platform: Platform,
): Promise<string | null> {
  const p = platformPath(platform)
  const direct = p.join(dir, entryName)
  if ((await stat(direct).catch(() => null))?.isFile()) return direct
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const nested = p.join(dir, entry.name, entryName)
    if ((await stat(nested).catch(() => null))?.isFile()) return nested
  }
  return null
}

/**
 * Downloads the latest release from the vendor's manifest, checks its SHA-512 digest, and replaces
 * `targetPath` atomically. On Windows, renames an existing executable aside first so an in-use
 * binary can be replaced safely and rolls back if moving the new file into place fails.
 */
export async function installManifestBinary(
  options: ManifestBinaryInstallOptions,
): Promise<InstalledManifestBinary> {
  const { platform, spec } = options
  const arch = options.arch ?? process.arch
  const urls = spec.urls(platform, arch)
  const net = options.fetch ?? proxyFetch(() => options.env, platform)
  const release = await fetchManifestRelease({
    name: options.name,
    urls,
    parse: spec.parse,
    timeoutMs: Math.min(options.timeoutMs, 30_000),
    signal: options.signal,
    fetch: net,
  })
  if (options.signal?.aborted) throw new Error(t('agent.installStopped'))

  // Follow symlinks when updating an existing file so the real binary is replaced cleanly.
  const dest = await realpath(options.targetPath).catch(() => options.targetPath)
  const p = platformPath(platform)
  const dir = p.dirname(dest)
  await mkdir(dir, { recursive: true })

  const token = randomBytes(6).toString('hex')
  const downloadFile = p.join(dir, `.kettu-update-${token}.download`)
  const extractDir = p.join(dir, `.kettu-update-${token}.extract`)
  const stagedFile = p.join(dir, `.kettu-update-${token}.staged`)
  const timeout = AbortSignal.timeout(options.timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout

  try {
    options.onOutput?.(
      `${t('agent.binaryInstall.downloadStart', { name: downloadName(release.url) })}\n`,
    )
    let response: Response
    try {
      response = await net(release.url, { signal, redirect: 'follow' })
    } catch (error) {
      throw downloadFailure(release.url, options.timeoutMs, options.signal, timeout, error)
    }
    if (!response.ok || !response.body) {
      void response.body?.cancel()
      throw new Error(
        t('agent.binaryInstall.downloadFailed', {
          url: release.url,
          status: String(response.status),
        }),
      )
    }

    const hash = createHash('sha512')
    let bytes = 0
    let reported = 0
    const source = Readable.fromWeb(response.body as WebReadableStream<Uint8Array>)
    source.on('data', (chunk: Buffer) => {
      hash.update(chunk)
      bytes += chunk.length
      if (bytes - reported < REPORT_BYTES) return
      reported = bytes
      options.onOutput?.(`${t('agent.binaryInstall.downloading', { size: formatSize(bytes) })}\n`)
    })
    try {
      await pipeline(source, createWriteStream(downloadFile, { mode: 0o600 }))
    } catch (error) {
      throw downloadFailure(release.url, options.timeoutMs, options.signal, timeout, error)
    }

    const actualSha512 = hash.digest('hex')
    if (actualSha512 !== release.sha512) {
      throw new Error(
        t('agent.binaryInstall.sha512Mismatch', {
          expected: release.sha512,
          actual: actualSha512,
        }),
      )
    }

    if (options.signal?.aborted) throw new Error(t('agent.installStopped'))

    if (isTarGzUrl(release.url)) {
      options.onOutput?.(`${t('agent.binaryInstall.extracting')}\n`)
      await mkdir(extractDir, { recursive: true })
      const decompress = await loadDecompress()
      await decompress(downloadFile, extractDir)
      const extracted = await findExtractedBinary(extractDir, spec.archiveEntry, platform)
      if (!extracted) {
        throw new Error(t('agent.binaryInstall.programMissing', { command: spec.archiveEntry }))
      }
      await rename(extracted, stagedFile)
      if (platform !== 'win32') await chmod(stagedFile, 0o755)
    } else {
      await rename(downloadFile, stagedFile)
      if (platform !== 'win32') await chmod(stagedFile, 0o755)
    }

    if (timeout.aborted) {
      throw new Error(
        t('agent.binaryInstall.downloadTimedOut', {
          name: downloadName(release.url),
          seconds: formatSeconds(options.timeoutMs),
        }),
      )
    }
    if (options.signal?.aborted) throw new Error(t('agent.installStopped'))

    const existed = (await stat(dest).catch(() => null))?.isFile() ?? false
    if (platform === 'win32' && existed) {
      const backup = `${dest}.old`
      await rm(backup, { force: true }).catch(() => {})
      await renameWithRetry(dest, backup, platform)
      try {
        await renameWithRetry(stagedFile, dest, platform)
      } catch (error) {
        await renameWithRetry(backup, dest, platform).catch(() => {})
        throw error
      }
      await rm(backup, { force: true }).catch(() => {})
    } else {
      await renameWithRetry(stagedFile, dest, platform)
    }

    return {
      version: release.version,
      path: dest,
      url: release.url,
      sha512: release.sha512,
    }
  } finally {
    await rm(downloadFile, { force: true }).catch(() => {})
    await rm(stagedFile, { force: true }).catch(() => {})
    await rm(extractDir, { recursive: true, force: true }).catch(() => {})
  }
}
