// Pure helpers for disambiguating same-basename `@` file/folder mentions, matching draft
// attachments accurately by path or URI, and computing minimal distinguishing chip labels.

export interface MentionPathRow {
  path: string
  folder: boolean
  rootPath?: string
  rootLabel?: string
  disambiguate?: boolean
}

export interface MentionAttachmentLike {
  key: string
  name: string
  kind: string
  status?: string
  thumb?: string | null
  /** Project-relative path when attached from a workspace mention in the current root. */
  path?: string
  /** Optional host attachment metadata (used for `file://` URI path matching after restore). */
  attachment?: { uri?: string | null } | null
}

export interface MentionInsertOptions {
  /** Known project-relative paths of the same kind (files or folders) in the current root. */
  peerPaths?: readonly string[]
  /** Already-attached draft items that may collide with a bare basename. */
  attached?: readonly Pick<MentionAttachmentLike, 'name' | 'kind' | 'path'>[]
  /** Equality predicate for comparing workspace root paths (defaults to exact equality). */
  sameRoot?: (a: string, b: string) => boolean
}

const basenameIndexCache = new WeakMap<readonly string[], ReadonlyMap<string, string | null>>()

/** Normalizes slashes and removes leading `./` and trailing `/` from a workspace-relative path. */
export function normalizeMentionPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

/** Returns the final path segment (filename or folder name) of a normalized path. */
export function mentionBasename(path: string): string {
  const normalized = normalizeMentionPath(path)
  const slash = normalized.lastIndexOf('/')
  return slash >= 0 ? normalized.slice(slash + 1) : normalized
}

/**
 * Indexes `paths` by lowercase basename: maps each basename to the sole normalized path that uses
 * it, or `null` when two or more distinct paths share that basename. Cached per array identity.
 */
function indexBasenames(paths: readonly string[]): ReadonlyMap<string, string | null> {
  const cached = basenameIndexCache.get(paths)
  if (cached) return cached
  const index = new Map<string, string | null>()
  for (const raw of paths) {
    const normalized = normalizeMentionPath(raw)
    if (!normalized) continue
    const key = mentionBasename(normalized).toLowerCase()
    const existing = index.get(key)
    if (existing === undefined) {
      index.set(key, normalized)
    } else if (existing !== null && existing !== normalized) {
      index.set(key, null)
    }
  }
  basenameIndexCache.set(paths, index)
  return index
}

/**
 * Reports whether choosing `row` in a single-folder project would collide on bare basename with
 * another file/folder in `peerPaths` or with an existing attachment in `attached`.
 */
export function hasMentionBasenameCollision(
  row: Pick<MentionPathRow, 'path' | 'folder'>,
  peerPaths?: readonly string[],
  attached?: readonly Pick<MentionAttachmentLike, 'name' | 'kind' | 'path'>[],
): boolean {
  const normalized = normalizeMentionPath(row.path)
  if (!normalized) return false
  const baseKey = mentionBasename(normalized).toLowerCase()

  if (peerPaths && peerPaths.length > 0) {
    const indexed = indexBasenames(peerPaths).get(baseKey)
    if (indexed === null || (indexed !== undefined && indexed !== normalized)) {
      return true
    }
  }

  if (attached && attached.length > 0) {
    for (const item of attached) {
      if (item.kind === 'text') continue
      if ((item.kind === 'folder') !== row.folder) continue
      const itemPath = item.path ? normalizeMentionPath(item.path) : null
      if (itemPath !== null) {
        if (itemPath === normalized) {
          // Keep disambiguated insertion consistent if this path is already attached by path.
          if (normalizeMentionPath(item.name).includes('/')) return true
          continue
        }
        if (mentionBasename(itemPath).toLowerCase() === baseKey) return true
      } else {
        const itemName = normalizeMentionPath(item.name)
        if (mentionBasename(itemName).toLowerCase() === baseKey) return true
      }
    }
  }

  return false
}

