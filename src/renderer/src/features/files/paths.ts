// The Files pane's view of a project's paths: the filter's matching and the tree's rows. Paths are
// relative to the project's root, with `/` between segments.

export interface PathMatch {
  path: string
  score: number
  /** Indexes into `path` of the matched characters, for highlighting. */
  positions: number[]
}

const SEPARATORS = new Set(['/', '-', '_', '.', ' '])

function normalizeQuery(query: string): string {
  return query.toLowerCase().replace(/\s+/g, '')
}

/**
 * The score of `path`, whose lowercase form is `lower`, for a normalized query, with the indexes
 * of the matched characters written into `positions`; null when they do not appear in order.
 */
function scorePath(q: string, path: string, lower: string, positions: number[]): number | null {
  const nameStart = path.lastIndexOf('/', path.length - 2) + 1
  // As fzf's first algorithm: forward to the end of the first full match, then back from there,
  // which settles on the shortest stretch that ends there.
  let at = 0
  for (let i = 0; i < q.length; i++) {
    at = lower.indexOf(q[i]!, at)
    if (at < 0) return null
    at++
  }
  at--
  for (let i = q.length - 1; i >= 0; i--) {
    while (lower[at] !== q[i]) at--
    positions[i] = at
    at--
  }
  let score = 0
  for (let i = 0; i < q.length; i++) {
    const index = positions[i]!
    score += 1
    if (i > 0 && positions[i - 1] === index - 1) score += 5
    if (index === 0 || SEPARATORS.has(path[index - 1]!)) score += 4
    if (index >= nameStart) score += 2
  }
  return score - path.length / 1000
}

const ranksBefore = (score: number, path: string, other: PathMatch): boolean =>
  score > other.score || (score === other.score && path < other.path)

const lowerCase = new WeakMap<readonly string[], string[]>()

/**
 * The best `limit` paths for the query, without sorting every match, for a list too long to rank
 * on each keystroke, and how many matched in all. The query's characters must appear in the path
 * in order, ignoring case and spaces; consecutive characters, characters at the start of a word
 * and characters in the file name count for more, and a shorter path wins a tie. A folder's path
 * ends in `/`, and its last segment is its name. A list's lowercase form is kept while it lives.
 */
export function rankPaths(
  query: string,
  paths: readonly string[],
  limit: number,
): { matches: PathMatch[]; total: number } {
  if (limit <= 0) return { matches: [], total: 0 }
  const q = normalizeQuery(query)
  let lower = lowerCase.get(paths)
  if (!lower) {
    lower = paths.map((path) => path.toLowerCase())
    lowerCase.set(paths, lower)
  }
  const best: PathMatch[] = []
  const positions = new Array<number>(q.length)
  let total = 0
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i]!
    const score = q ? scorePath(q, path, lower[i]!, positions) : 0
    if (score === null) continue
    total++
    if (best.length === limit && !ranksBefore(score, path, best[limit - 1]!)) continue
    let low = 0
    let high = best.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (ranksBefore(score, path, best[middle]!)) high = middle
      else low = middle + 1
    }
    best.splice(low, 0, { path, score, positions: positions.slice() })
    if (best.length > limit) best.pop()
  }
  return { matches: best, total }
}

/** The best `limit` matches, ranked as `rankPaths` ranks them. */
export function bestPaths(query: string, paths: readonly string[], limit: number): PathMatch[] {
  return rankPaths(query, paths, limit).matches
}

export interface Folder {
  folders: string[]
  files: string[]
  /** Direct symlinked folders pointing outside the project; rendered as non-expandable notices. */
  externalSymlinks?: string[]
}

const byName = (a: string, b: string) => {
  const na = nameOf(a)
  const nb = nameOf(b)
  const x = na.toLowerCase()
  const y = nb.toLowerCase()
  if (x !== y) return x < y ? -1 : 1
  if (na !== nb) return na < nb ? -1 : 1
  return a < b ? -1 : a > b ? 1 : 0
}

