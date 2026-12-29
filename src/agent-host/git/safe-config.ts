// Neutralizes repository-local Git configuration that can run arbitrary programs
// (core.fsmonitor, filter drivers, external diff/textconv drivers, hooks, pagers, ext:: transport)
// when Kettu invokes git on a repository it has not been asked to trust.

import {
  lstatSync,
  opendirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  type Dirent,
} from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
])

export const NETWORK_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'fetch',
  'pull',
  'push',
  'ls-remote',
  'clone',
])

// Explicit user-initiated write/network subcommands where repository hooks (e.g. pre-commit,
// pre-push, post-merge, post-checkout) are expected to run unless the caller disables them.
const HOOK_BEARING_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'commit',
  'merge',
  'rebase',
  'cherry-pick',
  'revert',
  'push',
  'checkout',
  'switch',
  'pull',
  'am',
  'apply',
])

// Explicit user-initiated write/checkout/index subcommands where repository clean/smudge/process
// filters (such as git-crypt or local git-lfs) must stay active so files are never silently
// committed in plaintext or checked out unsmudged.
const FILTER_BEARING_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'add',
  'commit',
  'update-index',
  'checkout',
  'switch',
  'restore',
  'reset',
  'merge',
  'rebase',
  'cherry-pick',
  'revert',
  'pull',
  'am',
  'apply',
])

const DIFF_CAPABLE_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'diff',
  'show',
  'log',
  'diff-tree',
  'diff-index',
  'diff-files',
])

const TEXTCONV_ONLY_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set(['blame', 'annotate'])

const MAX_CONFIG_FILES = 64
const MAX_INCLUDE_DEPTH = 10
const MAX_CONFIG_BYTES = 1024 * 1024
const MAX_INDEX_BYTES = 16 * 1024 * 1024
const MAX_INDEX_ENTRIES = 500_000
const MAX_INDEX_PATH_BYTES = 4096
const MAX_MODULE_WALK_DEPTH = 6
const MAX_TOP_LEVEL_SUBMODULE_DIRS = 128
const MAX_CACHE_ENTRIES = 128
const S_IFMT = 0o170000
const S_IFGITLINK = 0o160000

export interface ParsedGitInvocation {
  subcommand: string | null
  subcommandIndex: number
  /** First non-option token after `subcommand` (before `--`), e.g. `list` in `stash list`. */
  nextArg: string | null
  nextArgIndex: number
  /** Working directory after applying any `-C <dir>` global flags. */
  effectiveCwd: string | undefined
  /** Explicit `--git-dir` flag or `GIT_DIR` env var, if set. */
  explicitGitDir: string | undefined
  /** Explicit `GIT_INDEX_FILE` env var, if set. */
  explicitIndexFile: string | undefined
}

export function isGitExecutable(file: string): boolean {
  const base = file.replace(/^.*[\\/]/, '').toLowerCase()
  return base === 'git' || base === 'git.exe'
}

