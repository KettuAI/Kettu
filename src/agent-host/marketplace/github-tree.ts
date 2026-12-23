// Files of a GitHub repository without its archive: the commit a ref is at, the file tree at that
// commit, and single files of it. Every read names the commit, so what is put together from several
// files is never of two versions. The commit and the tree each take one request of GitHub's API,
// which allows 60 an hour for an address without a sign-in; a file takes none.

import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import path from 'node:path'
import { hostFetch } from '../network'
import { LocalizedError } from '../localized-error'
import { mapLimit } from '../map-limit'
import { entryPath } from './tarball'

export interface GithubRepository {
  owner: string
  repo: string
}

/** A file of a repository's tree, by its path in the repository. */
export interface TreeFile {
  path: string
  /** The id git gives the content, which a download is checked against. */
  sha: string
  size: number
  mode: number
}

export interface RepositoryTree {
  commit: string
  files: TreeFile[]
  /** The paths of links and submodules, which are never followed. */
  links: string[]
  /** Paths that leave their folder or that a file system Kettu runs on refuses. */
  unsafe: string[]
}

const HOUR_MS = 60 * 60_000
const TIMEOUT_MS = 30_000
/** GitHub cuts a tree at 7 MB; its answer is that and little more. */
const TREE_BYTES = 32 * 1024 * 1024
const FILES_AT_ONCE = 10
const SHA = /^[0-9a-f]{40}$/

/** GitHub refused a request because too many came from this address. */
export class GithubLimitError extends LocalizedError {
  /** When GitHub answers again. */
  readonly until: number

  constructor(until: number) {
    super({ key: 'marketSkills.github.limited' })
    this.name = 'GithubLimitError'
    this.until = until
  }
}

/** When a refusal for too many requests ends; null for any other answer. */
function limitedUntil(response: Response): number | null {
  const after = Number(response.headers.get('retry-after') ?? NaN)
  const spent = response.headers.get('x-ratelimit-remaining') === '0'
  if (response.status !== 429 && !(response.status === 403 && (spent || after > 0))) return null
  const now = Date.now()
  const reset = Number(response.headers.get('x-ratelimit-reset') ?? NaN) * 1000
  const until = after > 0 ? now + after * 1000 : spent && reset > 0 ? reset : now + HOUR_MS
  return Math.min(Math.max(until, now + 1000), now + HOUR_MS)
}

interface Receiving {
  stop?: AbortSignal
  /** Whether each piece that comes starts the time limit again, for what may be large. */
  renews?: boolean
}

/** Hands the body of a GET on in pieces, at most `max` bytes; anything but a success throws. */
async function receive(
  url: string,
  max: number,
  headers: Record<string, string>,
  fetcher: typeof fetch,
  take: (piece: Uint8Array) => void | Promise<void>,
  { stop, renews }: Receiving = {},
): Promise<void> {
  const late = new AbortController()
  const timer = setTimeout(() => late.abort(), TIMEOUT_MS)
  const signal = stop ? AbortSignal.any([late.signal, stop]) : late.signal
  try {
    const response = await fetcher(url, { signal, headers: { 'user-agent': 'Kettu', ...headers } })
    if (!response.ok) {
      void response.body?.cancel()
      const until = limitedUntil(response)
      if (until !== null) throw new GithubLimitError(until)
      // The API answers 422 for a ref that names no commit.
      if (response.status === 404 || response.status === 422) {
        throw new LocalizedError({ key: 'marketSkills.github.notFound' })
      }
      throw new LocalizedError({
        key: 'marketSkills.github.status',
        params: { status: response.status },
      })
    }
    let size = 0
    const reader = response.body?.getReader()
    while (reader) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > max) {
        void reader.cancel()
        throw new LocalizedError({ key: 'marketSkills.github.unexpected', params: { url } })
      }
      if (renews) timer.refresh()
      await take(value)
    }
  } catch (error) {
    if (error instanceof LocalizedError || error instanceof WriteError) throw error
    stop?.throwIfAborted()
    throw new LocalizedError(
      late.signal.aborted
        ? { key: 'marketSkills.github.timeout', params: { seconds: TIMEOUT_MS / 1000 } }
        : {
            key: 'marketSkills.github.unreachable',
            params: { reason: (error as Error).message },
          },
      { cause: error },
    )
  } finally {
    clearTimeout(timer)
  }
}

/** The disk refused what came, which asking for it again does not change. */
class WriteError extends Error {}

/** The body of a GET, as `receive` reads it. */
async function get(
  url: string,
  max: number,
  headers: Record<string, string>,
  fetcher: typeof fetch,
  stop?: AbortSignal,
): Promise<Buffer> {
  const pieces: Uint8Array[] = []
  await receive(url, max, headers, fetcher, (piece) => void pieces.push(piece), { stop })
  return Buffer.concat(pieces)
}