function sortUniqueByName(items: string[]): string[] {
  items.sort(byName)
  if (items.length <= 1) return items
  let write = 1
  for (let read = 1; read < items.length; read++) {
    if (items[read] !== items[write - 1]) items[write++] = items[read]!
  }
  items.length = write
  return items
}

/**
 * Each folder's direct children, folders and files apart, keyed by the folder's path ('' is the
 * root). `empty` names folders with nothing in them, which no file path gives.
 */
export function indexFolders(
  paths: readonly string[],
  empty: readonly string[] = [],
  externalSymlinks: readonly string[] = [],
): Map<string, Folder> {
  const index = new Map<string, Folder>([['', { folders: [], files: [] }]])
  const folder = (path: string): Folder => {
    let entry = index.get(path)
    if (!entry) {
      entry = { folders: [], files: [] }
      index.set(path, entry)
      const slash = path.lastIndexOf('/')
      folder(slash < 0 ? '' : path.slice(0, slash)).folders.push(path)
    }
    return entry
  }
  for (const path of paths) {
    if (path === '') continue
    const slash = path.lastIndexOf('/')
    folder(slash < 0 ? '' : path.slice(0, slash)).files.push(path)
  }
  for (const path of empty) if (path !== '') folder(path)
  for (const path of externalSymlinks) {
    if (path === '') continue
    const slash = path.lastIndexOf('/')
    const parent = folder(slash < 0 ? '' : path.slice(0, slash))
    parent.externalSymlinks ??= []
    parent.externalSymlinks.push(path)
  }
  for (const entry of index.values()) {
    sortUniqueByName(entry.folders)
    // Never render a path as both a folder and a file if a concurrent scan/mutation mixed them.
    if (entry.files.length > 0) {
      entry.files = sortUniqueByName(entry.files.filter((file) => !index.has(file)))
    }
    if (entry.externalSymlinks?.length) {
      const fileSet = entry.files.length > 0 ? new Set(entry.files) : null
      const links = sortUniqueByName(
        entry.externalSymlinks.filter((link) => !index.has(link) && !fileSet?.has(link)),
      )
      if (links.length > 0) entry.externalSymlinks = links
      else delete entry.externalSymlinks
    }
  }
  return index
}

/** Whether `path` lies inside one of `folders`, below it. */
export function insideAny(path: string, folders: ReadonlySet<string>): boolean {
  for (let folder = folderOf(path); folder !== ''; folder = folderOf(folder)) {
    if (folders.has(folder)) return true
  }
  return false
}

/**
 * The folders of `index` that hold none of the files and empty folders git does not ignore, so
 * that all in them is ignored.
 */
export function ignoredOnly(
  index: ReadonlyMap<string, Folder>,
  files: readonly string[],
  empty: readonly string[],
  externalSymlinks: readonly string[] = [],
): string[] {
  const holding = new Set<string>()
  // A folder already counted has every folder above it counted too.
  const hold = (from: string) => {
    for (let folder = from; folder !== '' && !holding.has(folder); folder = folderOf(folder)) {
      holding.add(folder)
    }
  }
  for (const path of files) hold(folderOf(path))
  for (const folder of empty) hold(folder)
  for (const link of externalSymlinks) hold(folderOf(link))
  return [...index.keys()].filter((folder) => folder !== '' && !holding.has(folder))
}

/**
 * The index with the insides of folders read one at a time, which the list left empty or partial;
 * a read folder's own folders come in empty until they are read too. Only folders `unread` names
 * take their read.
 */
