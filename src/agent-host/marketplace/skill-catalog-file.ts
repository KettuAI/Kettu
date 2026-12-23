// The file that keeps the skills catalog between starts: each repository's copy as it was last read,
// with the skills in it.

import path from 'node:path'
import { SKILL_NAME, skillRepositoryId, type SkillSize } from '@shared/marketplace'
import { JsonFile, type LogFn } from '../storage'
import type { CatalogEntry, SkillRepositorySpec } from './skill-catalog'

const MAX_PATH = 512
const MAX_LICENSE = 512
const MAX_TOOLS = 64
const MAX_TOOL = 200
const NAMING = 3
/** That of a repository read by folder, whose skills have come with their size since. */
const TREE_NAMING = 4
export const namingOf = (spec: SkillRepositorySpec) => (spec.byFolder ? TREE_NAMING : NAMING)

/** A repository's copy as last unpacked: its skills at one commit. */
export interface RepositoryCopy {
  /** When the copy was last known to be its branch's: read, or the branch found where it was. */
  fetchedAt: number | null
  commit: string | null
  /**
   * The ETag the copy's tarball came with, sent back with the next check. What a version of Kettu
   * before kept here is the API's for the commit: it matches no tarball, so the first check reads
   * the repository once more, over the copy that stays listed meanwhile.
   */
  etag: string | null
  /** The folder under the repository's catalog folder that holds the copy. */
  dir: string | null
  skills: CatalogEntry[]
  /**
   * How its skills were read. A copy without this one left out skills over the limits, or whose
   * names are not valid as they stand, so the next check reads the repository whole though nothing
   * in it changed.
   */
  naming?: typeof NAMING | typeof TREE_NAMING
}

/** The catalog as last read: each repository's copy, by `<owner>/<repo>`. */
export interface SkillsCatalogFile {
  version: 2
  repositories: Record<string, RepositoryCopy>
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && !/\p{Cc}/u.test(value)

export const SKILLS_CATALOG_MIGRATIONS = {
  // Version 1 kept Anthropic's repository alone, without licenses or tools: its copy stays listed,
  // and with no commit the next read downloads it again.
  1: (data: Record<string, unknown>): Record<string, unknown> => ({
    repositories: {
      'anthropics/skills': {
        fetchedAt: null,
        commit: null,
        etag: null,
        dir: data.dir ?? null,
        skills: Array.isArray(data.skills)
          ? data.skills.map((item: unknown) =>
              isRecord(item)
                ? { ...item, path: `skills/${String(item.name)}`, license: null, allowedTools: [] }
                : item,
            )
          : data.skills,
      },
    },
  }),
}

const isSkillSize = (value: unknown): value is SkillSize =>
  isRecord(value) && Number.isSafeInteger(value.files) && Number.isSafeInteger(value.bytes)

function parseCopy(raw: unknown): RepositoryCopy | string {
  if (!isRecord(raw)) return 'is not an object'
  const { fetchedAt, commit, etag, dir, skills, naming } = raw
  if (fetchedAt !== null && typeof fetchedAt !== 'number') return 'fetchedAt is not a time'
  if (commit !== null && typeof commit !== 'string') return 'commit is not a string'
  if (etag !== null && !isText(etag, MAX_PATH)) return 'etag is not a string'
  if (dir !== null && (typeof dir !== 'string' || !/^[A-Za-z0-9-]+$/.test(dir))) {
    return 'dir is not a folder name'
  }
  if (!Array.isArray(skills)) return 'skills is not a list'
  const kept = skills.flatMap((item: unknown): CatalogEntry[] => {
    if (!isRecord(item)) return []
    const { name, description, path: folder, license, allowedTools, over, size } = item
    if (typeof name !== 'string' || !SKILL_NAME.test(name) || typeof description !== 'string') {
      return []
    }
    if (!isText(folder, MAX_PATH) || (license !== null && !isText(license, MAX_LICENSE))) return []
    if (!Array.isArray(allowedTools) || allowedTools.length > MAX_TOOLS) return []
    if (!allowedTools.every((tool) => isText(tool, MAX_TOOL))) return []
    return [
      {
        name,
        description,
        path: folder,
        license,
        allowedTools: allowedTools as string[],
        ...((over === 'files' || over === 'bytes') && { over }),
        ...(isSkillSize(size) && { size: { files: size.files, bytes: size.bytes } }),
      },
    ]
  })
  return {
    fetchedAt,
    commit,
    etag,
    dir,
    skills: kept,
    ...((naming === NAMING || naming === TREE_NAMING) && { naming }),
  }
}

export function parseSkillsCatalogFile(data: Record<string, unknown>): SkillsCatalogFile | string {
  if (!isRecord(data.repositories)) return 'repositories is not an object'
  const repositories: Record<string, RepositoryCopy> = {}
  for (const [id, raw] of Object.entries(data.repositories)) {
    if (!skillRepositoryId(id)) return `${id} is not a repository`
    const copy = parseCopy(raw)
    if (typeof copy === 'string') return `${id} ${copy}`
    repositories[id] = copy
  }
  return { version: 2, repositories }
}

export function skillsCatalogFile(userDataPath: string, log: LogFn): JsonFile<SkillsCatalogFile> {
  return new JsonFile<SkillsCatalogFile>({
    file: path.join(userDataPath, 'state', 'market-skills.json'),
    version: 2,
    migrations: SKILLS_CATALOG_MIGRATIONS,
    parse: parseSkillsCatalogFile,
    empty: () => ({ version: 2, repositories: {} }),
    log,
  })
}