/**
 * Computes the text inserted after `@` when choosing `row`:
 * - Multi-folder projects (`row.rootPath`) insert `<path>` inside `currentCwd` and
 *   `<rootLabel>/<path>` for external roots.
 * - Single-folder projects keep the bare basename when unambiguous, and insert the relative
 *   `row.path` when another file/folder or existing attachment shares the same basename.
 */
export function resolveMentionInsertName(
  row: MentionPathRow,
  currentCwd: string | null,
  options?: MentionInsertOptions,
): string {
  const suffix = row.folder ? '/' : ''
  if (row.rootPath) {
    const sameRoot = options?.sameRoot ?? ((a: string, b: string) => a === b)
    if (currentCwd && sameRoot(row.rootPath, currentCwd)) {
      return `${row.path}${suffix}`
    }
    return row.rootLabel ? `${row.rootLabel}/${row.path}${suffix}` : `${row.path}${suffix}`
  }

  const shouldDisambiguate =
    row.disambiguate === true ||
    hasMentionBasenameCollision(row, options?.peerPaths, options?.attached)
  if (shouldDisambiguate) {
    return `${row.path}${suffix}`
  }
  return `${mentionBasename(row.path)}${suffix}`
}

/**
 * Display name stored on the draft attachment tile so inline chip resolution and tray tiles match
 * `resolveMentionInsertName`. Returns `undefined` when the default basename is unambiguous.
 */
export function resolveMentionAttachName(
  row: MentionPathRow,
  currentCwd: string | null,
  options?: MentionInsertOptions,
): string | undefined {
  const inserted = resolveMentionInsertName(row, currentCwd, options)
  const stripped = row.folder && inserted.endsWith('/') ? inserted.slice(0, -1) : inserted
  if (row.rootPath) return stripped
  return stripped === mentionBasename(row.path) ? undefined : stripped
}

