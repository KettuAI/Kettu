// Deterministic cross-machine portable project identity & key derivation shared between
// E2EE sync (`sync-bridge.ts`) and pluggable memory backends (`memory/service.ts`).
// Never exposes raw local filesystem paths in `activeKey`.

import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  disambiguatedPortableProjectKey,
  normalizePortableProjectLabel,
  normalizePortableRepoId,
  portableProjectKeyForLabel,
} from '@shared/config-sync-bridge'
import type { Platform } from '@shared/platform'
import { folderName, pathKey } from './paths'

const WINDOWS_PATH_RE = /^[A-Za-z]:[\\/]|^\\\\/
const MAX_CANDIDATE_PARENT_DEPTH = 4

export interface PortableProjectInput {
  path: string
  name: string
}

export interface PortableProjectIdentity<T extends PortableProjectInput = PortableProjectInput> {
  project: T
  rawFolder: string
  rawName: string
  normalizedFolder: string
  normalizedName: string
  baseLabel: string
  baseKey: string
  repoId: string | null
  parentSuffixes: string[]
  activeKey: string
  disambiguatedKeys: Set<string>
}

/** What finds the project another computer means; `project.path` is what a match returns. */
export type MatchableProject = Pick<
  PortableProjectIdentity,
  'rawName' | 'normalizedFolder' | 'normalizedName' | 'baseKey' | 'repoId' | 'activeKey'
> & { project: { path: string }; disambiguatedKeys: ReadonlySet<string> }

