import {
  compareReleaseVersions,
  isPrereleaseVersion,
  parseReleaseVersion,
  type ReleaseNotes,
  type ReleaseNotesRange,
} from '@shared/updates'

/** Every release carries the metadata of all its installers, so a page holds only a few. */
export const RELEASE_NOTES_LIST_PER_PAGE = 10
export const RELEASE_NOTES_LIST_MAX_PAGES = 6
export const RELEASE_NOTES_LIST_MAX_BYTES = 8 * 1024 * 1024

/** How many versions are asked of the mirrors at the same time. */
const MIRROR_BATCH_SIZE = 5
const RATE_LIMIT_DEFAULT_MS = 60_000
const RATE_LIMIT_MAX_MS = 60 * 60 * 1000

export interface GitHubReleasesPage {
  items: ReleaseNotes[]
  /** Every published version on the page, with those that `items` leaves out. */
  versions: string[]
  /** Those of `versions` whose notes were too long to take. */
  tooLong: string[]
  hasMore: boolean
}

export interface ListedReleases {
  /** Releases in `(from, to]` that were read, each version once. */
  releases: Map<string, ReleaseNotes>
  /**
   * The oldest version of the range seen. A version above it that is neither read nor in `tooLong`
   * is not in the list.
   */
  oldestSeen: string | null
  /** Versions in `(from, to]` that are in the list without their notes, which were too long. */
  tooLong: Set<string>
  /** Older releases of the range were left out, because of the limit or the page cap. */
  truncated: boolean
  /** Why reading stopped early; what was read before is kept. */
  error: unknown
}

/**
 * Reads the GitHub list page by page until a page with nothing above the start version, the limit
 * or a failed page. The list is in the order of publishing, so an old version among newer ones,
 * such as a fix for an older branch, does not end it.
 */
export async function listReleasesInRange(
  fromVersion: string,
  toVersion: string,
  limit: number,
  readPage: (page: number) => Promise<GitHubReleasesPage>,
): Promise<ListedReleases> {
  const includePrerelease = isPrereleaseVersion(toVersion)
  const releases = new Map<string, ReleaseNotes>()
  const tooLong = new Set<string>()
  let oldestSeen: string | null = null
  const counts = (version: string): boolean => includePrerelease || !isPrereleaseVersion(version)
  const inRange = (version: string): boolean =>
    counts(version) &&
    compareReleaseVersions(version, toVersion) <= 0 &&
    compareReleaseVersions(version, fromVersion) > 0

  for (let page = 1; page <= RELEASE_NOTES_LIST_MAX_PAGES; page++) {
    let result: GitHubReleasesPage
    try {
      result = await readPage(page)
    } catch (error) {
      return { releases, oldestSeen, tooLong, truncated: false, error }
    }
    for (const version of result.versions) {
      if (!inRange(version)) continue
      if (oldestSeen === null || compareReleaseVersions(version, oldestSeen) < 0) {
        oldestSeen = version
      }
    }
    for (const item of result.items) {
      if (!inRange(item.version)) continue
      // A release published while paging moves the last one of a page onto the next page too.
      if (!releases.has(item.version)) releases.set(item.version, item)
    }
    for (const version of result.tooLong) if (inRange(version)) tooLong.add(version)
    if (releases.size > limit) {
      return { releases, oldestSeen, tooLong, truncated: true, error: null }
    }
    const counted = result.versions.filter(counts)
    const reachedFrom =
      counted.length > 0 &&
      counted.every((version) => compareReleaseVersions(version, fromVersion) <= 0)
    if (reachedFrom || !result.hasMore) {
      return { releases, oldestSeen, tooLong, truncated: false, error: null }
    }
  }
  return { releases, oldestSeen, tooLong, truncated: true, error: null }
}

/**
 * The stable versions in `(from, to]` that may exist but were not read, newest first, or null when
 * they cannot be told from the version numbers. `listed` holds those that do exist.
 */