/** Decodes a `file://` URI into a forward-slash filesystem path, or returns null if unusable. */
export function decodeFileUriPath(uri: string): string | null {
  if (!/^file:\/\//i.test(uri)) return null
  let pathname: string
  try {
    pathname = decodeURIComponent(new URL(uri).pathname)
  } catch {
    return null
  }
  // Windows file URIs look like `/C:/path/to/file`.
  if (/^\/[a-zA-Z]:\//.test(pathname)) {
    pathname = pathname.slice(1)
  }
  return pathname.replace(/\\/g, '/').replace(/\/+$/, '')
}

function uriMatchesRelativePath(uri: string, relativePath: string): boolean {
  const decoded = decodeFileUriPath(uri)
  if (!decoded) return false
  const suffix = `/${relativePath}`
  if (decoded.endsWith(suffix)) return true
  // Case-insensitive fallback for Windows drive paths.
  if (/^[a-zA-Z]:\//.test(decoded)) {
    return decoded.toLowerCase().endsWith(suffix.toLowerCase())
  }
  return false
}

/**
 * Matches an `@token` against draft or sent attachments, preferring exact project-relative `path`
 * matches over name matches and falling back to unambiguous `file://` URI suffix matching (so
 * restored drafts whose tiles carry bare basenames still bind each relative-path mention to its
 * own attachment).
 */
export function matchAttachmentForMention<T extends MentionAttachmentLike>(
  token: string,
  attachments: readonly T[],
): T | undefined {
  const normalized = normalizeMentionPath(token)
  if (!normalized) return undefined

  const candidates = attachments.filter((item) => item.kind !== 'text')
  if (candidates.length === 0) return undefined

  const hasTrailingSlash = token.endsWith('/')

  // 1. Exact path match on attachments that recorded their project-relative path.
  const byPath = candidates.find((item) => {
    if (!item.path) return false
    const itemPath = normalizeMentionPath(item.path)
    if (itemPath !== normalized) return false
    if (hasTrailingSlash && item.kind !== 'folder') return false
    return true
  })
  if (byPath) return byPath

  // 2. Exact name or `mentionedAs` match (e.g. `src/a/index.vue`, `index.vue`, or `src/dir/`).
  const byName = candidates.find((item) => {
    const mentioned = item.kind === 'folder' ? `${item.name}/` : item.name
    if (mentioned === token || item.name === token) return true
    if (token.startsWith('./')) {
      const stripped = token.slice(2)
      if (mentioned === stripped || item.name === stripped) return true
    }
    return false
  })
  if (byName) return byName

  // 3. Unambiguous `file://` URI suffix match when `token` carries a relative path.
  if (normalized.includes('/')) {
    const uriMatches = candidates.filter((item) => {
      if (hasTrailingSlash && item.kind !== 'folder') return false
      const uri = item.attachment?.uri
      return typeof uri === 'string' && uriMatchesRelativePath(uri, normalized)
    })
    if (uriMatches.length === 1) return uriMatches[0]
  }

  return undefined
}

/**
 * Computes the minimal distinguishing trailing path for each unique path in `paths` that shares a
 * basename with at least one other distinct path. Paths with unique basenames map to their bare
 * basename.
 */
export function minimalDisambiguatedPaths(paths: readonly string[]): Map<string, string> {
  const result = new Map<string, string>()
  const uniqueByLowerBase = new Map<string, string[]>()

  for (const raw of paths) {
    const normalized = normalizeMentionPath(raw)
    if (!normalized || result.has(normalized)) continue
    result.set(normalized, mentionBasename(normalized))
    const baseKey = mentionBasename(normalized).toLowerCase()
    let group = uniqueByLowerBase.get(baseKey)
    if (!group) {
      group = []
      uniqueByLowerBase.set(baseKey, group)
    }
    group.push(normalized)
  }

  for (const group of uniqueByLowerBase.values()) {
    if (group.length < 2) continue
    const segmented = group.map((full) => ({ full, segs: full.split('/') }))
    for (const entry of segmented) {
      const total = entry.segs.length
      if (total <= 1) {
        result.set(entry.full, entry.full)
        continue
      }
      let chosen = entry.full
      for (let take = 2; take <= total; take++) {
        const suffix = entry.segs.slice(total - take).join('/')
        const suffixLower = suffix.toLowerCase()
        const collides = segmented.some((other) => {
          if (other === entry) return false
          if (other.segs.length < take) return false
          const otherSuffix = other.segs.slice(other.segs.length - take).join('/')
          return take < total ? otherSuffix.toLowerCase() === suffixLower : otherSuffix === suffix
        })
        if (!collides) {
          chosen = suffix
          break
        }
      }
      result.set(entry.full, chosen)
    }
  }

  return result
}

export interface LabelableMentionChip {
  kind: string
  label: string
  path?: string
  /** Optional raw token text used to derive a path when `path` is absent (e.g. external roots). */
  tokenPath?: string
}

/**
 * Updates `label` in place on file/image chips that share a basename across distinct paths so each
 * colliding inline chip displays its minimal distinguishing parent directory (e.g.
 * `layout/index.vue` and `foo/index.vue`).
 */
export function disambiguateMentionChipLabels<T extends LabelableMentionChip>(chips: T[]): T[] {
  const targets: { chip: T; fullPath: string }[] = []
  for (const chip of chips) {
    if (chip.kind !== 'file' && chip.kind !== 'image') continue
    const rawPath = chip.path ?? chip.tokenPath
    if (!rawPath) continue
    const normalized = normalizeMentionPath(rawPath)
    if (!normalized) continue
    targets.push({ chip, fullPath: normalized })
  }
  if (targets.length < 2) return chips

  const labels = minimalDisambiguatedPaths(targets.map((entry) => entry.fullPath))
  for (const { chip, fullPath } of targets) {
    const disambiguated = labels.get(fullPath)
    if (disambiguated && disambiguated !== chip.label) {
      chip.label = disambiguated
    }
  }
  return chips
}
