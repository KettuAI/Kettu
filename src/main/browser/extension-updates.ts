// Main-process update checker and SHA-256 verified downloader for unpacked offline
// Kettu browser extensions (`DEV_BROWSER_EXTENSION_ID`). Future store-installed builds
// are automatically skipped, and pure built-in browser users trigger zero network requests.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ExternalExtensionInstance } from '@shared/browser'
import {
  BROWSER_EXTENSION_GITHUB_LATEST_API_URL,
  BROWSER_EXTENSION_LATEST_MANIFEST_PATH,
  compareExtensionVersions,
  computeOutdatedExtensionInstances,
  emptyBrowserExtensionDownloadState,
  inferExtensionDownloadTarget,
  isBrowserExtensionDownloadTarget,
  isOfflineUnpackedExtension,
  isSafeExtensionAssetName,
  isValidExtensionHttpsUrl,
  normalizeExtensionVersion,
  parseGitHubExtensionRelease,
  parseMirrorExtensionManifest,
  type BrowserExtensionDownloadState,
  type BrowserExtensionDownloadTarget,
  type BrowserExtensionReleaseInfo,
  type BrowserExtensionUpdateStatus,
} from '@shared/browser-extension-updates'
import { isOnboardingModeSelected, type SettingsFile } from '@shared/settings'
import type { AppStateStore } from '../app-state'
import { readBody } from '../read-body'
import { DOWNLOADS_URL, updaterUserAgent } from '../update-sources'

const DEFAULT_FIRST_CHECK_MS = 30_000
const DEFAULT_CHECK_INTERVAL_MS = 60 * 60 * 1000
const DEFAULT_CONNECT_STALE_MS = 15 * 60 * 1000
const DEFAULT_REQUEST_TIMEOUT_MS = 8_000
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000
const MAX_MANIFEST_BYTES = 512 * 1024
const MAX_ZIP_BYTES = 20 * 1024 * 1024

export interface BrowserExtensionUpdaterDeps {
  appVersion: string
  platform: NodeJS.Platform
  arch: string
  /** HTTP fetcher honoring the app's configured proxy without cookies. */
  fetch: (url: string, init?: RequestInit) => Promise<Response>
  /** Reads live settings (`updates.source`, `cloud.enabled`, and desktop `onboarding` state). */
  settings: () => Pick<SettingsFile, 'updates' | 'cloud'> & {
    onboarding?: SettingsFile['onboarding']
  }
  /** Persisted app state used for `dismissedBrowserExtensionUpdate`. */
  appState: Pick<AppStateStore, 'get' | 'update'>
  /** Synchronously lists currently connected desktop browser extension instances. */
  listInstances: () => readonly ExternalExtensionInstance[]
  /** Returns the local Downloads folder path. */
  downloadsDir: () => string
  /** Reveals a main-owned downloaded file in Finder / Explorer. */
  revealPath: (filePath: string) => void
  /** Called whenever the computed `BrowserExtensionUpdateStatus` changes. */
  onChanged: (status: BrowserExtensionUpdateStatus) => void
  /** Structured logger callback. */
  log: (level: 'info' | 'warn' | 'error', message: string) => void
  /** Optional mirror base URL override (defaults to `DOWNLOADS_URL`). */
  mirrorBaseUrl?: string
  /** Optional GitHub Releases latest API URL override. */
  githubLatestUrl?: string
  /** Optional clock override for deterministic tests. */
  now?: () => number
  /** Optional timer overrides for tests. */
  firstCheckMs?: number
  checkIntervalMs?: number
  connectStaleMs?: number
  requestTimeoutMs?: number
  downloadTimeoutMs?: number
}