export function withReads(
  index: ReadonlyMap<string, Folder>,
  reads: readonly (readonly [string, Folder])[],
  unread: (folder: string) => boolean,
): Map<string, Folder> {
  const out = new Map(index)
  // A folder before the folders in it, which its read brings into the index.
  const ordered = [...reads].sort(([a], [b]) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))
  for (const [folder, read] of ordered) {
    if (!out.has(folder) || !unread(folder)) continue
    const folders = sortUniqueByName([...read.folders])
    const folderSet = folders.length > 0 ? new Set(folders) : null
    const files = sortUniqueByName(
      folderSet ? read.files.filter((file) => !folderSet.has(file)) : [...read.files],
    )
    const fileSet = files.length > 0 ? new Set(files) : null
    const externalSymlinks = read.externalSymlinks?.length
      ? sortUniqueByName(
          read.externalSymlinks.filter((link) => !folderSet?.has(link) && !fileSet?.has(link)),
        )
      : undefined
    out.set(folder, {
      folders,
      files,
      ...(externalSymlinks && externalSymlinks.length > 0 && { externalSymlinks }),
    })
    for (const inner of folders) if (!out.has(inner)) out.set(inner, { folders: [], files: [] })
  }
  return out
}

export interface TreeRow {
  path: string
  depth: number
  folder: boolean
  /** True for a symlinked folder pointing outside the workspace (non-expandable). */
  externalSymlink?: boolean
}

/** The rows on screen: each folder's folders, external symlinks, then its files, and the insides of open folders. */
export function treeRows(index: Map<string, Folder>, open: ReadonlySet<string>): TreeRow[] {
  const rows: TreeRow[] = []
  const walk = (path: string, depth: number) => {
    const entry = index.get(path)
    if (!entry) return
    for (const folder of entry.folders) {
      rows.push({ path: folder, depth, folder: true })
      if (open.has(folder)) walk(folder, depth + 1)
    }
    for (const link of entry.externalSymlinks ?? []) {
      rows.push({ path: link, depth, folder: false, externalSymlink: true })
    }
    for (const file of entry.files) rows.push({ path: file, depth, folder: false })
  }
  walk('', 0)
  return rows
}

export function nameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

export function folderOf(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash < 0 ? '' : path.slice(0, slash)
}

/** Every folder above the path, outermost first, so revealing a file can open them. */
export function foldersAbove(path: string): string[] {
  const folders: string[] = []
  let slash = path.indexOf('/')
  while (slash >= 0) {
    folders.push(path.slice(0, slash))
    slash = path.indexOf('/', slash + 1)
  }
  return folders
}

/** Collects all known project folders (file ancestors, empty, ignored, and partial) for O(1) lookup. */
export function collectKnownFolders(
  paths: readonly string[],
  folders: readonly string[] = [],
  ignored: readonly string[] = [],
  ignoredFolders: readonly string[] = [],
  externalSymlinks: readonly string[] = [],
  partialFolders: readonly string[] = [],
): ReadonlySet<string> {
  const knownFolders = new Set<string>()
  const addWithAncestors = (folder: string): void => {
    for (
      let current = folder;
      current !== '' && !knownFolders.has(current);
      current = folderOf(current)
    ) {
      knownFolders.add(current)
    }
  }
  for (const file of paths) addWithAncestors(folderOf(file))
  for (const folder of folders) addWithAncestors(folder)
  for (const file of ignored) addWithAncestors(folderOf(file))
  for (const folder of ignoredFolders) addWithAncestors(folder)
  for (const folder of partialFolders) addWithAncestors(folder)
  // Add only ancestor folders of external symlinks, never the non-expandable links themselves.
  for (const link of externalSymlinks) addWithAncestors(folderOf(link))
  return knownFolders
}

/** `name` in `folder`, '' being the project's own. */
export function joinPath(folder: string, name: string): string {
  return folder === '' ? name : `${folder}/${name}`
}

/** Whether `path` is `folder` or lies inside it. */
export function isWithin(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`)
}

/** The paths that no other of them holds, in their order: a folder stands for what is in it. */
export function outermost(paths: readonly string[]): string[] {
  return paths.filter((path) => !paths.some((other) => other !== path && isWithin(path, other)))
}

/** Where `path` is after `from` moved to `to`: itself when it is neither `from` nor inside it. */
export function movedPath(path: string, from: string, to: string): string {
  return isWithin(path, from) ? `${to}${path.slice(from.length)}` : path
}
