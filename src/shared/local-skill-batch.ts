// Pure helpers for batching local skill folder previews and installations: collects all
// selected local skill folders without dropping items, classifies existing and intra-batch name
// conflicts, and executes sequential installs with resilient partial-failure reporting.

import type { MarketInspectItem } from './market-inspect'
import {
  skillNameProblem,
  type ExternalSkillConflictStrategy,
  type ExternalSkillImportResult,
  type LocalSkillPreview,
  type MarketSkill,
} from './marketplace'
import type { AgentId } from './thread'

export type LocalSkillBatchConflictKind = 'none' | 'existing' | 'batch-duplicate' | 'both'

export type LocalSkillBatchStrategy = 'replace' | 'rename'

export type LocalSkillBatchPreviewEntry =
  | { folder: string; status: 'ready'; preview: LocalSkillPreview }
  | { folder: string; status: 'error'; error: string }

export interface LocalSkillBatchPreviewItem {
  folder: string
  status: 'ready' | 'error'
  preview: LocalSkillPreview | null
  error: string | null
  conflictKind: LocalSkillBatchConflictKind
  /** Earlier folder in the same batch declaring the same skill name, if duplicated. */
  duplicateOfFolder: string | null
  totalBytes: number
}

export interface LocalSkillBatchPreviewSummary {
  items: LocalSkillBatchPreviewItem[]
  readyItems: LocalSkillBatchPreviewItem[]
  errorItems: LocalSkillBatchPreviewItem[]
  existingConflictCount: number
  batchDuplicateCount: number
  hasAnyConflict: boolean
  totalFiles: number
  totalBytes: number
  uniqueAllowedTools: string[]
}

export type LocalSkillBatchItemOutcome =
  | {
      folder: string
      originalName: string
      status: 'installed'
      skillId: string
      installedName: string
      replaced: boolean
      renamed: boolean
    }
  | {
      folder: string
      originalName: string
      status: 'failed'
      reason: 'conflict' | 'error'
      error: string
      conflictOrigin?: string
    }

export type LocalSkillBatchToastKind = 'all-installed' | 'partial' | 'all-failed' | 'none'

export interface LocalSkillBatchRunResult {
  outcomes: LocalSkillBatchItemOutcome[]
  installedCount: number
  failedCount: number
  renamedCount: number
  replacedCount: number
  conflictFailureCount: number
  toastKind: LocalSkillBatchToastKind
}

/** Collects all selected local skill folder paths in selection order without duplicates. */
export function collectLocalSkillFolders(
  items: readonly Pick<MarketInspectItem, 'kind' | 'localPath'>[],
): string[] {
  const seen = new Set<string>()
  const folders: string[] = []
  for (const item of items) {
    if (item.kind !== 'skill') continue
    const target = item.localPath
    if (!target || target.trim() === '' || seen.has(target)) continue
    seen.add(target)
    folders.push(target)
  }
  return folders
}

interface ParsedFolderPath {
  root: string
  rootKey: string
  sep: '/' | '\\'
  caseInsensitive: boolean
  segments: string[]
}

function parseFolderPath(raw: string): ParsedFolderPath | null {
  const trimmed = raw.replace(/[\\/]+$/, '')
  if (!trimmed) return null

  // Windows UNC share: \\server\share\...
  const unc = /^\\\\([^\\/]+)\\([^\\/]+)(?:\\(.*))?$/.exec(trimmed)
  if (unc) {
    const server = unc[1]!
    const share = unc[2]!
    const rest = unc[3] ? unc[3].split(/[\\/]+/).filter(Boolean) : []
    return {
      root: `\\\\${server}\\${share}\\`,
      rootKey: `unc:${server.toLowerCase()}/${share.toLowerCase()}`,
      sep: '\\',
      caseInsensitive: true,
      segments: rest,
    }
  }

  // Windows drive letter: C:\... or C:/...
  const drive = /^([A-Za-z]:)[\\/](.*)$/.exec(trimmed)
  if (drive) {
    const letter = drive[1]!
    const sep: '/' | '\\' = trimmed.includes('\\') ? '\\' : '/'
    const rest = drive[2] ? drive[2].split(/[\\/]+/).filter(Boolean) : []
    return {
      root: `${letter}${sep}`,
      rootKey: `drive:${letter.toLowerCase()}`,
      sep,
      caseInsensitive: true,
      segments: rest,
    }
  }

  // POSIX absolute path: /...
  if (trimmed.startsWith('/')) {
    return {
      root: '/',
      rootKey: 'posix:/',
      sep: '/',
      caseInsensitive: false,
      segments: trimmed.slice(1).split('/').filter(Boolean),
    }
  }

  // Relative or tilde-prefixed path
  const sep: '/' | '\\' = trimmed.includes('\\') && !trimmed.includes('/') ? '\\' : '/'
  const segments = trimmed.split(/[\\/]+/).filter(Boolean)
  if (segments.length === 0) return null
  return {
    root: '',
    rootKey: 'relative:',
    sep,
    caseInsensitive: sep === '\\',
    segments,
  }
}

