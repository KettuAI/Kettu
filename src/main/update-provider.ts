// electron-updater's provider for Kettu's sources: a check reads the update file and its signature
// from each source in turn and takes the first that the release key signed; downloads resolve on
// the source the updater says. Loaded with electron-updater, after the window shows.

import type {
  CancellationToken,
  Provider,
  ResolvedUpdateFileInfo,
  UpdateFileInfo,
  UpdateInfo,
} from 'electron-updater'
import type { ProviderRuntimeOptions } from 'electron-updater/out/providers/Provider'
import { GITHUB_RELEASES_LIST_API_URL, type UpdateChannel } from '@shared/updates'
import { parse } from 'yaml'
import { t, tEnglish } from './i18n'
import type { Logger } from './log'
import { readBody } from './read-body'
import { normalizeEtag } from './release-notes-cache'
import type { DownloadFile } from './update-dmg'
import { compareVersions, errorMessage } from './update-state'
import {
  betaLatestFileUrl,
  BUILT_IN_SOURCES,
  GITHUB_SOURCE,
  highestGitHubReleaseVersion,
  latestFileUrl,
  parseSourceList,
  releaseFileUrl,
  resolveChannelTarget,
  SOURCES_URL,
  SourceRun,
  SourcesFailed,
  verifySourceList,
  verifyUpdateFile,
  type SignedSourceList,
  type SourceChoice,
  type SourceList,
  type UpdateSource,
} from './update-sources'

// An update file or the source list is a few kilobytes.
const MAX_SMALL_FILE = 256 * 1024
const MAX_GITHUB_RELEASES_BODY = 1024 * 1024
const GITHUB_BETA_RELEASES_URL = `${GITHUB_RELEASES_LIST_API_URL}?per_page=10`
const RELEASE_VERSION = /^\d+\.\d+\.\d+$/

export interface FeedDeps {
  /** The version running, which no source may offer to go back from. */
  current: string
  userAgent: string
  log: Logger
  /** GitHub only, as chosen or because Kettu's services are off. */
  choice(): SourceChoice
  /** Active release channel (`'stable'` or `'beta'`); defaults to `'stable'` when omitted. */
  channel?(): UpdateChannel
  /** Machine-local random seed for staged rollout bucketing, never transmitted. */
  rolloutSeed?(): string
  /** True while running an explicit user check that inspects all sources for the newest version. */
  manual?(): boolean
  /** Version already downloaded and waiting for restart, if any. */
  readyVersion?(): string | null
  now?(): number
  /** Proxy-aware fetch used for conditional-ETag GitHub Releases discovery in beta mode. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  cachedList(): SignedSourceList | null
  saveList(list: SignedSourceList): void
  /** A check found the update on `run.current`; downloads start there. */
  checked(run: SourceRun): void
  /** Where the next download goes, which the updater moves on when a source fails. */
  downloadSource(): UpdateSource | null
  /** Hands over the provider's way to download one file, with the headers and proxy of a check. */
  downloader(download: DownloadFile): void
}

/** Why one source could not answer a check: it was not reached, or what it gave was not usable. */
class SourceError extends Error {
  /** The message in English, for logs; `message` is in the user's language. */
  readonly log: string

  constructor(
    message: string,
    readonly reached: boolean,
    log = message,
  ) {
    super(message)
    this.log = log
  }
}

type SourceErrorKey =
  | 'updates.notYaml'
  | 'updates.noVersion'
  | 'updates.notSigned'
  | 'updates.versionMismatch'
  | 'updates.noFiles'
  | 'updates.tooLarge'
  | 'updates.noAnswer'

type Say = (key: string, params?: Record<string, string | number>) => string

/** A source's failure in the user's language, with the same words in English for the log. */
function sourceError(
  key: SourceErrorKey,
  params: Record<string, string | number>,
  reached: boolean,
): SourceError {
  return new SourceError((t as Say)(key, params), reached, (tEnglish as Say)(key, params))
}

