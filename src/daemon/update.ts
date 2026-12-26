// `kettu update`: moves a daemon the install script installed to the latest release by running that
// release's install script, which checks the package, moves ~/.local/bin/kettu to it and points the
// service at it. The script and the checksums it checks the package against are taken from a place
// only with the release key's signature on both.

import { rm } from 'node:fs/promises'
import path from 'node:path'
import { GITHUB_RELEASES_LIST_API_URL, type UpdateChannel } from '@shared/updates'
import { readBody } from '../main/read-body'
import { normalizeEtag } from '../main/release-notes-cache'
import { highestGitHubReleaseVersion } from '../main/update-sources'
import { signedRelease, type SignedRelease } from './signed-release'

/** Names the one place to download releases from, laid out as GitHub's, as for install.sh. */
export const RELEASES_ENV = 'KETTU_RELEASES_URL'
export const DOWNLOADS = 'https://download.kettu.sh'
export const RELEASES = 'https://github.com/KettuAI/Kettu/releases'
/** Holds the checksums `kettu update` verified, which the install script then takes as they are. */
export const CHECKSUMS_ENV = 'KETTU_CHECKSUMS'
/** 指向调用方预下载并校验通过的本地安装包路径，供 install.sh 本地解压安装。 */
export const PACKAGE_FILE_ENV = 'KETTU_PACKAGE_FILE'

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

/** 决定发布源策略的用户设置子集。 */
export interface ReleaseSourceOptions {
  cloudEnabled: boolean
  source: 'auto' | 'github'
  channel?: UpdateChannel
}

/** Optional in-memory ETag cache for conditional GitHub Releases API queries in beta mode. */
export interface GitHubBetaCache {
  etag: string | null
  version: string | null
}

// The latest release's redirect is small; a place this slow is down.
const REQUEST_TIMEOUT_MS = 20_000
const MAX_GITHUB_RELEASES_BODY = 1024 * 1024
const GITHUB_BETA_RELEASES_URL = `${GITHUB_RELEASES_LIST_API_URL}?per_page=10`

/** Kettu's download service and then GitHub, or only the place `pinned` names. */
export function releaseSources(pinned: string | undefined): string[] {
  const one = pinned?.trim()
  return one ? [one] : [DOWNLOADS, RELEASES]
}

/** 结合环境变量 `KETTU_RELEASES_URL` 与用户设置解析最终允许的下载源顺序。 */
export function resolveReleaseSources(
  pinned: string | undefined,
  options?: ReleaseSourceOptions,
): string[] {
  const one = pinned?.trim()
  if (one) return [one]
  if (options && (!options.cloudEnabled || options.source === 'github')) return [RELEASES]
  return [DOWNLOADS, RELEASES]
}

/** 返回当前平台与架构对应的守护进程安装包文件名，不支持的平台抛出 UpdateError。 */
export function daemonPackageFile(platform: NodeJS.Platform, arch: string): string {
  const supported =
    (platform === 'linux' && (arch === 'x64' || arch === 'arm64')) ||
    (platform === 'darwin' && arch === 'arm64')
  if (!supported) {
    throw new UpdateError(`The Kettu daemon has no package for ${platform}-${arch}`)
  }
  return `kettu-daemon-${platform}-${arch}.tar.gz`
}

/** 从已验签的 checksums 文本中提取目标文件对应的 64 位小写 SHA-256 摘要，缺失或格式非法返回 null。 */
export function checksumForFile(checksums: string, fileName: string): string | null {
  for (const rawLine of checksums.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = /^(\S+)\s+(.+)$/.exec(line)
    if (!match) continue
    const [, hash, listed] = match
    if (!hash || !listed) continue
    if (listed === fileName || listed === `*${fileName}`) {
      return SHA256_HEX_RE.test(hash) ? hash.toLowerCase() : null
    }
  }
  return null
}

/** What `kettu update`'s requests say they are, which tells the service an update from a download. */
export function daemonUserAgent(version: string, platform: string, arch: string): string {
  return `Kettu-daemon/${version} (${platform}; ${arch})`
}

/**
 * The versions folder of a package the install script installed, which runs from
 * `<versions>/<version>/daemon` (or `<versions>/current/daemon` on macOS); null for a daemon run
 * from a build, such as a checkout's out/.
 */
export function installedVersions(bundleDir: string): string | null {
  const versions = path.dirname(path.dirname(bundleDir))
  return path.basename(bundleDir) === 'daemon' && path.basename(versions) === 'versions'
    ? versions
    : null
}