/**
 * Returns the deepest common parent directory shared by all folders, or null when fewer than two
 * folders are given or they only share a filesystem root.
 */
export function commonParentFolder(folders: readonly string[]): string | null {
  if (folders.length < 2) return null
  const parsed: ParsedFolderPath[] = []
  for (const folder of folders) {
    const item = parseFolderPath(folder)
    if (!item || item.segments.length === 0) return null
    parsed.push(item)
  }

  const first = parsed[0]!
  for (let i = 1; i < parsed.length; i++) {
    if (parsed[i]!.rootKey !== first.rootKey) return null
  }

  // Compare parent segments (excluding each skill's own leaf folder) so two siblings share their
  // parent folder cleanly.
  const parentLists = parsed.map((item) => item.segments.slice(0, -1))
  let sharedLength = parentLists[0]!.length
  for (let i = 1; i < parentLists.length; i++) {
    const list = parentLists[i]!
    const limit = Math.min(sharedLength, list.length)
    let match = 0
    while (match < limit) {
      const a = parentLists[0]![match]!
      const b = list[match]!
      const same = first.caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b
      if (!same) break
      match++
    }
    sharedLength = match
  }

  if (sharedLength === 0) return null
  const prefix = parentLists[0]!.slice(0, sharedLength).join(first.sep)
  return `${first.root}${prefix}`
}

/** Formats a compact folder label relative to `commonParent`, falling back to its basename. */
export function relativeSkillFolderLabel(folder: string, commonParent: string | null): string {
  const parsedFolder = parseFolderPath(folder)
  if (!parsedFolder || parsedFolder.segments.length === 0) return folder

  if (commonParent) {
    const parsedParent = parseFolderPath(commonParent)
    if (
      parsedParent &&
      parsedParent.rootKey === parsedFolder.rootKey &&
      parsedParent.segments.length < parsedFolder.segments.length
    ) {
      let matches = true
      for (let i = 0; i < parsedParent.segments.length; i++) {
        const a = parsedParent.segments[i]!
        const b = parsedFolder.segments[i]!
        const same = parsedFolder.caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b
        if (!same) {
          matches = false
          break
        }
      }
      if (matches) {
        return parsedFolder.segments.slice(parsedParent.segments.length).join('/')
      }
    }
  }

  return parsedFolder.segments.at(-1) ?? folder
}