export function unreadPatchVersions(
  fromVersion: string,
  toVersion: string,
  oldestSeen: string | null,
  listed: ReadonlySet<string>,
  has: (version: string) => boolean,
): string[] | null {
  const from = parseReleaseVersion(fromVersion)
  const to = parseReleaseVersion(toVersion)
  if (!from || !to || from.pre.length > 0 || to.pre.length > 0) return null
  if (from.major !== to.major || from.minor !== to.minor) return null
  const unread: string[] = []
  for (let patch = to.patch; patch > from.patch; patch--) {
    const version = `${to.major}.${to.minor}.${patch}`
    if (has(version)) continue
    const absentFromList =
      patch !== to.patch &&
      !listed.has(version) &&
      oldestSeen !== null &&
      compareReleaseVersions(version, oldestSeen) >= 0
    if (!absentFromList) unread.push(version)
  }
  return unread
}

/**
 * Reads versions a few at a time, newest first, and stops when a whole batch had no answer or
 * `enough` says that no version from the given one down is needed.
 */
export async function readFromMirrors(
  versions: readonly string[],
  read: (version: string) => Promise<ReleaseNotes | null>,
  enough: (next: string, found: readonly ReleaseNotes[]) => boolean,
): Promise<ReleaseNotes[]> {
  const found: ReleaseNotes[] = []
  for (let start = 0; start < versions.length; start += MIRROR_BATCH_SIZE) {
    if (enough(versions[start]!, found)) break
    const batch = await Promise.all(
      versions.slice(start, start + MIRROR_BATCH_SIZE).map((v) => read(v).catch(() => null)),
    )
    const answered = batch.filter((item) => item !== null)
    if (answered.length === 0) break
    found.push(...answered)
  }
  return found
}

/**
 * Builds the range from the newest `limit` versions that were read, newest first. `missing` holds
 * the versions known to be absent, which take none of those places, or null when some may be absent
 * without it being known which.
 */
export function buildReleaseNotesRange(
  fromVersion: string,
  toVersion: string,
  limit: number,
  releases: ReadonlyMap<string, ReleaseNotes>,
  missing: readonly string[] | null,
  truncated: boolean,
): ReleaseNotesRange {
  const newestFirst = (versions: Iterable<string>): string[] =>
    [...versions].sort((a, b) => compareReleaseVersions(b, a))
  const read = newestFirst(releases.keys())
  const shown = read.slice(0, limit)
  const absent = newestFirst(new Set(missing ?? [])).filter((version) => !releases.has(version))
  // With every place taken, what is older than the last one is left out rather than missing.
  const oldest = shown.length === limit ? shown.at(-1) : undefined
  const shownMissing =
    oldest === undefined
      ? absent
      : absent.filter((version) => compareReleaseVersions(version, oldest) > 0)
  const leftOut = read.length > shown.length || absent.length > shownMissing.length
  return {
    fromVersion,
    toVersion,
    releases: shown.flatMap((version) => releases.get(version) ?? []),
    ...(missing === null || shownMissing.length > 0 ? { partial: true } : {}),
    ...(shownMissing.length > 0 ? { missing: shownMissing } : {}),
    ...(truncated || leftOut ? { truncated: true } : {}),
  }
}

/** Holds back GitHub API requests after a rate limit until GitHub accepts them again. */
export class GitHubRateLimit {
  private until = 0
  private status = 0

  constructor(private readonly now: () => number) {}

  /** The status of the answer that set the limit while it lasts, or null. */
  active(): number | null {
    return this.now() < this.until ? this.status : null
  }

  note(response: Response): void {
    const now = this.now()
    const retryAfter = Number(response.headers.get('retry-after') ?? Number.NaN) * 1000
    const reset =
      response.headers.get('x-ratelimit-remaining') === '0'
        ? Number(response.headers.get('x-ratelimit-reset') ?? Number.NaN) * 1000 - now
        : Number.NaN
    const wait = [retryAfter, reset].find((ms) => Number.isFinite(ms) && ms > 0)
    this.status = response.status
    this.until = now + Math.min(wait ?? RATE_LIMIT_DEFAULT_MS, RATE_LIMIT_MAX_MS)
  }
}