function isZipBuffer(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function digestsMatch(actualHex: string, expectedHex: string): boolean {
  const a = Buffer.from(actualHex.toLowerCase(), 'utf8')
  const b = Buffer.from(expectedHex.toLowerCase(), 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function originOfUrl(raw: string): string | null {
  return URL.parse(raw)?.origin ?? null
}

function errorDetail(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message.trim()
    if (message) return message
    const code = (error as NodeJS.ErrnoException).code
    if (typeof code === 'string' && code.trim()) return code.trim()
    return error.name || 'Unknown error'
  }
  const text = String(error).trim()
  return text || 'Unknown error'
}

async function atomicReplaceFile(tempPath: string, destPath: string): Promise<void> {
  try {
    await rename(tempPath, destPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST' || code === 'EPERM' || code === 'EACCES') {
      await rm(destPath, { force: true })
      await rename(tempPath, destPath)
      return
    }
    throw error
  }
}

export class BrowserExtensionUpdater {
  private readonly mirrorBaseUrl: string
  private readonly githubLatestUrl: string
  private readonly now: () => number
  private readonly firstCheckMs: number
  private readonly checkIntervalMs: number
  private readonly connectStaleMs: number
  private readonly requestTimeoutMs: number
  private readonly downloadTimeoutMs: number

  private checking = false
  private checkedAt: number | null = null
  private latest: BrowserExtensionReleaseInfo | null = null
  private error: string | null = null
  private download: BrowserExtensionDownloadState = emptyBrowserExtensionDownloadState()
  private lastDownloadedPath: string | null = null

  private cachedGithubEtag: string | null = null
  private cachedGithubRelease: BrowserExtensionReleaseInfo | null = null

  private inFlightCheck: Promise<BrowserExtensionUpdateStatus> | null = null
  private inFlightDownload: Promise<BrowserExtensionUpdateStatus> | null = null
  private startupTimer: ReturnType<typeof setTimeout> | null = null
  private intervalTimer: ReturnType<typeof setInterval> | null = null
  private started = false
  private stopped = false

  constructor(private readonly deps: BrowserExtensionUpdaterDeps) {
    this.mirrorBaseUrl = (deps.mirrorBaseUrl ?? DOWNLOADS_URL).replace(/\/+$/, '')
    this.githubLatestUrl = deps.githubLatestUrl ?? BROWSER_EXTENSION_GITHUB_LATEST_API_URL
    this.now = deps.now ?? (() => Date.now())
    this.firstCheckMs = deps.firstCheckMs ?? DEFAULT_FIRST_CHECK_MS
    this.checkIntervalMs = deps.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS
    this.connectStaleMs = deps.connectStaleMs ?? DEFAULT_CONNECT_STALE_MS
    this.requestTimeoutMs = deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.downloadTimeoutMs = deps.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS
  }

  /** Starts the restrained background check schedule (aligned with app updater cadence). */
  start(): void {
    if (this.stopped) return
    this.started = true
    if (!this.isModeSelected()) return
    this.scheduleTimers(false)
  }

  /** Stops all background timers. */
  stop(): void {
    this.stopped = true
    this.clearTimers()
  }

  private clearTimers(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer)
      this.intervalTimer = null
    }
  }

  private scheduleTimers(immediate: boolean): void {
    if (this.stopped || this.startupTimer || this.intervalTimer) return
    if (immediate) {
      if (this.hasOfflineExtension()) {
        const stale = this.checkedAt === null || this.now() - this.checkedAt >= this.connectStaleMs
        if (stale) void this.check({ manual: false })
      }
    } else {
      this.startupTimer = setTimeout(() => {
        this.startupTimer = null
        if (this.stopped || !this.isModeSelected()) return
        if (this.hasOfflineExtension()) {
          void this.check({ manual: false })
        }
      }, this.firstCheckMs)
      this.startupTimer.unref?.()
    }

    this.intervalTimer = setInterval(() => {
      if (this.stopped || !this.isModeSelected()) return
      if (this.hasOfflineExtension()) {
        void this.check({ manual: false })
      }
    }, this.checkIntervalMs)
    this.intervalTimer.unref?.()
  }

  /** Computes the current snapshot of offline extension update status. */
  getStatus(): BrowserExtensionUpdateStatus {
    const instances = this.deps.listInstances()
    const hasOfflineExtension = instances.some((inst) =>
      isOfflineUnpackedExtension(inst.extensionId),
    )
    const outdatedInstances = computeOutdatedExtensionInstances(
      instances,
      this.latest?.version ?? null,
    )
    return {
      checking: this.checking,
      checkedAt: this.checkedAt,
      hasOfflineExtension,
      currentInstances: instances
        .filter((inst) => {
          if (!this.latest || !isOfflineUnpackedExtension(inst.extensionId)) return false
          const cmp = compareExtensionVersions(inst.extensionVersion, this.latest.version)
          return Number.isFinite(cmp) && cmp >= 0
        })
        .map((inst) => ({
          instanceId: inst.instanceId,
          target: inferExtensionDownloadTarget(inst.browserId, inst.browserName),
        })),
      latest: this.latest,
      outdatedInstances,
      dismissedVersion: this.deps.appState.get().dismissedBrowserExtensionUpdate ?? null,
      download: { ...this.download },
      error: this.error,
    }
  }

  /**
   * Returns the optional `extensionUpdate` hint for a single connected extension's `stateSync`
   * payload: populated strictly for outdated unpacked offline builds, null for all others.
   */
  extensionUpdateFor(
    conn: Pick<ExternalExtensionInstance, 'extensionId' | 'extensionVersion'>,
  ): { latestVersion: string; releaseUrl: string } | null {
    if (!this.latest || !isOfflineUnpackedExtension(conn.extensionId)) return null
    const cmp = compareExtensionVersions(this.latest.version, conn.extensionVersion)
    if (!Number.isFinite(cmp) || cmp <= 0) return null
    return {
      latestVersion: this.latest.version,
      releaseUrl: this.latest.releaseUrl,
    }
  }

  /** Notifies the updater that connected browser extensions changed (connect or disconnect). */
  handleConnectionsChanged(reason: 'connect' | 'disconnect'): void {
    this.reconcileDismissed()
    this.emit()
    if (reason === 'connect' && this.isModeSelected() && this.hasOfflineExtension()) {
      const stale = this.checkedAt === null || this.now() - this.checkedAt >= this.connectStaleMs
      if (stale) {
        void this.check({ manual: false })
      }
    }
  }

  /** Reconciles timers and cached error state when `updates`, `cloud`, or `onboarding` changes. */
  settingsChanged(): void {
    if (this.download.state === 'error') {
      this.download = emptyBrowserExtensionDownloadState()
      this.emit()
    }
    if (!this.started || this.stopped) return
    if (!this.isModeSelected()) {
      this.clearTimers()
      return
    }
    if (!this.startupTimer && !this.intervalTimer) {
      this.scheduleTimers(true)
    }
  }

  /**
   * Checks for the latest browser extension release.
   * Respects `updates.source` and Local Mode (`cloud.enabled`):
   * - `auto` + cloud enabled: mirror `<DOWNLOADS_URL>/browser-extension/latest.json` first,
   *   falling back to GitHub Releases API on any error or invalid response.
   * - `github` or Local Mode: GitHub Releases API only (never contacts the download mirror).
   */
  check(options: { manual?: boolean } = {}): Promise<BrowserExtensionUpdateStatus> {
    const manual = options.manual === true
    if (!manual && (!this.isModeSelected() || !this.hasOfflineExtension())) {
      return Promise.resolve(this.getStatus())
    }
    if (this.inFlightCheck) return this.inFlightCheck
    const run = this.performCheck(manual).finally(() => {
      if (this.inFlightCheck === run) this.inFlightCheck = null
    })
    this.inFlightCheck = run
    return run
  }

  /** Persists or clears the dismissed extension release version. */
  dismiss(version: string | null): BrowserExtensionUpdateStatus {
    const normalized = version === null ? null : normalizeExtensionVersion(version)
    if (version !== null && normalized === null) {
      throw new Error('Invalid browser extension version')
    }
    this.deps.appState.update({ dismissedBrowserExtensionUpdate: normalized })
    this.emit()
    return this.getStatus()
  }

  /**
   * Downloads the matching `.zip` extension archive into the user's Downloads folder,
   * verifies its ZIP header and SHA-256 digest (falling back to GitHub on mirror failure or
   * checksum mismatch), and records the resulting path inside main process memory.
   */
  downloadUpdate(
    requestedTarget?: BrowserExtensionDownloadTarget,
  ): Promise<BrowserExtensionUpdateStatus> {
    if (requestedTarget !== undefined && !isBrowserExtensionDownloadTarget(requestedTarget)) {
      return Promise.reject(new Error('Invalid browser extension download target'))
    }
    if (this.inFlightDownload) return this.inFlightDownload
    const run = this.performDownload(requestedTarget).finally(() => {
      if (this.inFlightDownload === run) this.inFlightDownload = null
    })
    this.inFlightDownload = run
    return run
  }

  /** Reveals the last verified downloaded archive in Finder / Explorer (accepts no renderer path). */
  revealDownload(): boolean {
    if (!this.lastDownloadedPath) return false
    this.deps.revealPath(this.lastDownloadedPath)
    return true
  }

  private hasOfflineExtension(): boolean {
    return this.deps.listInstances().some((inst) => isOfflineUnpackedExtension(inst.extensionId))
  }

  private isModeSelected(): boolean {
    return isOnboardingModeSelected(this.deps.settings().onboarding)
  }

  private shouldUseMirror(): boolean {
    const current = this.deps.settings()
    return this.isModeSelected() && current.cloud.enabled && current.updates.source === 'auto'
  }

  private userAgent(): string {
    return updaterUserAgent(this.deps.appVersion, this.deps.platform, this.deps.arch)
  }

  private emit(): void {
    this.deps.onChanged(this.getStatus())
  }

  private reconcileDismissed(): void {
    const dismissed = this.deps.appState.get().dismissedBrowserExtensionUpdate ?? null
    if (!dismissed || !this.latest) return
    const latestCmp = compareExtensionVersions(this.latest.version, dismissed)
    if (Number.isFinite(latestCmp) && latestCmp > 0) {
      this.deps.appState.update({ dismissedBrowserExtensionUpdate: null })
      return
    }
    const instances = this.deps.listInstances()
    const hasOffline = instances.some((inst) => isOfflineUnpackedExtension(inst.extensionId))
    if (hasOffline) {
      const outdated = computeOutdatedExtensionInstances(instances, this.latest.version)
      if (outdated.length === 0) {
        this.deps.appState.update({ dismissedBrowserExtensionUpdate: null })
      }
    }
  }

  private async performCheck(manual: boolean): Promise<BrowserExtensionUpdateStatus> {
    this.checking = true
    if (manual) this.error = null
    this.emit()

    try {
      let release: BrowserExtensionReleaseInfo | null = null
      let lastError: string | null = null

      if (this.shouldUseMirror()) {
        try {
          release = await this.fetchMirrorManifest()
        } catch (err) {
          lastError = errorDetail(err)
          this.deps.log(
            'info',
            `Extension mirror manifest unavailable (${lastError}); falling back to GitHub`,
          )
        }
      }

      if (!release) {
        try {
          release = await this.fetchGitHubLatest()
        } catch (err) {
          lastError = errorDetail(err)
          this.deps.log('warn', `Extension update check failed: ${lastError}`)
        }
      }

      if (release) {
        const previousVersion = this.latest?.version ?? null
        this.latest = release
        this.checkedAt = this.now()
        this.error = null
        if (
          previousVersion &&
          previousVersion !== release.version &&
          this.download.state !== 'downloading'
        ) {
          this.download = emptyBrowserExtensionDownloadState()
        }
        this.reconcileDismissed()
      } else if (lastError) {
        this.error = lastError
      }
    } finally {
      this.checking = false
      this.emit()
    }

    return this.getStatus()
  }

  private async fetchMirrorManifest(): Promise<BrowserExtensionReleaseInfo> {
    const url = `${this.mirrorBaseUrl}${BROWSER_EXTENSION_LATEST_MANIFEST_PATH}`
    const response = await this.deps.fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': this.userAgent(),
      },
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    })
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} from extension mirror`)
    }
    const body = await readBody(response, MAX_MANIFEST_BYTES)
    if (!body) {
      throw new Error('Extension mirror manifest exceeded size limit')
    }
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(body.toString('utf8'))
    } catch {
      throw new Error('Extension mirror manifest is not valid JSON')
    }
    const release = parseMirrorExtensionManifest(parsedJson)
    if (!release) {
      throw new Error('Extension mirror manifest failed schema validation')
    }
    return release
  }

  private async fetchGitHubLatest(): Promise<BrowserExtensionReleaseInfo> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': this.userAgent(),
    }
    if (this.cachedGithubEtag && this.cachedGithubRelease) {
      headers['If-None-Match'] = this.cachedGithubEtag
    }
    const response = await this.deps.fetch(this.githubLatestUrl, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    })
    if (response.status === 304 && this.cachedGithubRelease) {
      return this.cachedGithubRelease
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} from GitHub Releases API`)
    }
    const body = await readBody(response, MAX_MANIFEST_BYTES)
    if (!body) {
      throw new Error('GitHub Releases API response exceeded size limit')
    }
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(body.toString('utf8'))
    } catch {
      throw new Error('GitHub Releases API response is not valid JSON')
    }
    const release = parseGitHubExtensionRelease(parsedJson)
    if (!release) {
      throw new Error('GitHub Releases API payload contained no valid extension assets')
    }
    const etag = response.headers.get('etag')?.trim() || null
    this.cachedGithubEtag = etag
    this.cachedGithubRelease = release
    return release
  }

  private async performDownload(
    requestedTarget?: BrowserExtensionDownloadTarget,
  ): Promise<BrowserExtensionUpdateStatus> {
    if (!this.latest) {
      await this.check({ manual: true })
    }
    const release = this.latest
    const currentStatus = this.getStatus()
    const target: BrowserExtensionDownloadTarget =
      requestedTarget ?? currentStatus.outdatedInstances[0]?.target ?? 'chrome'

    if (!release) {
      this.download = {
        state: 'error',
        version: null,
        target,
        fileName: null,
        filePath: null,
        sha256Verified: false,
        source: null,
        error: this.error ?? 'Could not fetch latest browser extension release metadata',
      }
      this.emit()
      return this.getStatus()
    }

    const asset = release.assets[target]
    if (!asset || !isSafeExtensionAssetName(asset.name)) {
      this.download = {
        state: 'error',
        version: release.version,
        target,
        fileName: null,
        filePath: null,
        sha256Verified: false,
        source: null,
        error: `No compatible ${target === 'edge' ? 'Microsoft Edge' : 'Chrome'} extension package found for this release`,
      }
      this.emit()
      return this.getStatus()
    }

    const useMirror = this.shouldUseMirror()
    const mirrorOrigin = originOfUrl(this.mirrorBaseUrl)
    const attempts: Array<{ source: 'mirror' | 'github'; url: string }> = []
    if (useMirror && asset.url !== asset.githubUrl && isValidExtensionHttpsUrl(asset.url)) {
      attempts.push({ source: 'mirror', url: asset.url })
    }
    if (
      isValidExtensionHttpsUrl(asset.githubUrl) &&
      (useMirror || originOfUrl(asset.githubUrl) !== mirrorOrigin)
    ) {
      attempts.push({ source: 'github', url: asset.githubUrl })
    }

    if (attempts.length === 0) {
      this.download = {
        state: 'error',
        version: release.version,
        target,
        fileName: asset.name,
        filePath: null,
        sha256Verified: false,
        source: null,
        error: 'No allowed download URL is available under current update source settings',
      }
      this.emit()
      return this.getStatus()
    }

    this.download = {
      state: 'downloading',
      version: release.version,
      target,
      fileName: asset.name,
      filePath: null,
      sha256Verified: false,
      source: attempts[0]!.source,
      error: null,
    }

    let lastError = 'Download failed'
    try {
      this.emit()

      const downloadsDir = this.deps.downloadsDir()
      if (!downloadsDir || !downloadsDir.trim()) {
        throw new Error('Downloads directory path is unavailable')
      }
      await mkdir(downloadsDir, { recursive: true })

      for (const attempt of attempts) {
        if (this.download.source !== attempt.source) {
          this.download = { ...this.download, source: attempt.source }
          this.emit()
        }
        let tempPath: string | null = null
        try {
          tempPath = join(downloadsDir, `.${asset.name}.${randomBytes(6).toString('hex')}.tmp`)
          const response = await this.deps.fetch(attempt.url, {
            method: 'GET',
            headers: {
              Accept: 'application/zip, application/octet-stream, */*',
              'User-Agent': this.userAgent(),
            },
            signal: AbortSignal.timeout(this.downloadTimeoutMs),
          })
          if (!response.ok) {
            throw new Error(`HTTP ${response.status} downloading ${asset.name}`)
          }
          const bytes = await readBody(response, MAX_ZIP_BYTES)
          if (!bytes || bytes.length === 0) {
            throw new Error('Downloaded archive is empty or exceeded size limit')
          }
          if (!isZipBuffer(bytes)) {
            throw new Error('Downloaded file is not a valid ZIP archive')
          }

          await writeFile(tempPath, bytes)

          let sha256Verified = false
          if (asset.sha256) {
            const actual = sha256Hex(bytes)
            if (!digestsMatch(actual, asset.sha256)) {
              await rm(tempPath, { force: true }).catch(() => {})
              throw new Error(`SHA-256 verification failed for ${asset.name}`)
            }
            sha256Verified = true
          }

          const destPath = join(downloadsDir, asset.name)
          await atomicReplaceFile(tempPath, destPath)
          this.lastDownloadedPath = destPath
          this.download = {
            state: 'downloaded',
            version: release.version,
            target,
            fileName: asset.name,
            filePath: destPath,
            sha256Verified,
            source: attempt.source,
            error: null,
          }
          this.emit()
          return this.getStatus()
        } catch (err) {
          if (tempPath) {
            await rm(tempPath, { force: true }).catch(() => {})
          }
          lastError = errorDetail(err)
          this.deps.log(
            'warn',
            `Extension package download failed from ${attempt.source}: ${lastError}`,
          )
        }
      }
    } catch (err) {
      lastError = errorDetail(err)
      this.deps.log('warn', `Extension package download failed: ${lastError}`)
    } finally {
      if (this.download.state === 'downloading') {
        this.download = {
          state: 'error',
          version: release.version,
          target,
          fileName: asset.name,
          filePath: null,
          sha256Verified: false,
          source: null,
          error: lastError,
        }
        this.emit()
      }
    }

    return this.getStatus()
  }
}