/** Classifies preview results across a batch, detecting both existing and intra-batch duplicates. */
export function analyzeLocalSkillBatchPreview(
  entries: readonly LocalSkillBatchPreviewEntry[],
): LocalSkillBatchPreviewSummary {
  const items: LocalSkillBatchPreviewItem[] = []
  const readyItems: LocalSkillBatchPreviewItem[] = []
  const errorItems: LocalSkillBatchPreviewItem[] = []
  const seenByName = new Map<string, string>()
  const toolSet = new Set<string>()
  let existingConflictCount = 0
  let batchDuplicateCount = 0
  let totalFiles = 0
  let totalBytes = 0

  for (const entry of entries) {
    if (entry.status === 'error') {
      const item: LocalSkillBatchPreviewItem = {
        folder: entry.folder,
        status: 'error',
        preview: null,
        error: entry.error,
        conflictKind: 'none',
        duplicateOfFolder: null,
        totalBytes: 0,
      }
      items.push(item)
      errorItems.push(item)
      continue
    }

    const { preview } = entry
    const hasExisting = preview.conflict !== null
    const firstFolder = seenByName.get(preview.name) ?? null
    // Skills still without a name are not duplicates of each other.
    if (firstFolder === null && preview.name !== '') {
      seenByName.set(preview.name, entry.folder)
    }

    let conflictKind: LocalSkillBatchConflictKind = 'none'
    if (hasExisting && firstFolder !== null) {
      conflictKind = 'both'
      existingConflictCount++
      batchDuplicateCount++
    } else if (hasExisting) {
      conflictKind = 'existing'
      existingConflictCount++
    } else if (firstFolder !== null) {
      conflictKind = 'batch-duplicate'
      batchDuplicateCount++
    }

    const itemBytes = preview.files.reduce((sum, file) => sum + file.size, 0)
    totalFiles += preview.files.length
    totalBytes += itemBytes
    for (const tool of preview.allowedTools) {
      toolSet.add(tool)
    }

    const item: LocalSkillBatchPreviewItem = {
      folder: entry.folder,
      status: 'ready',
      preview,
      error: null,
      conflictKind,
      duplicateOfFolder: firstFolder,
      totalBytes: itemBytes,
    }
    items.push(item)
    readyItems.push(item)
  }

  return {
    items,
    readyItems,
    errorItems,
    existingConflictCount,
    batchDuplicateCount,
    hasAnyConflict: existingConflictCount > 0 || batchDuplicateCount > 0,
    totalFiles,
    totalBytes,
    uniqueAllowedTools: [...toolSet],
  }
}

/**
 * A preview under the name the user gave it, when it needs one: with the skill Kettu keeps under
 * that name as its conflict, as the host finds it for a name of the skill's own. The name stays
 * empty until it is one a skill can have.
 */
export function withGivenName(
  preview: LocalSkillPreview,
  given: string,
  kept: readonly MarketSkill[],
): LocalSkillPreview {
  if (!preview.needsName) return preview
  const name = skillNameProblem(given.trim()) === null ? given.trim() : ''
  const taken = name === '' ? undefined : kept.find((skill) => skill.name === name)
  return {
    ...preview,
    name,
    conflict: taken
      ? {
          id: taken.id,
          name: taken.name,
          origin: taken.origin,
          description: taken.description,
          skillMd: '',
        }
      : null,
  }
}

/** A batch's summary with the names the user gave, by folder. */
export function withGivenNames(
  summary: LocalSkillBatchPreviewSummary,
  given: Readonly<Record<string, string>>,
  kept: readonly MarketSkill[],
): LocalSkillBatchPreviewSummary {
  if (!summary.items.some((item) => item.preview?.needsName)) return summary
  return analyzeLocalSkillBatchPreview(
    summary.items.map((item) =>
      item.preview
        ? {
            folder: item.folder,
            status: 'ready',
            preview: withGivenName(item.preview, given[item.folder] ?? '', kept),
          }
        : { folder: item.folder, status: 'error', error: item.error ?? '' },
    ),
  )
}

function defaultFormatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Previews all selected folders with bounded concurrency while preserving selection order and
 * isolating per-folder read failures.
 */
export async function previewLocalSkillBatch(
  folders: readonly string[],
  previewOne: (folder: string) => Promise<LocalSkillPreview>,
  options?: {
    concurrency?: number
    formatError?: (error: unknown) => string
    onProgress?: (done: number, total: number) => void
  },
): Promise<LocalSkillBatchPreviewSummary> {
  const total = folders.length
  if (total === 0) return analyzeLocalSkillBatchPreview([])

  const formatError = options?.formatError ?? defaultFormatError
  const concurrency = Math.max(1, Math.min(options?.concurrency ?? 4, total))
  const results = new Array<LocalSkillBatchPreviewEntry>(total)
  let nextIndex = 0
  let done = 0

  const worker = async (): Promise<void> => {
    while (nextIndex < total) {
      const current = nextIndex++
      const folder = folders[current]!
      try {
        const preview = await previewOne(folder)
        results[current] = { folder, status: 'ready', preview }
      } catch (error) {
        results[current] = { folder, status: 'error', error: formatError(error) }
      }
      done++
      options?.onProgress?.(done, total)
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()))
  return analyzeLocalSkillBatchPreview(results)
}

/**
 * Resolves the effective host conflict strategy for one item in a batch install.
 *
 * Once an earlier item in the same batch has installed under `skillName`, subsequent items with
 * the same name always use `'rename'` so they never overwrite a sibling selected in the same run.
 */