/** Whether electron-updater's executor failed on an HTTP status, which its HttpError carries. */
function isHttpError(error: unknown): boolean {
  return typeof (error as { statusCode?: unknown } | null)?.statusCode === 'number'
}

function isFileInfo(value: unknown): value is UpdateFileInfo {
  if (typeof value !== 'object' || value === null) return false
  const { url, sha512 } = value as Record<string, unknown>
  return typeof url === 'string' && url.length > 0 && typeof sha512 === 'string' && !!sha512
}

/** An update file's contents, with the release version it names. */
function readUpdateInfo(file: Buffer, name: string): UpdateInfo {
  let info: unknown
  try {
    info = parse(file.toString('utf8'))
  } catch (error) {
    throw sourceError('updates.notYaml', { name, reason: errorMessage(error) }, true)
  }
  const version = (info as Partial<UpdateInfo> | null)?.version
  if (typeof version !== 'string' || !RELEASE_VERSION.test(version)) {
    throw sourceError('updates.noVersion', { name }, true)
  }
  return info as UpdateInfo
}

function noUpdateInfo(version: string): UpdateInfo {
  return {
    version,
    files: [],
    path: '',
    sha512: '',
    releaseDate: '',
  }
}

/** A provider class on electron-updater's base, which only loads with it. */
export function sourcesProvider(
  Base: typeof Provider,
  Token: typeof CancellationToken,
  deps: FeedDeps,
) {
  const { log } = deps
  let verified: { signed: SignedSourceList; list: SourceList } | null = null
  let githubBetaCache: { etag: string | null; version: string | null } | null = null

  /** The list kept from an earlier check, checked again as it was when it came. */
  function cached(): SourceList {
    const signed = deps.cachedList()
    if (!signed) return BUILT_IN_SOURCES
    if (verified?.signed.payload === signed.payload) return verified.list
    const result = verifySourceList(signed, BUILT_IN_SOURCES.serial)
    if (!result.ok) {
      log.warn(`Ignored the kept source list: ${result.reason}`)
      return BUILT_IN_SOURCES
    }
    verified = { signed, list: result.list }
    return result.list
  }

  return class SourcesProvider extends Base<UpdateInfo> {
    // electron-updater passes a custom provider its options and itself before these.
    constructor(_options: unknown, _updater: unknown, runtime: ProviderRuntimeOptions) {
      super(runtime)
      deps.downloader((url, destination, { signal, onProgress, sha512 }) => {
        const token = new Token()
        const cancel = (): void => token.cancel()
        signal.addEventListener('abort', cancel, { once: true })
        if (signal.aborted) cancel()
        return this.executor
          .download(new URL(url), destination, {
            headers: this.fileExtraDownloadHeaders,
            cancellationToken: token,
            ...(sha512 ? { sha512 } : {}),
            onProgress: ({ percent }) => onProgress(percent),
          })
          .then(() => undefined)
          .finally(() => {
            signal.removeEventListener('abort', cancel)
            token.dispose()
          })
      })
    }

    // GitHub answers one range per request; the download service answers several.
    override get isUseMultipleRangeRequest(): boolean {
      return deps.downloadSource() !== GITHUB_SOURCE
    }

    // No per-install header, such as electron-updater's staging id, goes to any source.
    override get fileExtraDownloadHeaders() {
      return { 'User-Agent': deps.userAgent, Accept: '*/*' }
    }

    override async getLatestVersion(): Promise<UpdateInfo> {
      const choice = deps.choice()
      const channel = deps.channel?.() ?? 'stable'
      const { sources, list } = await this.sources(choice)
      const name = `${this.getDefaultChannelName()}.yml`
      const timeoutMs = list.connectTimeoutSeconds * 1000

      if (choice !== 'github' && list.channels) {
        return this.getChannelPolicyVersion(sources, list, channel, name, timeoutMs)
      }

      const ready = deps.readyVersion?.()
      const floor = ready && compareVersions(ready, deps.current) > 0 ? ready : deps.current
      let failure: SourceError | null = null
      let stale: UpdateInfo | null = null
      let best: { info: UpdateInfo; index: number } | null = null
      for (const [index, source] of sources.entries()) {
        try {
          const info =
            channel === 'beta'
              ? source === GITHUB_SOURCE
                ? await this.readGitHubBetaUpdateFile(name, timeoutMs)
                : await this.readUpdateFile(
                    source,
                    name,
                    timeoutMs,
                    betaLatestFileUrl(source, name),
                  )
              : await this.readUpdateFile(source, name, timeoutMs)
          const next = sources[index + 1]
          // A signed file of an older release is real but stale, as a lagging source serves.
          if (compareVersions(info.version, deps.current) < 0) {
            if (!stale || compareVersions(info.version, stale.version) > 0) stale = info
            log.warn(
              `${source.id} offers ${info.version}, older than the running ${deps.current}` +
                (next ? `; trying ${next.id}` : ''),
            )
            continue
          }
          if (!best || compareVersions(info.version, best.info.version) > 0) {
            best = { info, index }
          }
          const checkAll = deps.manual?.() ?? false
          // In auto mode, stop at the first source offering something strictly newer than current/ready;
          // if it only matches floor or the user triggered a manual check, keep scanning later sources.
          if (next && (checkAll || compareVersions(info.version, floor) <= 0)) {
            log.info(
              compareVersions(info.version, floor) <= 0
                ? `${source.id} offers ${info.version}, not newer than ${floor}; checking ${next.id}`
                : `Manual check read ${info.version} on ${source.id}; checking ${next.id}`,
            )
            continue
          }
          break
        } catch (error) {
          // Only fetchSmall's own errors say whether the source was reached; any other came after.
          failure =
            error instanceof SourceError ? error : new SourceError(errorMessage(error), true)
          const next = sources[index + 1]
          log.warn(
            `Could not check on ${source.id}: ${failure.log}` +
              (next ? `; trying ${next.id}` : '; no source is left'),
          )
        }
      }
      if (best) {
        const chosen = sources[best.index]!
        log.info(`Checked ${name} on ${chosen.id} (${chosen.url}): ${best.info.version}`)
        deps.checked(new SourceRun(sources, best.index, list.stallSeconds * 1000))
        return best.info
      }
      // Every source that answered has only older releases, as when this one was taken back: the
      // check finds no update, which electron-updater never offers as a downgrade.
      if (stale) return stale
      const githubOnly = sources.length === 1 && sources[0] === GITHUB_SOURCE
      throw new SourcesFailed(
        failure?.message ?? t('updates.noSource'),
        githubOnly && !failure?.reached,
        failure?.log ?? tEnglish('updates.noSource'),
      )
    }

    override resolveFiles(info: UpdateInfo): ResolvedUpdateFileInfo[] {
      const source = deps.downloadSource()
      if (!source) throw new Error(t('updates.checkFirst'))
      return info.files.map((file) => ({
        url: new URL(releaseFileUrl(source, info.version, file.url)),
        info: file,
      }))
    }

    /** GitHub alone, or the latest signed list from the service, else the kept or built-in one. */
    private async sources(
      choice: SourceChoice,
    ): Promise<{ sources: UpdateSource[]; list: SourceList }> {
      const kept = cached()
      if (choice === 'github') return { sources: [GITHUB_SOURCE], list: kept }
      let list = kept
      try {
        const body = await this.fetchSmall(SOURCES_URL, kept.connectTimeoutSeconds * 1000, {
          noCache: true,
        })
        const result = parseSourceList(body.toString('utf8'), kept.serial)
        if (result.ok) {
          list = result.list
          const saved = deps.cachedList()
          if (saved?.payload !== result.signed.payload) {
            log.info(
              `Using source list ${list.serial}: ${list.sources.map((s) => s.id).join(', ')}`,
            )
            deps.saveList(result.signed)
          }
        } else {
          log.warn(`Ignored the source list from ${SOURCES_URL}: ${result.reason}`)
        }
      } catch (error) {
        log.warn(
          `Could not read the source list: ${errorMessage(error)}; using list ${kept.serial}`,
        )
      }
      return { sources: list.sources, list }
    }

    /**
     * Resolves an update under a signed `channels` policy: computes the local target version and
     * reads that exact pinned version across configured sources without ever falling through to
     * GitHub's `/latest` feed.
     */
    private async getChannelPolicyVersion(
      sources: readonly UpdateSource[],
      list: SourceList,
      channel: UpdateChannel,
      name: string,
      timeoutMs: number,
    ): Promise<UpdateInfo> {
      const targetVersion = resolveChannelTarget(list.channels!, {
        channel,
        seed: deps.rolloutSeed?.() ?? '',
        manual: deps.manual?.() ?? false,
      })
      if (!targetVersion || compareVersions(targetVersion, deps.current) <= 0) {
        log.info(
          targetVersion
            ? `Channel policy (${channel}) targets ${targetVersion}, not newer than ${deps.current}`
            : `Channel policy (${channel}) offers no eligible release for ${deps.current}`,
        )
        return noUpdateInfo(deps.current)
      }
      let failure: SourceError | null = null
      for (const [index, source] of sources.entries()) {
        try {
          const info = await this.readReleaseUpdateFile(source, targetVersion, name, timeoutMs)
          log.info(
            `Checked ${name} for ${channel} target ${targetVersion} on ${source.id} (${source.url})`,
          )
          deps.checked(new SourceRun(sources, index, list.stallSeconds * 1000))
          return info
        } catch (error) {
          failure =
            error instanceof SourceError ? error : new SourceError(errorMessage(error), true)
          const next = sources[index + 1]
          log.warn(
            `Could not read ${targetVersion} on ${source.id}: ${failure.log}` +
              (next ? `; trying ${next.id}` : '; no source is left'),
          )
        }
      }
      throw new SourcesFailed(
        failure?.message ?? t('updates.noSource'),
        false,
        failure?.log ?? tEnglish('updates.noSource'),
      )
    }

    /**
     * Reads and verifies an exact pinned release version's update file from `source`, checking
     * both the Ed25519 release signature and that the payload names `version`.
     */
    private async readReleaseUpdateFile(
      source: UpdateSource,
      version: string,
      name: string,
      timeoutMs: number,
    ): Promise<UpdateInfo> {
      const file = await this.fetchSmall(releaseFileUrl(source, version, name), timeoutMs)
      const signature = await this.fetchSmall(
        releaseFileUrl(source, version, `${name}.sig`),
        timeoutMs,
      )
      if (!verifyUpdateFile(name, file, signature)) {
        throw sourceError('updates.notSigned', { name }, true)
      }
      const info = readUpdateInfo(file, name)
      if (info.version !== version) {
        throw sourceError('updates.versionMismatch', { name, version, named: info.version }, true)
      }
      if (!Array.isArray(info.files) || info.files.length === 0 || !info.files.every(isFileInfo)) {
        throw sourceError('updates.noFiles', { name }, true)
      }
      return info
    }

    /**
     * Discovers the newest non-draft X.Y.Z release (including prereleases) from GitHub's read-only
     * Releases API with conditional `If-None-Match` ETag caching, then verifies its signed file.
     */
    private async readGitHubBetaUpdateFile(name: string, timeoutMs: number): Promise<UpdateInfo> {
      const version = await this.discoverGitHubBetaVersion(timeoutMs)
      if (!version) throw sourceError('updates.noVersion', { name }, true)
      return this.readReleaseUpdateFile(GITHUB_SOURCE, version, name, timeoutMs)
    }

    private async discoverGitHubBetaVersion(timeoutMs: number): Promise<string | null> {
      const fetcher = deps.fetch ?? ((target, init) => fetch(target, init))
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': deps.userAgent,
        'X-GitHub-Api-Version': '2022-11-28',
      }
      if (githubBetaCache?.etag) {
        headers['If-None-Match'] = githubBetaCache.etag
      }
      let response: Response
      try {
        response = await fetcher(GITHUB_BETA_RELEASES_URL, {
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (error) {
        if (
          error instanceof Error &&
          (error.name === 'TimeoutError' || error.name === 'AbortError')
        ) {
          throw sourceError(
            'updates.noAnswer',
            { url: GITHUB_BETA_RELEASES_URL, seconds: timeoutMs / 1000 },
            false,
          )
        }
        throw new SourceError(errorMessage(error), false)
      }
      if (response.status === 304 && githubBetaCache) {
        void response.body?.cancel()
        const nextEtag = normalizeEtag(response.headers.get('etag'))
        if (nextEtag) {
          githubBetaCache = { ...githubBetaCache, etag: nextEtag }
        }
        return githubBetaCache.version
      }
      if (!response.ok) {
        void response.body?.cancel()
        throw new SourceError(`GitHub releases API answered HTTP ${response.status}`, true)
      }
      const bytes = await readBody(response, MAX_GITHUB_RELEASES_BODY)
      if (!bytes) {
        throw sourceError('updates.tooLarge', { url: GITHUB_BETA_RELEASES_URL }, true)
      }
      let payload: unknown
      try {
        payload = JSON.parse(bytes.toString('utf8'))
      } catch {
        throw new SourceError('GitHub releases API returned invalid JSON', true)
      }
      if (!Array.isArray(payload)) {
        throw new SourceError('GitHub releases API returned invalid JSON', true)
      }
      const highest = highestGitHubReleaseVersion(payload)
      githubBetaCache = {
        etag: normalizeEtag(response.headers.get('etag')),
        version: highest,
      }
      return highest
    }

    /**
     * The latest update file, with the signature of the version it names: the latest release can
     * change between two reads, which that version's own copy of the file does not.
     */
    private async readUpdateFile(
      source: UpdateSource,
      name: string,
      timeoutMs: number,
      feedUrl: string = latestFileUrl(source, name),
    ): Promise<UpdateInfo> {
      let file = await this.fetchSmall(feedUrl, timeoutMs, { noCache: true })
      // Read before it is verified only for the version, which names the signature to fetch.
      const { version } = readUpdateInfo(file, name)
      const signature = await this.fetchSmall(
        releaseFileUrl(source, version, `${name}.sig`),
        timeoutMs,
      )
      if (!verifyUpdateFile(name, file, signature)) {
        file = await this.fetchSmall(releaseFileUrl(source, version, name), timeoutMs)
        if (!verifyUpdateFile(name, file, signature)) {
          throw sourceError('updates.notSigned', { name }, true)
        }
      }
      const info = readUpdateInfo(file, name)
      if (info.version !== version) {
        throw sourceError('updates.versionMismatch', { name, version, named: info.version }, true)
      }
      if (!Array.isArray(info.files) || info.files.length === 0 || !info.files.every(isFileInfo)) {
        throw sourceError('updates.noFiles', { name }, true)
      }
      return info
    }

    private async fetchSmall(
      url: string,
      timeoutMs: number,
      options?: { noCache?: boolean },
    ): Promise<Buffer> {
      const token = new Token()
      const timer = setTimeout(() => token.cancel(), timeoutMs)
      const noCache = options?.noCache === true
      const requestUrl = new URL(url)
      if (noCache) {
        requestUrl.searchParams.set('noCache', (deps.now?.() ?? Date.now()).toString(32))
      }
      const headers: Record<string, string> = { 'User-Agent': deps.userAgent }
      if (noCache) {
        headers['Cache-Control'] = 'no-cache'
        headers['Pragma'] = 'no-cache'
      }
      try {
        const bytes = await this.executor.downloadToBuffer(requestUrl, {
          headers,
          cancellationToken: token,
        })
        if (bytes.length > MAX_SMALL_FILE) throw sourceError('updates.tooLarge', { url }, true)
        return bytes
      } catch (error) {
        if (token.cancelled) {
          throw sourceError('updates.noAnswer', { url, seconds: timeoutMs / 1000 }, false)
        }
        if (error instanceof SourceError) throw error
        // An HTTP status, such as 404 for a release from before signing, means it was reached.
        throw new SourceError(errorMessage(error), isHttpError(error))
      } finally {
        clearTimeout(timer)
        token.dispose()
      }
    }
  }
}