const api = (
  { owner, repo }: GithubRepository,
  path: string,
  accept: string,
  max: number,
  fetcher: typeof fetch,
): Promise<Buffer> =>
  get(
    `https://api.github.com/repos/${owner}/${repo}${path && `/${path}`}`,
    max,
    { accept, 'x-github-api-version': '2022-11-28' },
    fetcher,
  )

/** The commit a branch, a tag, a commit or `HEAD` is at. */
export async function commitAt(
  repository: GithubRepository,
  ref: string,
  fetcher: typeof fetch = hostFetch,
): Promise<string> {
  const path = `commits/${encodeURIComponent(ref)}`
  const body = await api(repository, path, 'application/vnd.github.sha', 1024, fetcher)
  const commit = body.toString('utf8').trim()
  if (!SHA.test(commit)) {
    throw new LocalizedError({ key: 'marketSkills.github.unexpected', params: { url: path } })
  }
  return commit
}

function parsed(body: Buffer): Record<string, unknown> | null {
  try {
    const value = JSON.parse(body.toString('utf8')) as unknown
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** What GitHub says of a repository beside its files. */
export interface RepositoryInfo {
  description: string | null
  homepage: string | null
  topics: string[]
  /** The SPDX id of the license GitHub found; null for none or one it does not know. */
  license: string | null
}

export interface RepositoryRelease {
  tag: string
  notes: string | null
}

const INFO_BYTES = 1024 * 1024
const filled = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null

/** A repository's description, homepage, topics and license, in one request of GitHub's API. */
export async function repositoryInfo(
  repository: GithubRepository,
  fetcher: typeof fetch = hostFetch,
): Promise<RepositoryInfo> {
  const answer = parsed(
    await api(repository, '', 'application/vnd.github+json', INFO_BYTES, fetcher),
  )
  const spdx = filled((answer?.license as { spdx_id?: unknown } | null | undefined)?.spdx_id)
  return {
    description: filled(answer?.description),
    homepage: filled(answer?.homepage),
    topics: Array.isArray(answer?.topics)
      ? answer.topics.filter((topic): topic is string => typeof topic === 'string')
      : [],
    license: spdx === 'NOASSERTION' ? null : spdx,
  }
}

/** The newest release that is out and no pre-release; null for a repository without one. */
export async function latestRelease(
  repository: GithubRepository,
  fetcher: typeof fetch = hostFetch,
): Promise<RepositoryRelease | null> {
  const answer = parsed(
    await api(repository, 'releases/latest', 'application/vnd.github+json', INFO_BYTES, fetcher),
  )
  const tag = filled(answer?.tag_name)
  return tag === null ? null : { tag, notes: filled(answer?.body) }
}

/** The release of a tag, in one request of GitHub's API; throws when the tag has none. */
export async function releaseAt(
  repository: GithubRepository,
  tag: string,
  fetcher: typeof fetch = hostFetch,
): Promise<RepositoryRelease> {
  const path = `releases/tags/${tag.split('/').map(encodeURIComponent).join('/')}`
  const answer = parsed(
    await api(repository, path, 'application/vnd.github+json', INFO_BYTES, fetcher),
  )
  return { tag, notes: filled(answer?.body) }
}

const isSize = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0

/** Every file of the repository at a commit; throws when GitHub lists only some of them. */
export async function treeAt(
  repository: GithubRepository,
  commit: string,
  fetcher: typeof fetch = hostFetch,
): Promise<RepositoryTree> {
  const path = `git/trees/${commit}?recursive=1`
  const body = await api(repository, path, 'application/vnd.github+json', TREE_BYTES, fetcher)
  const answer = parsed(body)
  if (!Array.isArray(answer?.tree)) {
    throw new LocalizedError({ key: 'marketSkills.github.unexpected', params: { url: path } })
  }
  if (answer.truncated === true) {
    throw new LocalizedError({ key: 'marketSkills.github.treeTooLarge' })
  }
  const tree: RepositoryTree = { commit, files: [], links: [], unsafe: [] }
  for (const entry of answer.tree as Record<string, unknown>[]) {
    const { path: name, mode, type, sha, size } = entry
    if (type === 'tree' || typeof name !== 'string') continue
    // Checked as the archive's entries are, which have the archive's top folder before them.
    if (entryPath(`${repository.repo}/${name}`) === null) tree.unsafe.push(name)
    else if (type !== 'blob' || mode === '120000') tree.links.push(name)
    else if (typeof sha === 'string' && SHA.test(sha) && isSize(size)) {
      tree.files.push({ path: name, sha, size, mode: mode === '100755' ? 0o755 : 0o644 })
    }
  }
  return tree
}

/** The id git gives a file with this content. */
export function blobSha(data: Uint8Array): string {
  return createHash('sha1').update(`blob ${data.byteLength}\0`).update(data).digest('hex')
}

const rawUrl = ({ owner, repo }: GithubRepository, commit: string, file: string): string =>
  `https://raw.githubusercontent.com/${owner}/${repo}/${commit}/${file.split('/').map(encodeURIComponent).join('/')}`

const notTheFile = (file: string): LocalizedError =>
  new LocalizedError({ key: 'marketSkills.github.unexpected', params: { url: file } })

/** One file of the repository at a commit; throws when it is not the content the tree names. */
export async function fileAt(
  repository: GithubRepository,
  commit: string,
  file: Pick<TreeFile, 'path' | 'sha' | 'size'>,
  fetcher: typeof fetch = hostFetch,
  stop?: AbortSignal,
): Promise<Buffer> {
  const data = await get(rawUrl(repository, commit, file.path), file.size, {}, fetcher, stop)
  if (blobSha(data) !== file.sha) throw notTheFile(file.path)
  return data
}

/** As `fileAt`, written to the new file `target` as it comes, so none is held in memory whole. */
async function saveFileAt(
  repository: GithubRepository,
  commit: string,
  file: Pick<TreeFile, 'path' | 'sha' | 'size'>,
  target: string,
  fetcher: typeof fetch,
  stop: AbortSignal,
): Promise<void> {
  const hash = createHash('sha1').update(`blob ${file.size}\0`)
  const handle = await open(target, 'w')
  try {
    await receive(
      rawUrl(repository, commit, file.path),
      file.size,
      {},
      fetcher,
      async (piece) => {
        hash.update(piece)
        try {
          await handle.writeFile(piece)
        } catch (error) {
          throw new WriteError((error as Error).message, { cause: error })
        }
      },
      { stop, renews: true },
    )
  } finally {
    await handle.close()
  }
  if (hash.digest('hex') !== file.sha) throw notTheFile(file.path)
}

/** Whether another try may bring what a request did not: nothing came, or not in time. */
const passing = (error: unknown): boolean =>
  error instanceof LocalizedError &&
  (error.key === 'marketSkills.github.unreachable' || error.key === 'marketSkills.github.timeout')

/**
 * Runs `run` for each item, a few at a time. The first that fails stops the rest, and is thrown
 * once none is under way any longer, so what they wrote can be removed.
 */
export async function each<T>(
  items: readonly T[],
  limit: number,
  run: (item: T, stop: AbortSignal) => Promise<void>,
  stop?: AbortSignal,
): Promise<void> {
  const failed = new AbortController()
  const signal = stop ? AbortSignal.any([failed.signal, stop]) : failed.signal
  let first: { error: unknown } | null = null
  await mapLimit(items, limit, async (item) => {
    if (signal.aborted) return
    try {
      await run(item, signal)
    } catch (error) {
      first ??= { error }
      failed.abort()
    }
  })
  stop?.throwIfAborted()
  if (first) throw (first as { error: unknown }).error
}

/**
 * The content of several files at a commit, by the id git gives it: a few are read at once, and
 * those with the same content once. One the network failed is tried once more; the first that
 * fails for good stops the rest.
 */
export async function filesAt(
  repository: GithubRepository,
  commit: string,
  files: readonly Pick<TreeFile, 'path' | 'sha' | 'size'>[],
  fetcher: typeof fetch = hostFetch,
): Promise<Map<string, Buffer>> {
  const wanted = [...new Map(files.map((file) => [file.sha, file])).values()]
  const read = new Map<string, Buffer>()
  await each(wanted, FILES_AT_ONCE, async (file, stop) => {
    const once = () => fileAt(repository, commit, file, fetcher, stop)
    const data = await once().catch((error: unknown) => {
      if (stop.aborted || !passing(error)) throw error
      return once()
    })
    read.set(file.sha, data)
  })
  return read
}

/**
 * As `filesAt`, each written to a file of its own that `take` is then given and moves away. Once
 * this has settled nothing is written any more.
 */
export async function saveFilesAt(
  repository: GithubRepository,
  commit: string,
  files: readonly Pick<TreeFile, 'path' | 'sha' | 'size'>[],
  dir: string,
  take: (sha: string, saved: string) => Promise<void>,
  fetcher: typeof fetch = hostFetch,
  stop?: AbortSignal,
): Promise<void> {
  const wanted = [...new Map(files.map((file) => [file.sha, file])).values()]
  await each(
    wanted,
    FILES_AT_ONCE,
    async (file, signal) => {
      const saved = path.join(dir, file.sha)
      const once = () => saveFileAt(repository, commit, file, saved, fetcher, signal)
      await once().catch((error: unknown) => {
        if (signal.aborted || !passing(error)) throw error
        return once()
      })
      await take(file.sha, saved)
    },
    stop,
  )
}