export function parseGitInvocation(
  args: readonly string[],
  cwd: string | undefined,
  env?: NodeJS.ProcessEnv,
): ParsedGitInvocation {
  let effectiveCwd = cwd
  let explicitGitDir: string | undefined
  let subcommand: string | null = null
  let subcommandIndex = -1

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') break
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
      const value = args[i + 1]
      if (value !== undefined) {
        if (arg === '-C') {
          effectiveCwd = effectiveCwd ? path.resolve(effectiveCwd, value) : path.resolve(value)
        } else if (arg === '--git-dir') {
          explicitGitDir = effectiveCwd ? path.resolve(effectiveCwd, value) : path.resolve(value)
        }
      }
      i++
      continue
    }
    if (arg.startsWith('--git-dir=')) {
      const value = arg.slice('--git-dir='.length)
      if (value !== '') {
        explicitGitDir = effectiveCwd ? path.resolve(effectiveCwd, value) : path.resolve(value)
      }
      continue
    }
    if (arg.startsWith('-C') && arg.length > 2) {
      const value = arg.slice(2)
      effectiveCwd = effectiveCwd ? path.resolve(effectiveCwd, value) : path.resolve(value)
      continue
    }
    if (arg.startsWith('-')) continue
    subcommand = arg
    subcommandIndex = i
    break
  }

  if (explicitGitDir === undefined && env?.GIT_DIR) {
    explicitGitDir = effectiveCwd
      ? path.resolve(effectiveCwd, env.GIT_DIR)
      : path.resolve(env.GIT_DIR)
  }

  const explicitIndexFile = env?.GIT_INDEX_FILE
    ? effectiveCwd
      ? path.resolve(effectiveCwd, env.GIT_INDEX_FILE)
      : path.resolve(env.GIT_INDEX_FILE)
    : undefined

  let nextArg: string | null = null
  let nextArgIndex = -1
  if (subcommandIndex >= 0) {
    for (let i = subcommandIndex + 1; i < args.length; i++) {
      const arg = args[i]!
      if (arg === '--') break
      if (arg.startsWith('-')) continue
      nextArg = arg
      nextArgIndex = i
      break
    }
  }

  return {
    subcommand,
    subcommandIndex,
    nextArg,
    nextArgIndex,
    effectiveCwd,
    explicitGitDir,
    explicitIndexFile,
  }
}

/** Whether repository hooks should remain enabled for this explicit user write/network command. */
export function allowsRepoHooks(subcommand: string | null, nextArg: string | null): boolean {
  if (subcommand === null) return false
  if (HOOK_BEARING_GIT_SUBCOMMANDS.has(subcommand)) return true
  if (subcommand === 'worktree') return nextArg !== null && nextArg !== 'list'
  if (subcommand === 'stash') return nextArg !== 'list' && nextArg !== 'show'
  return false
}

function hasHashObjectWriteFlag(args: readonly string[], subcommandIndex: number): boolean {
  if (subcommandIndex < 0) return false
  for (let i = subcommandIndex + 1; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') break
    if (arg === '-w' || (/^-[A-Za-z]+$/.test(arg) && arg.includes('w'))) return true
  }
  return false
}

/**
 * Whether repository clean/smudge/process filters should remain enabled for this command.
 * Background inspection commands (`status`, `diff`, `show`, `log`, `blame`, `cat-file`,
 * `worktree list`, `stash list`/`show`, `fetch`, etc.) always neutralize repo-local filters so
 * opening an untrusted repository never executes arbitrary commands; explicit write, staging,
 * checkout, worktree-creation, and stash-mutation commands preserve repo-local filters (and
 * `required = true`) so encryption/LFS drivers such as `git-crypt` and local `git-lfs` run or
 * fail safely instead of silently committing plaintext.
 */
export function allowsRepoFilters(
  subcommand: string | null,
  nextArg: string | null,
  args: readonly string[] = [],
  subcommandIndex = -1,
): boolean {
  if (subcommand === null) return false
  if (FILTER_BEARING_GIT_SUBCOMMANDS.has(subcommand)) return true
  if (subcommand === 'worktree') return nextArg === 'add'
  if (subcommand === 'stash') return nextArg !== 'list' && nextArg !== 'show'
  if (subcommand === 'hash-object') return hasHashObjectWriteFlag(args, subcommandIndex)
  return false
}

/**
 * Ensures diff- and blame-capable subcommands never invoke repo-configured `diff.external`,
 * `diff.<name>.command`, or `diff.<name>.textconv` drivers.
 */