export function resolveBatchItemConflictStrategy(params: {
  chosenStrategy?: LocalSkillBatchStrategy
  installedOriginalNames: ReadonlySet<string>
  skillName: string
}): ExternalSkillConflictStrategy {
  const { chosenStrategy, installedOriginalNames, skillName } = params
  if (installedOriginalNames.has(skillName)) {
    return 'rename'
  }
  if (chosenStrategy === 'replace' || chosenStrategy === 'rename') {
    return chosenStrategy
  }
  return 'check'
}

/**
 * Installs a batch of previewed local skills sequentially so host settings stay consistent
 * between items, duplicate names never collide silently, and a single failure never aborts the
 * remaining skills.
 */
export async function runLocalSkillBatchInstall(params: {
  items: readonly LocalSkillBatchPreviewItem[]
  agents: 'all' | AgentId[]
  chosenStrategy?: LocalSkillBatchStrategy
  previouslyInstalledOriginalNames?: ReadonlySet<string>
  importSkill: (request: {
    path: string
    agents: 'all' | AgentId[]
    conflict: ExternalSkillConflictStrategy
    newName?: string
  }) => Promise<ExternalSkillImportResult>
  formatError?: (error: unknown) => string
  formatConflictError?: (name: string, origin: string) => string
  onItemStart?: (folder: string, index: number, total: number) => void
  onItemDone?: (outcome: LocalSkillBatchItemOutcome, completed: number, total: number) => void
}): Promise<LocalSkillBatchRunResult> {
  const targets = params.items.filter(
    (item): item is LocalSkillBatchPreviewItem & { preview: LocalSkillPreview } =>
      item.status === 'ready' && item.preview !== null,
  )
  const formatError = params.formatError ?? defaultFormatError
  const formatConflictError =
    params.formatConflictError ??
    ((name: string, origin: string) => `A skill named ${name} already exists (${origin}).`)

  const installedOriginalNames = new Set(params.previouslyInstalledOriginalNames ?? [])
  const outcomes: LocalSkillBatchItemOutcome[] = []
  let installedCount = 0
  let failedCount = 0
  let renamedCount = 0
  let replacedCount = 0
  let conflictFailureCount = 0

  for (let i = 0; i < targets.length; i++) {
    const item = targets[i]!
    const { preview } = item
    params.onItemStart?.(item.folder, i, targets.length)

    const conflict = resolveBatchItemConflictStrategy({
      chosenStrategy: params.chosenStrategy,
      installedOriginalNames,
      skillName: preview.name,
    })

    let outcome: LocalSkillBatchItemOutcome
    try {
      const res = await params.importSkill({
        path: preview.path,
        agents: params.agents,
        conflict,
        ...(preview.needsName ? { newName: preview.name } : {}),
      })
      if (res.status === 'imported') {
        installedOriginalNames.add(preview.name)
        installedOriginalNames.add(res.skill.name)
        const replaced = Boolean(res.replacedId)
        const renamed = res.skill.name !== preview.name
        installedCount++
        if (replaced) replacedCount++
        if (renamed) renamedCount++
        outcome = {
          folder: item.folder,
          originalName: preview.name,
          status: 'installed',
          skillId: res.skill.id,
          installedName: res.skill.name,
          replaced,
          renamed,
        }
      } else {
        failedCount++
        conflictFailureCount++
        outcome = {
          folder: item.folder,
          originalName: preview.name,
          status: 'failed',
          reason: 'conflict',
          conflictOrigin: res.existing.origin,
          error: formatConflictError(res.existing.name, res.existing.origin),
        }
      }
    } catch (error) {
      failedCount++
      outcome = {
        folder: item.folder,
        originalName: preview.name,
        status: 'failed',
        reason: 'error',
        error: formatError(error),
      }
    }

    outcomes.push(outcome)
    params.onItemDone?.(outcome, i + 1, targets.length)
  }

  let toastKind: LocalSkillBatchToastKind = 'none'
  if (installedCount > 0 && failedCount === 0) toastKind = 'all-installed'
  else if (installedCount > 0 && failedCount > 0) toastKind = 'partial'
  else if (failedCount > 0) toastKind = 'all-failed'

  return {
    outcomes,
    installedCount,
    failedCount,
    renamedCount,
    replacedCount,
    conflictFailureCount,
    toastKind,
  }
}