/** The version of the release page an address names, as GitHub's latest release redirects. */
export function releaseVersion(location: string): string | null {
  return /\/tag\/v(\d+\.\d+\.\d+)\/?$/.exec(location)?.[1] ?? null
}

/** Whether version `a` comes after `b`, both as major.minor.patch. */
export function isNewer(a: string, b: string): boolean {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return (left[i] ?? 0) > (right[i] ?? 0)
  }
  return false
}

export class UpdateError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UpdateError'
  }
}

export interface UpdateDeps {
  /** The version running. */
  version: string
  /** The folder of the running daemon's bundle. */
  bundleDir: string
  /** The places to try in order, laid out as GitHub's releases. */
  releases: string[]
  /** Release channel to check (`'stable'` or `'beta'`); defaults to `'stable'`. */
  channel?: UpdateChannel
  /** Optional mutable ETag cache for repeated GitHub Releases API checks on the beta channel. */
  githubBetaCache?: GitHubBetaCache
  userAgent: string
  fetch: typeof fetch
  /** The keys the signatures must hold under; the release keys the app has built in by default. */
  keys?: readonly string[]
  /** 外部取消信号（如远程更新取消或守护进程停止时及时中止网络请求）。 */
  signal?: AbortSignal
  /** Whether the daemon's service is installed, so the install sets it up again. */
  service: boolean
  /** Whether a daemon runs in the foreground, outside the service, which the update leaves be. */
  foreground: boolean
  /** 安装脚本执行前的确认钩子（如检测到活跃终端/后台进程）；返回 false 时取消更新。 */
  beforeInstall?(latest: string): Promise<boolean>
  /**
   * Optional pre-downloader that fetches and verifies the daemon package archive with HTTP Range
   * resume before handing it to `install.sh` via `KETTU_PACKAGE_FILE`.
   */
  downloadPackage?(input: {
    version: string
    fileName: string
    expectedSha256: string
    sources: readonly string[]
  }): Promise<{ stageDir: string; filePath: string }>
  platform?: NodeJS.Platform
  arch?: string
  /** Runs the verified install script with `args` and `env` and resolves to its exit code. */
  install(script: string, args: string[], env: Record<string, string>): Promise<number>
  write(text: string): void
}

type Requests = Pick<UpdateDeps, 'userAgent' | 'fetch' | 'signal'>
type Releases = Requests & {
  releases: string
  channel?: UpdateChannel
  githubBetaCache?: GitHubBetaCache
}

function request(deps: Requests, url: string, init: RequestInit = {}): Promise<Response> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const extraHeaders = (init.headers as Record<string, string> | undefined) ?? {}
  return deps.fetch(url, {
    ...init,
    headers: { ...extraHeaders, 'User-Agent': deps.userAgent },
    signal: deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout,
  })
}

async function latestGitHubBetaVersion(deps: Releases): Promise<string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (deps.githubBetaCache?.etag) {
    headers['If-None-Match'] = deps.githubBetaCache.etag
  }
  let response: Response
  try {
    response = await request(deps, GITHUB_BETA_RELEASES_URL, { headers })
  } catch (error) {
    if (deps.signal?.aborted) throw deps.signal.reason
    throw new UpdateError(
      `Could not reach ${GITHUB_BETA_RELEASES_URL}: ${(error as Error).message}`,
    )
  }
  if (response.status === 304 && deps.githubBetaCache?.version) {
    void response.body?.cancel()
    const nextEtag = normalizeEtag(response.headers.get('etag'))
    if (nextEtag) deps.githubBetaCache.etag = nextEtag
    return deps.githubBetaCache.version
  }
  if (!response.ok) {
    void response.body?.cancel()
    throw new UpdateError(`${GITHUB_BETA_RELEASES_URL} answered ${response.status}`)
  }
  const bytes = await readBody(response, MAX_GITHUB_RELEASES_BODY)
  if (!bytes) throw new UpdateError(`${GITHUB_BETA_RELEASES_URL} response is too large`)
  let payload: unknown
  try {
    payload = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new UpdateError(`${GITHUB_BETA_RELEASES_URL} returned invalid JSON`)
  }
  if (!Array.isArray(payload)) {
    throw new UpdateError(`${GITHUB_BETA_RELEASES_URL} returned invalid JSON`)
  }
  const version = highestGitHubReleaseVersion(payload)
  if (deps.githubBetaCache) {
    deps.githubBetaCache.etag = normalizeEtag(response.headers.get('etag'))
    deps.githubBetaCache.version = version
  }
  if (!version) throw new UpdateError(`${GITHUB_BETA_RELEASES_URL} names no release`)
  return version
}