export function withSafeDiffArgs(
  args: readonly string[],
  parsed: Pick<ParsedGitInvocation, 'subcommand' | 'subcommandIndex' | 'nextArg' | 'nextArgIndex'>,
): readonly string[] {
  const { subcommand, subcommandIndex, nextArg, nextArgIndex } = parsed
  if (subcommand === null || subcommandIndex < 0) return args

  const isStashShow = subcommand === 'stash' && nextArg === 'show' && nextArgIndex >= 0
  const isDiff = DIFF_CAPABLE_GIT_SUBCOMMANDS.has(subcommand) || isStashShow
  const isTextconvOnly = !isDiff && TEXTCONV_ONLY_GIT_SUBCOMMANDS.has(subcommand)
  if (!isDiff && !isTextconvOnly) return args

  let insertAt = isStashShow ? nextArgIndex + 1 : subcommandIndex + 1
  if (subcommand === 'diff' && args[insertAt] === '--no-index') {
    insertAt += 1
  }

  let hasNoExtDiff = !isDiff
  let hasNoTextconv = false
  for (let i = insertAt; i < args.length; i++) {
    const token = args[i]!
    if (token === '--') break
    if (token === '--no-ext-diff') hasNoExtDiff = true
    if (token === '--no-textconv') hasNoTextconv = true
  }

  const additions: string[] = []
  if (!hasNoExtDiff) additions.push('--no-ext-diff')
  if (!hasNoTextconv) additions.push('--no-textconv')
  if (additions.length === 0) return args

  return [...args.slice(0, insertAt), ...additions, ...args.slice(insertAt)]
}

/** Appends git `-c` key/value pairs through `GIT_CONFIG_COUNT` without clobbering prior entries. */
export function appendGitConfig(
  env: NodeJS.ProcessEnv,
  entries: readonly (readonly [string, string])[],
): NodeJS.ProcessEnv {
  if (entries.length === 0) return env
  const existing = Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10)
  let index = Number.isInteger(existing) && existing >= 0 ? existing : 0
  const next: NodeJS.ProcessEnv = { ...env }
  for (const [key, value] of entries) {
    next[`GIT_CONFIG_KEY_${index}`] = key
    next[`GIT_CONFIG_VALUE_${index}`] = value
    index += 1
  }
  next.GIT_CONFIG_COUNT = String(index)
  return next
}

export interface ParsedGitConfig {
  filterNames: Set<string>
  includePaths: string[]
  submodulePaths: string[]
  objectFormatSha256: boolean
}

/**
 * Parses a Git config file's section headers and include paths according to `git-config(1)`:
 * - Collects every `[filter "<name>"]` / `[filter.<name>]` subsection (preserving case in quotes).
 * - Collects every `path = ...` under `[include]` / `[includeIf "..."]` unconditionally so
 *   conditional includes cannot hide filter definitions behind a matching condition.
 * - Detects `extensions.objectFormat = sha256` for binary index parsing.
 * - Optionally collects `path = ...` under `[submodule "..."]` when reading `.gitmodules`.
 */
