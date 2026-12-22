// What a folder on this computer holds that is no part of a skill or plugin in it: dependencies,
// version control, caches and the files an operating system leaves. Never copied nor uploaded.

/** Reinstallable dependency, VCS, and cache directories skipped when scanning or copying. */
export const SKILL_IGNORED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '__pycache__',
  '.venv',
  'venv',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
])
/** OS metadata files skipped when scanning or copying. */
export const SKILL_IGNORED_FILES: ReadonlySet<string> = new Set([
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
])

export function isIgnoredSkillEntry(entry: {
  name: string
  isDirectory(): boolean
  isFile(): boolean
  isSymbolicLink(): boolean
}): boolean {
  const lower = entry.name.toLowerCase()
  // Skip ignored directories even when symlinked/junctioned (e.g. pnpm/workspace node_modules)
  // without following or reading them.
  if (SKILL_IGNORED_DIRS.has(lower) && (entry.isDirectory() || entry.isSymbolicLink())) {
    return true
  }
  // Only skip ignored OS metadata entries when they are regular files so symlinks stay rejected.
  if (SKILL_IGNORED_FILES.has(lower) && entry.isFile()) {
    return true
  }
  return false
}