export function parseOriginUrlFromGitConfig(text: string): string | null {
  let inOrigin = false
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[')) {
      inOrigin = /^\[\s*remote\s+"origin"\s*\](?:\s*[#;].*)?$/i.test(line)
      continue
    }
    if (!inOrigin) continue
    const match = /^url\s*=\s*(.+)$/i.exec(line)
    if (!match) continue
    let value = match[1]!.trim()
    if (value.startsWith('"')) {
      const closing = value.indexOf('"', 1)
      if (closing > 1) value = value.slice(1, closing).trim()
    } else {
      value = value.replace(/\s+[#;].*$/, '').trim()
    }
    if (value) return value
  }
  return null
}

/** Reads the credential-free portable Git origin identity (`host/owner/repo`) for a project folder. */
export async function readGitOriginRepoId(projectPath: string): Promise<string | null> {
  const gitPath = path.join(projectPath, '.git')
  try {
    const info = await stat(gitPath)
    let gitDir = gitPath
    if (info.isFile()) {
      const pointer = await readFile(gitPath, 'utf8')
      const match = /^gitdir:\s*(.+)$/im.exec(pointer)
      if (!match) return null
      gitDir = path.resolve(projectPath, match[1]!.trim())
    } else if (!info.isDirectory()) {
      return null
    }

    const directConfig = await readFile(path.join(gitDir, 'config'), 'utf8').catch(() => null)
    const directUrl = directConfig ? parseOriginUrlFromGitConfig(directConfig) : null
    if (directUrl) {
      return normalizePortableRepoId(directUrl, { allowNormalized: false })
    }

    const commonDirRaw = await readFile(path.join(gitDir, 'commondir'), 'utf8').catch(() => null)
    if (!commonDirRaw) return null
    const commonDir = path.resolve(gitDir, commonDirRaw.trim())
    const commonConfig = await readFile(path.join(commonDir, 'config'), 'utf8').catch(() => null)
    const commonUrl = commonConfig ? parseOriginUrlFromGitConfig(commonConfig) : null
    return commonUrl ? normalizePortableRepoId(commonUrl, { allowNormalized: false }) : null
  } catch {
    return null
  }
}

export function extractParentSuffixes(projectPath: string): string[] {
  const useWin = process.platform === 'win32' || WINDOWS_PATH_RE.test(projectPath)
  const api = useWin ? path.win32 : path.posix
  const normalized = api.normalize(projectPath)
  const parsed = api.parse(normalized)
  const parentDir = parsed.dir
  if (!parentDir || parentDir === parsed.root) return []
  const relativeParents = parentDir.slice(parsed.root.length)
  const parts = relativeParents
    .split(/[\\/]+/)
    .map((seg) => normalizePortableProjectLabel(seg))
    .filter(Boolean)
  const suffixes: string[] = []
  for (let i = parts.length - 1; i >= 0; i--) {
    suffixes.push(parts.slice(i).join('/'))
  }
  return suffixes
}

/**
 * Computes portable identities for a list of projects. Projects with a unique folder basename
 * keep their `baseKey`; colliding basenames are deterministically disambiguated by Git origin
 * identity, distinct display name, shortest unique parent folder suffix, or hashed path fallback.
 */
export async function buildPortableProjectIdentities<T extends PortableProjectInput>(
  projects: readonly T[],
  resolveRepoId: (projectPath: string) => Promise<string | null> = readGitOriginRepoId,
  platform: Platform = process.platform as Platform,
): Promise<PortableProjectIdentity<T>[]> {
  if (projects.length === 0) return []

  const identities = await Promise.all(
    projects.map(async (project): Promise<PortableProjectIdentity<T>> => {
      const rawFolder = folderName(project.path, platform).normalize('NFC').trim()
      const rawName = project.name.normalize('NFC').trim()
      const normalizedFolder = normalizePortableProjectLabel(rawFolder)
      const normalizedName = normalizePortableProjectLabel(rawName)
      const baseLabel = rawFolder || rawName
      const baseKey = portableProjectKeyForLabel(baseLabel)
      const repoId = await resolveRepoId(project.path)
      const parentSuffixes = extractParentSuffixes(project.path)
      const disambiguatedKeys = new Set<string>()
      if (baseKey) {
        if (repoId) {
          disambiguatedKeys.add(disambiguatedPortableProjectKey(baseLabel, `repo:${repoId}`))
        }
        if (normalizedName) {
          disambiguatedKeys.add(
            disambiguatedPortableProjectKey(baseLabel, `name:${normalizedName}`),
          )
        }
        for (const suffix of parentSuffixes.slice(0, MAX_CANDIDATE_PARENT_DEPTH)) {
          disambiguatedKeys.add(disambiguatedPortableProjectKey(baseLabel, `parent:${suffix}`))
        }
      }
      return {
        project,
        rawFolder,
        rawName,
        normalizedFolder,
        normalizedName,
        baseLabel,
        baseKey,
        repoId,
        parentSuffixes,
        activeKey: baseKey,
        disambiguatedKeys,
      }
    }),
  )

  const groupsByBaseKey = new Map<string, PortableProjectIdentity<T>[]>()
  for (const identity of identities) {
    if (!identity.baseKey) continue
    const group = groupsByBaseKey.get(identity.baseKey)
    if (group) group.push(identity)
    else groupsByBaseKey.set(identity.baseKey, [identity])
  }

  for (const group of groupsByBaseKey.values()) {
    if (group.length <= 1) continue
    const repoCounts = new Map<string, number>()
    const nameCounts = new Map<string, number>()
    let maxDepth = 0
    for (const item of group) {
      if (item.repoId) repoCounts.set(item.repoId, (repoCounts.get(item.repoId) ?? 0) + 1)
      if (item.normalizedName) {
        nameCounts.set(item.normalizedName, (nameCounts.get(item.normalizedName) ?? 0) + 1)
      }
      if (item.parentSuffixes.length > maxDepth) maxDepth = item.parentSuffixes.length
    }

    const parentCountsByDepth: Array<Map<string, number>> = []
    for (let depth = 0; depth < maxDepth; depth++) {
      const counts = new Map<string, number>()
      for (const item of group) {
        const suffix = item.parentSuffixes[depth]
        if (suffix) counts.set(suffix, (counts.get(suffix) ?? 0) + 1)
      }
      parentCountsByDepth.push(counts)
    }

    for (const item of group) {
      let discriminator: string | null = null
      if (item.repoId && repoCounts.get(item.repoId) === 1) {
        discriminator = `repo:${item.repoId}`
      } else if (item.normalizedName && nameCounts.get(item.normalizedName) === 1) {
        discriminator = `name:${item.normalizedName}`
      } else {
        for (let depth = 0; depth < item.parentSuffixes.length; depth++) {
          const suffix = item.parentSuffixes[depth]!
          if (parentCountsByDepth[depth]?.get(suffix) === 1) {
            discriminator = `parent:${suffix}`
            break
          }
        }
      }
      if (!discriminator) {
        discriminator = `path:${item.project.path.normalize('NFC')}`
      }
      item.activeKey = disambiguatedPortableProjectKey(item.baseLabel, discriminator)
      item.disambiguatedKeys.add(item.activeKey)
    }
  }

  return identities
}

/** Resolves the deterministic cross-machine `projectKey` for one known project path. */
export async function resolvePortableProjectKey(
  target: PortableProjectInput,
  allProjects: readonly PortableProjectInput[],
  resolveRepoId: (projectPath: string) => Promise<string | null> = readGitOriginRepoId,
  platform: Platform = process.platform as Platform,
): Promise<string> {
  const targetKey = pathKey(target.path, platform)
  const list = allProjects.some((p) => pathKey(p.path, platform) === targetKey)
    ? allProjects
    : [...allProjects, target]
  const identities = await buildPortableProjectIdentities(list, resolveRepoId, platform)
  const matched = identities.find((item) => pathKey(item.project.path, platform) === targetKey)
  if (matched?.activeKey) return matched.activeKey
  const fallbackLabel = folderName(target.path, platform).normalize('NFC').trim() || target.name
  return portableProjectKeyForLabel(fallbackLabel) || 'project'
}

/**
 * Resolves a portable project reference to a unique local unarchived project path.
 * Disambiguates shared folder basenames via Git repo identity, disambiguated projectKey, and
 * display name; returns `null` (deferring safely) whenever multiple candidates remain ambiguous.
 */
export function matchLocalProject(
  ref: {
    folderName?: string | null
    projectName?: string | null
    projectKey?: string | null
    repoId?: string | null
  },
  identities: readonly MatchableProject[],
): string | null {
  if (identities.length === 0) return null

  const normalizedRepo = ref.repoId ? normalizePortableRepoId(ref.repoId) : null
  const normalizedFolder = ref.folderName ? normalizePortableProjectLabel(ref.folderName) : ''
  const normalizedName = ref.projectName ? normalizePortableProjectLabel(ref.projectName) : ''
  const normalizedKey = ref.projectKey ? normalizePortableProjectLabel(ref.projectKey) : ''
  const refFolderBaseKey = normalizedFolder ? portableProjectKeyForLabel(normalizedFolder) : ''

  const compatible = normalizedRepo
    ? identities.filter((item) => !item.repoId || item.repoId === normalizedRepo)
    : identities
  if (compatible.length === 0) return null

  const pickUnique = (initial: readonly MatchableProject[]): string | null => {
    let candidates = initial
    if (candidates.length === 1) return candidates[0]!.project.path
    if (candidates.length === 0) return null
    if (normalizedRepo) {
      const byRepo = candidates.filter((item) => item.repoId === normalizedRepo)
      if (byRepo.length === 1) return byRepo[0]!.project.path
      if (byRepo.length > 1) candidates = byRepo
    }
    if (normalizedKey) {
      const byDisambig = candidates.filter((item) => item.disambiguatedKeys.has(normalizedKey))
      if (byDisambig.length === 1) return byDisambig[0]!.project.path
      if (byDisambig.length > 1) candidates = byDisambig
    }
    if (normalizedName) {
      const byName = candidates.filter((item) => item.normalizedName === normalizedName)
      if (byName.length === 1) return byName[0]!.project.path
    }
    return null
  }

  if (normalizedRepo) {
    const byRepo = compatible.filter((item) => item.repoId === normalizedRepo)
    if (byRepo.length > 0) {
      return pickUnique(byRepo)
    }
  }

  if (normalizedKey) {
    const byDisambiguated = compatible.filter((item) => item.disambiguatedKeys.has(normalizedKey))
    if (byDisambiguated.length > 0) {
      return pickUnique(byDisambiguated)
    }
  }

  const isDisambiguatedKey = Boolean(
    normalizedKey && refFolderBaseKey && normalizedKey !== refFolderBaseKey,
  )
  if (isDisambiguatedKey) {
    if (normalizedFolder && normalizedName && normalizedName !== normalizedFolder) {
      const byFolderAndName = compatible.filter(
        (item) =>
          item.normalizedFolder === normalizedFolder && item.normalizedName === normalizedName,
      )
      if (byFolderAndName.length === 1) return byFolderAndName[0]!.project.path
    }
    return null
  }

  if (normalizedFolder) {
    const byFolder = compatible.filter((item) => item.normalizedFolder === normalizedFolder)
    if (byFolder.length > 0) {
      return pickUnique(byFolder)
    }
  }

  if (normalizedKey) {
    const byKey = compatible.filter(
      (item) =>
        item.normalizedFolder === normalizedKey ||
        item.baseKey === normalizedKey ||
        item.activeKey === normalizedKey,
    )
    if (byKey.length > 0) {
      return pickUnique(byKey)
    }
  }

  if (normalizedName) {
    const byName = compatible.filter((item) => item.normalizedName === normalizedName)
    if (byName.length > 0) {
      return pickUnique(byName)
    }
  }

  for (const candidate of [normalizedFolder, normalizedName, normalizedKey]) {
    if (!candidate) continue
    const cross = compatible.filter(
      (item) => item.normalizedName === candidate || item.normalizedFolder === candidate,
    )
    if (cross.length > 0) {
      return pickUnique(cross)
    }
  }

  for (const candidate of [normalizedKey, normalizedFolder, normalizedName]) {
    if (!candidate) continue
    const matched = matchLocalProjectByName(candidate, compatible)
    if (matched) return matched
  }

  return null
}

/** Matches a portable project name or key to a unique local unarchived project, returning `null` if missing or ambiguous. */
export function matchLocalProjectByName(
  projectName: string,
  identities: readonly MatchableProject[],
): string | null {
  const target = normalizePortableProjectLabel(projectName)
  if (!target) return null

  const byName = identities.filter((item) => item.normalizedName === target)
  if (byName.length === 1) return byName[0]!.project.path
  if (byName.length > 1) return null

  const byFolder = identities.filter((item) => item.normalizedFolder === target)
  if (byFolder.length === 1) return byFolder[0]!.project.path
  if (byFolder.length > 1) return null

  const targetKey = portableProjectKeyForLabel(target)
  const byKey = identities.filter(
    (item) =>
      (item.activeKey.length > 0 && (item.activeKey === target || item.activeKey === targetKey)) ||
      (item.baseKey.length > 0 && (item.baseKey === target || item.baseKey === targetKey)) ||
      item.disambiguatedKeys.has(target),
  )
  if (byKey.length === 1) return byKey[0]!.project.path
  if (byKey.length > 1) return null

  const byNameKey = identities.filter((item) => {
    const nameKey = portableProjectKeyForLabel(item.rawName)
    return nameKey.length > 0 && (nameKey === target || nameKey === targetKey)
  })
  return byNameKey.length === 1 ? byNameKey[0]!.project.path : null
}