export function parseGitConfigText(
  content: string,
  options?: { collectSubmodulePaths?: boolean },
): ParsedGitConfig {
  const filterNames = new Set<string>()
  const includePaths: string[] = []
  const submodulePaths: string[] = []
  const collectSubmodules = options?.collectSubmodulePaths === true
  let objectFormatSha256 = false

  let section = ''
  let i = 0
  const len = content.length

  const skipHorizontalWhitespace = (): void => {
    while (i < len && (content[i] === ' ' || content[i] === '\t')) i++
  }

  const skipToLineEnd = (): void => {
    while (i < len && content[i] !== '\n') i++
  }

  const readValue = (): string => {
    skipHorizontalWhitespace()
    let raw = ''
    let inQuotes = false
    while (i < len) {
      const ch = content[i]!
      if (ch === '\n') break
      if (ch === '\r') {
        i++
        continue
      }
      if (!inQuotes && (ch === '#' || ch === ';')) {
        skipToLineEnd()
        break
      }
      if (ch === '"') {
        inQuotes = !inQuotes
        i++
        continue
      }
      if (ch === '\\') {
        const next = content[i + 1]
        if (next === '\n') {
          i += 2
          continue
        }
        if (next === '\r' && content[i + 2] === '\n') {
          i += 3
          continue
        }
        if (next !== undefined) {
          if (next === 'n') raw += '\n'
          else if (next === 't') raw += '\t'
          else if (next === 'b') raw += '\b'
          else raw += next
          i += 2
          continue
        }
      }
      raw += ch
      i++
    }
    return inQuotes ? raw : raw.trimEnd()
  }

  const parseSectionHeader = (): void => {
    // `content[i]` is '['
    i++
    skipHorizontalWhitespace()
    const nameStart = i
    while (i < len && /[A-Za-z0-9-]/.test(content[i]!)) i++
    const sec = content.slice(nameStart, i).toLowerCase()
    let subsection: string | null = null

    if (i < len && content[i] === '.') {
      // Deprecated `[section.subsection]` syntax: subsection is lowercased by git.
      i++
      const subStart = i
      while (i < len && content[i] !== ']' && content[i] !== '\n') i++
      subsection = content.slice(subStart, i).trim().toLowerCase()
    } else {
      skipHorizontalWhitespace()
      if (i < len && content[i] === '"') {
        i++
        let sub = ''
        while (i < len && content[i] !== '"' && content[i] !== '\n') {
          const ch = content[i]!
          if (ch === '\\' && i + 1 < len && content[i + 1] !== '\n') {
            sub += content[i + 1]!
            i += 2
            continue
          }
          sub += ch
          i++
        }
        if (i < len && content[i] === '"') i++
        subsection = sub
      }
      while (i < len && content[i] !== ']' && content[i] !== '\n') i++
    }

    if (i < len && content[i] === ']') i++
    section = sec
    if (
      section === 'filter' &&
      subsection !== null &&
      subsection.length > 0 &&
      !subsection.includes('\n') &&
      !subsection.includes('\0')
    ) {
      filterNames.add(subsection)
    }
  }

  while (i < len) {
    skipHorizontalWhitespace()
    if (i >= len) break
    const ch = content[i]!
    if (ch === '\n' || ch === '\r') {
      i++
      continue
    }
    if (ch === '#' || ch === ';') {
      skipToLineEnd()
      continue
    }
    if (ch === '[') {
      parseSectionHeader()
      continue
    }
    const keyStart = i
    while (
      i < len &&
      content[i] !== '=' &&
      content[i] !== '\n' &&
      content[i] !== '\r' &&
      content[i] !== '#' &&
      content[i] !== ';' &&
      content[i] !== ' ' &&
      content[i] !== '\t'
    ) {
      i++
    }
    const key = content.slice(keyStart, i).toLowerCase()
    skipHorizontalWhitespace()
    if (i < len && content[i] === '=') {
      i++
      const value = readValue()
      if (key === 'path' && value !== '') {
        if (section === 'include' || section === 'includeif') {
          includePaths.push(value)
        } else if (collectSubmodules && section === 'submodule') {
          submodulePaths.push(value)
        }
      } else if (
        section === 'extensions' &&
        key === 'objectformat' &&
        value.toLowerCase() === 'sha256'
      ) {
        objectFormatSha256 = true
      }
    } else {
      skipToLineEnd()
    }
  }

  return { filterNames, includePaths, submodulePaths, objectFormatSha256 }
}

/**
 * Extracts tracked gitlink (`mode 0160000`) repository paths from a binary Git index (`DIRC`
 * v2/v3/v4, SHA-1 or SHA-256). Pure buffer scan with no extra string allocations on normal files.
 */