export async function latestVersion(deps: Releases) {
  const channel = deps.channel ?? 'stable'
  if (channel === 'beta' && deps.releases === RELEASES) {
    return latestGitHubBetaVersion(deps)
  }
  const url = channel === 'beta' ? `${deps.releases}/beta/latest` : `${deps.releases}/latest`
  let location: string | null
  try {
    location = (await request(deps, url, { redirect: 'manual' })).headers.get('location')
  } catch (error) {
    if (deps.signal?.aborted) throw deps.signal.reason
    throw new UpdateError(`Could not reach ${url}: ${(error as Error).message}`)
  }
  const version = location ? releaseVersion(location) : null
  if (!version) throw new UpdateError(`${url} names no release`)
  return version
}

/**
 * The latest release, with its verified install script and checksums when it is newer than the one
 * running, from the first place that answers with them. A place whose latest is not newer than the
 * one running may lag behind, so the next is asked, and a place whose files carry no signature
 * that holds is skipped as one that is down; only when every place that answered has nothing newer
 * is there no update.
 */
export async function latestRelease(
  deps: Pick<
    UpdateDeps,
    | 'version'
    | 'releases'
    | 'channel'
    | 'githubBetaCache'
    | 'userAgent'
    | 'fetch'
    | 'keys'
    | 'signal'
    | 'write'
  >,
): Promise<{ version: string; release: SignedRelease | null; source: string | null }> {
  let failure: unknown = new UpdateError('No place to download releases from')
  let notNewer: string | null = null
  for (const [index, releases] of deps.releases.entries()) {
    if (deps.signal?.aborted) throw deps.signal.reason
    try {
      const version = await latestVersion({ ...deps, releases })
      if (!isNewer(version, deps.version)) {
        if (!notNewer || isNewer(version, notNewer)) notNewer = version
        const next = deps.releases[index + 1]
        if (next) {
          const relation = isNewer(deps.version, version) ? 'older than' : 'not newer than'
          deps.write(`${releases} offers ${version}, ${relation} ${deps.version}; trying ${next}\n`)
        }
        continue
      }
      return {
        version,
        release: await signedRelease(deps, releases, version),
        source: releases,
      }
    } catch (error) {
      if (deps.signal?.aborted) throw deps.signal.reason
      failure = error
      const next = deps.releases[index + 1]
      if (next) deps.write(`${(error as Error).message}; trying ${next}\n`)
    }
  }
  if (notNewer) return { version: notNewer, release: null, source: null }
  throw failure
}

/** Updates to the latest release and resolves to the exit code. */
export async function update(deps: UpdateDeps): Promise<number> {
  if (!installedVersions(deps.bundleDir)) {
    throw new UpdateError(
      'kettu update updates a daemon the install script installed; this one runs from ' +
        path.dirname(deps.bundleDir),
    )
  }
  const { version: latest, release, source } = await latestRelease(deps)
  if (release === null) {
    deps.write(`The Kettu daemon ${deps.version} is up to date.\n`)
    return 0
  }
  if (deps.beforeInstall && !(await deps.beforeInstall(latest))) {
    return 1
  }
  deps.write(`Updating the Kettu daemon from ${deps.version} to ${latest}\n`)
  let staged: { stageDir: string; filePath: string } | null = null
  try {
    if (deps.downloadPackage) {
      const fileName = daemonPackageFile(
        deps.platform ?? process.platform,
        deps.arch ?? process.arch,
      )
      const expectedSha256 = checksumForFile(release.checksums, fileName)
      if (expectedSha256) {
        const orderedSources = source
          ? [source, ...deps.releases.filter((item) => item !== source)]
          : deps.releases
        staged = await deps.downloadPackage({
          version: latest,
          fileName,
          expectedSha256,
          sources: orderedSources,
        })
      }
    }
    // The script tries the same places in the same order for the package alone, or verifies and
    // installs the pre-downloaded package when KETTU_PACKAGE_FILE is provided.
    const code = await deps.install(
      release.script,
      ['--version', latest, ...(deps.service ? [] : ['--no-service'])],
      {
        [CHECKSUMS_ENV]: release.checksums,
        ...(staged ? { [PACKAGE_FILE_ENV]: staged.filePath } : {}),
      },
    )
    if (code === 0 && deps.foreground) {
      deps.write(`The daemon running in the foreground runs ${latest} once you start it again.\n`)
    }
    return code
  } finally {
    if (staged) {
      await rm(staged.stageDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