export function parseGitIndexGitlinks(buf: Buffer, hashSize: 20 | 32 = 20): string[] {
  if (buf.length < 12) return []
  if (buf[0] !== 0x44 || buf[1] !== 0x49 || buf[2] !== 0x52 || buf[3] !== 0x43) return []
  const version = buf.readUInt32BE(4)
  if (version < 2 || version > 4) return []
  const count = Math.min(buf.readUInt32BE(8), MAX_INDEX_ENTRIES)

  const gitlinks: string[] = []
  let offset = 12
  let prevPath: Buffer = Buffer.alloc(0)
  const fixedSize = 42 + hashSize

  for (let n = 0; n < count && gitlinks.length < MAX_CONFIG_FILES; n++) {
    const entryStart = offset
    if (entryStart + fixedSize > buf.length) break
    const mode = buf.readUInt32BE(entryStart + 24)
    const flags = buf.readUInt16BE(entryStart + 40 + hashSize)
    offset = entryStart + fixedSize
    if (version >= 3 && (flags & 0x4000) !== 0) {
      offset += 2
      if (offset > buf.length) break
    }
    if (version < 4) {
      const nul = buf.indexOf(0, offset)
      if (nul < 0) break
      if ((mode & S_IFMT) === S_IFGITLINK) {
        gitlinks.push(buf.toString('utf8', offset, nul))
      }
      const rawLen = nul - entryStart + 1
      offset = entryStart + ((rawLen + 7) & ~7)
    } else {
      if (offset >= buf.length) break
      let byte = buf[offset++]!
      let strip = byte & 0x7f
      let shiftRounds = 0
      while ((byte & 0x80) !== 0) {
        if (offset >= buf.length || shiftRounds >= 4) return gitlinks
        byte = buf[offset++]!
        strip = ((strip + 1) << 7) | (byte & 0x7f)
        shiftRounds += 1
      }
      const nul = buf.indexOf(0, offset)
      if (nul < 0) break
      const suffix = buf.subarray(offset, nul)
      const keep = Math.max(0, prevPath.length - strip)
      if (keep + suffix.length > MAX_INDEX_PATH_BYTES) break
      prevPath = Buffer.concat([prevPath.subarray(0, keep), suffix])
      if ((mode & S_IFMT) === S_IFGITLINK) {
        gitlinks.push(prevPath.toString('utf8'))
      }
      offset = nul + 1
    }
  }
  return gitlinks
}

interface ResolvedGitDirs {
  repoRoot: string | null
  gitDir: string
  commonDir: string
}

function readUtf8BoundedSync(filePath: string, maxBytes: number): string | null {
  try {
    const info = statSync(filePath)
    if (!info.isFile() || info.size > maxBytes) return null
    return readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

function resolveGitDirsFromPointerSync(
  gitMarkerPath: string,
): { gitDir: string; commonDir: string } | null {
  let info
  try {
    info = lstatSync(gitMarkerPath)
  } catch {
    return null
  }
  let gitDir: string
  if (info.isDirectory()) {
    gitDir = gitMarkerPath
  } else if (info.isFile()) {
    const raw = readUtf8BoundedSync(gitMarkerPath, 4096) ?? ''
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(raw)
    if (!match?.[1]) return null
    gitDir = path.resolve(path.dirname(gitMarkerPath), match[1])
  } else {
    return null
  }

  let commonDir = gitDir
  const commonRaw = readUtf8BoundedSync(path.join(gitDir, 'commondir'), 4096)
  if (commonRaw && commonRaw.trim() !== '') {
    commonDir = path.resolve(gitDir, commonRaw.trim())
  }
  return { gitDir, commonDir }
}

function resolveGitDirsSync(
  cwd: string | undefined,
  explicitGitDir: string | undefined,
): ResolvedGitDirs | null {
  if (explicitGitDir) {
    let commonDir = explicitGitDir
    const commonRaw = readUtf8BoundedSync(path.join(explicitGitDir, 'commondir'), 4096)
    if (commonRaw && commonRaw.trim() !== '') {
      commonDir = path.resolve(explicitGitDir, commonRaw.trim())
    }
    return { repoRoot: cwd ?? null, gitDir: explicitGitDir, commonDir }
  }
  if (!cwd) return null

  let current = path.resolve(cwd)
  while (true) {
    const resolved = resolveGitDirsFromPointerSync(path.join(current, '.git'))
    if (resolved) {
      return { repoRoot: current, gitDir: resolved.gitDir, commonDir: resolved.commonDir }
    }
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

function fileSigSync(filePath: string): string {
  try {
    const info = statSync(filePath)
    return `${info.mtimeMs}:${info.size}`
  } catch {
    return 'missing'
  }
}

function canonicalSync(filePath: string): string {
  try {
    return realpathSync(filePath)
  } catch {
    return path.resolve(filePath)
  }
}

function collectModuleConfigsSync(modulesDir: string): string[] {
  const found: string[] = []
  const queue: Array<{ dir: string; depth: number }> = [{ dir: modulesDir, depth: 0 }]

  while (queue.length > 0 && found.length < MAX_CONFIG_FILES) {
    const { dir, depth } = queue.shift()!
    if (depth > MAX_MODULE_WALK_DEPTH) continue
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(dir, entry.name)
      if (entry.isFile() && (entry.name === 'config' || entry.name === 'config.worktree')) {
        found.push(full)
        if (found.length >= MAX_CONFIG_FILES) break
      } else if (entry.isDirectory()) {
        if (
          entry.name === 'objects' ||
          entry.name === 'refs' ||
          entry.name === 'logs' ||
          entry.name === 'hooks' ||
          entry.name === 'info'
        ) {
          continue
        }
        queue.push({ dir: full, depth: depth + 1 })
      }
    }
  }
  return found
}

function readIndexGitlinksSync(indexPath: string, sha256: boolean): string[] {
  try {
    const info = statSync(indexPath)
    if (!info.isFile() || info.size < 12 || info.size > MAX_INDEX_BYTES) return []
    const buf = readFileSync(indexPath)
    return parseGitIndexGitlinks(buf, sha256 ? 32 : 20)
  } catch {
    return []
  }
}

function scanTopLevelGitDirsSync(repoRoot: string): string[] {
  const found: string[] = []
  let dir
  try {
    dir = opendirSync(repoRoot)
  } catch {
    return found
  }
  try {
    let checked = 0
    let entry: Dirent | null
    while (checked < MAX_TOP_LEVEL_SUBMODULE_DIRS && (entry = dir.readSync()) !== null) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      checked += 1
      found.push(path.join(repoRoot, entry.name))
    }
  } finally {
    dir.closeSync()
  }
  return found
}

interface FilterCacheEntry {
  watchPaths: string[]
  signature: string
  filterNames: string[]
}

const repoFilterCache = new Map<string, FilterCacheEntry>()

function setCacheEntry(key: string, entry: FilterCacheEntry): void {
  if (repoFilterCache.has(key)) repoFilterCache.delete(key)
  else if (repoFilterCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = repoFilterCache.keys().next().value
    if (oldest !== undefined) repoFilterCache.delete(oldest)
  }
  repoFilterCache.set(key, entry)
}

function computeSignatureSync(paths: readonly string[]): string {
  return paths.map(fileSigSync).join('|')
}

function resolveIncludeTarget(includePath: string, fromConfigFile: string): string {
  if (includePath.startsWith('~/')) {
    return path.join(homedir(), includePath.slice(2))
  }
  return path.resolve(path.dirname(fromConfigFile), includePath)
}

/**
 * Discovers every `[filter "<name>"]` subsection defined by a repository's local config,
 * worktree config, included files, submodules, or embedded gitlink repositories (at any depth
 * via `.git/index`). Purely reads files on disk (never spawns `git`), runs synchronously to
 * preserve `createExec` slot-ordering semantics, and caches by watched file signatures.
 */
export function discoverRepoLocalFilterNames(
  cwd: string | undefined,
  explicitGitDir: string | undefined,
  explicitIndexFile?: string,
): string[] {
  const dirs = resolveGitDirsSync(cwd, explicitGitDir)
  if (!dirs) return []

  const cacheKey = `${dirs.repoRoot ?? ''}\0${dirs.gitDir}\0${dirs.commonDir}\0${explicitIndexFile ?? ''}`
  const cached = repoFilterCache.get(cacheKey)
  if (cached && computeSignatureSync(cached.watchPaths) === cached.signature) {
    return cached.filterNames
  }

  const filterNames = new Set<string>()
  const visitedConfigs = new Set<string>()
  const visitedRepos = new Set<string>()
  const watchSet = new Set<string>()
  const configQueue: Array<{ file: string; depth: number }> = []
  let filesRead = 0

  const enqueueConfig = (file: string, depth: number): void => {
    watchSet.add(file)
    configQueue.push({ file, depth })
  }

  const drainConfigQueue = (): boolean => {
    let sawSha256 = false
    while (configQueue.length > 0 && filesRead < MAX_CONFIG_FILES) {
      const { file, depth } = configQueue.shift()!
      if (depth > MAX_INCLUDE_DEPTH) continue

      const canonical = canonicalSync(file)
      if (visitedConfigs.has(canonical)) continue
      visitedConfigs.add(canonical)
      watchSet.add(file)

      const text = readUtf8BoundedSync(file, MAX_CONFIG_BYTES)
      if (text === null) continue
      filesRead += 1

      const parsed = parseGitConfigText(text)
      if (parsed.objectFormatSha256) sawSha256 = true
      for (const name of parsed.filterNames) filterNames.add(name)
      for (const inc of parsed.includePaths) {
        enqueueConfig(resolveIncludeTarget(inc, file), depth + 1)
      }
    }
    return sawSha256
  }

  const repoQueue: Array<{ dirs: ResolvedGitDirs; indexFile: string }> = [
    { dirs, indexFile: explicitIndexFile ?? path.join(dirs.gitDir, 'index') },
  ]

  while (
    repoQueue.length > 0 &&
    filesRead < MAX_CONFIG_FILES &&
    visitedRepos.size < MAX_CONFIG_FILES
  ) {
    const current = repoQueue.shift()!
    const repoKey = canonicalSync(current.dirs.gitDir)
    if (visitedRepos.has(repoKey)) continue
    visitedRepos.add(repoKey)

    enqueueConfig(path.join(current.dirs.commonDir, 'config'), 0)
    enqueueConfig(path.join(current.dirs.gitDir, 'config.worktree'), 0)
    const isSha256 = drainConfigQueue()

    // 1. Standard submodules stored under `<commonDir>/modules/**/config`.
    const modulesDir = path.join(current.dirs.commonDir, 'modules')
    watchSet.add(modulesDir)
    for (const cfg of collectModuleConfigsSync(modulesDir)) {
      enqueueConfig(cfg, 0)
    }
    drainConfigQueue()

    if (!current.dirs.repoRoot) continue

    const subCandidates = new Set<string>()

    // 2. Tracked gitlinks at any nesting depth directly from `<gitDir>/index`.
    watchSet.add(current.indexFile)
    for (const rel of readIndexGitlinksSync(current.indexFile, isSha256)) {
      subCandidates.add(path.resolve(current.dirs.repoRoot, rel))
    }

    // 3. Submodules declared in `.gitmodules`.
    const gitmodulesPath = path.join(current.dirs.repoRoot, '.gitmodules')
    watchSet.add(gitmodulesPath)
    const gitmodulesText = readUtf8BoundedSync(gitmodulesPath, MAX_CONFIG_BYTES)
    if (gitmodulesText !== null) {
      const { submodulePaths } = parseGitConfigText(gitmodulesText, { collectSubmodulePaths: true })
      for (const rel of submodulePaths) {
        subCandidates.add(path.resolve(current.dirs.repoRoot, rel))
      }
    }

    // 4. Top-level embedded gitlink directories (fallback for split/oversized indexes).
    if (visitedRepos.size === 1) {
      watchSet.add(current.dirs.repoRoot)
      for (const candidate of scanTopLevelGitDirsSync(current.dirs.repoRoot)) {
        subCandidates.add(candidate)
      }
    }

    for (const subRoot of subCandidates) {
      if (repoQueue.length + visitedRepos.size >= MAX_CONFIG_FILES) break
      const subDirs = resolveGitDirsFromPointerSync(path.join(subRoot, '.git'))
      if (!subDirs) continue
      repoQueue.push({
        dirs: { repoRoot: subRoot, gitDir: subDirs.gitDir, commonDir: subDirs.commonDir },
        indexFile: path.join(subDirs.gitDir, 'index'),
      })
    }
  }

  const watchPaths = [...watchSet]
  const result = [...filterNames]
  const signature = computeSignatureSync(watchPaths)
  setCacheEntry(cacheKey, { watchPaths, signature, filterNames: result })
  return result
}

/** Clears the in-memory repo config cache (used by tests). */
export function clearSafeGitConfigCache(): void {
  repoFilterCache.clear()
}

export interface HardenedGitExec {
  args: readonly string[]
  env: NodeJS.ProcessEnv
}

/**
 * Hardens a `git` invocation against repository-local config code execution:
 * - Always disables `core.fsmonitor`, `core.pager`, `core.alternateRefsCommand`,
 *   `log.showSignature`, and `protocol.ext.allow`.
 * - Neutralizes repo-local/worktree/included/submodule `filter.<name>.{clean,smudge,process,required}`
 *   on inspection/read commands, while preserving them on explicit write/checkout/worktree/stash
 *   commands so required filters (e.g. `git-crypt`, local `git-lfs`) never silently commit
 *   plaintext or check out unsmudged blobs.
 * - Injects `--no-ext-diff` and `--no-textconv` on diff-capable subcommands (`--no-textconv` on
 *   `blame`/`annotate`).
 * - Disables `core.hooksPath`, `gc.auto`, and `maintenance.auto` on non-hook-bearing commands, and
 *   disables lazy fetch / protocols / `core.sshCommand` / `core.askPass` on non-network commands.
 * - Skips `GIT_CONFIG_COUNT` injection for `git config` itself so callers inspecting config lists
 *   see clean repository settings.
 */
export function hardenGitExec(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
  callerEnv?: NodeJS.ProcessEnv,
): HardenedGitExec {
  const parsed = parseGitInvocation(args, cwd, env)
  if (parsed.subcommand === null || parsed.subcommand === 'config') {
    return { args, env }
  }

  const hardenedArgs = withSafeDiffArgs(args, parsed)
  const isNetwork = NETWORK_GIT_SUBCOMMANDS.has(parsed.subcommand)
  const keepHooks = allowsRepoHooks(parsed.subcommand, parsed.nextArg)
  const keepFilters = allowsRepoFilters(
    parsed.subcommand,
    parsed.nextArg,
    args,
    parsed.subcommandIndex,
  )

  const configOverrides: Array<[string, string]> = [
    ['core.fsmonitor', 'false'],
    ['core.pager', 'cat'],
    ['core.alternateRefsCommand', ''],
    ['log.showSignature', 'false'],
    ['protocol.ext.allow', 'never'],
  ]
  if (!keepHooks) {
    configOverrides.push(
      ['core.hooksPath', '/dev/null'],
      ['gc.auto', '0'],
      ['maintenance.auto', 'false'],
    )
  }
  if (!isNetwork) {
    configOverrides.push(['core.sshCommand', ''], ['core.askPass', ''])
  }

  if (!keepFilters) {
    const filterNames = discoverRepoLocalFilterNames(
      parsed.effectiveCwd,
      parsed.explicitGitDir,
      parsed.explicitIndexFile,
    )
    for (const name of filterNames) {
      configOverrides.push(
        [`filter.${name}.clean`, ''],
        [`filter.${name}.smudge`, ''],
        [`filter.${name}.process`, ''],
        [`filter.${name}.required`, 'false'],
      )
    }
  }

  let hardenedEnv = appendGitConfig(env, configOverrides)
  if (!isNetwork) {
    if (callerEnv?.GIT_NO_LAZY_FETCH === undefined) {
      hardenedEnv = { ...hardenedEnv, GIT_NO_LAZY_FETCH: '1' }
    }
    if (callerEnv?.GIT_ALLOW_PROTOCOL === undefined) {
      hardenedEnv = { ...hardenedEnv, GIT_ALLOW_PROTOCOL: 'none' }
    }
  }

  return { args: hardenedArgs, env: hardenedEnv }
}
