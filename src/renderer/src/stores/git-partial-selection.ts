// External per-change commit selection store for working-tree files.
// What is ticked belongs to the view, not to Git's staging area: files default to all changes
// ticked, unticking some changes puts the file into a partial ('mixed') state, unticking the last
// change moves the file into `useGitStore.leftOut`, and ticking the file in Changes takes all
// changes again.

import { create } from 'zustand'
import {
  diffChangeIdentityKeys,
  extractDiffChangeRefs,
  reconcileExcludedChanges,
  selectIncludedChanges,
  type DiffChangeRef,
  type PartialFileCommit,
} from '@shared/diff-change'
import type { ChangedFile, FileDiff } from '@shared/git'
import { prepareDiffTabView } from '@shared/inline-diff-model'
import { leftOutFiles } from '@renderer/features/git/pane/commit-selection'
import { host } from '@renderer/lib/host'
import { setLeftOut, useGitStore } from './git'

export interface DiffChangeSnapshot {
  path: string
  oldPath: string | null
  oldVersion: string | null
  newVersion: string | null
  changes: readonly DiffChangeRef[]
}

export interface PartialFileSelection extends DiffChangeSnapshot {
  /** Occurrence keys (`diffChangeIdentityKeys(changes)`) aligned with `changes`. */
  keys: readonly string[]
  /** Subset of `keys` the user unticked (`0 < excludedKeys.length < keys.length`). */
  excludedKeys: readonly string[]
}

interface GitPartialSelectionStore {
  /** By repository `projectPath`, then repository-relative file `path`. */
  byProject: Record<string, Record<string, PartialFileSelection>>
}

export const EMPTY_PARTIAL_MAP: Readonly<Record<string, PartialFileSelection>> = {}
const NO_LEFT_OUT: readonly string[] = []

let reconcileSeqCounter = 0
const latestReconcileSeq = new Map<string, number>()

function reconcileKey(projectPath: string, path: string): string {
  return `${projectPath}\0${path}`
}

function bumpReconcileSeq(projectPath: string, path: string): number {
  const seq = ++reconcileSeqCounter
  latestReconcileSeq.set(reconcileKey(projectPath, path), seq)
  return seq
}

function bumpAllReconcileSeq(projectPath: string): void {
  const prefix = `${projectPath}\0`
  for (const key of latestReconcileSeq.keys()) {
    if (key.startsWith(prefix)) latestReconcileSeq.set(key, ++reconcileSeqCounter)
  }
}

export const useGitPartialSelectionStore = create<GitPartialSelectionStore>()(() => ({
  byProject: {},
}))

/** Subscribes to the map of partially selected files for one repository. */
export function usePartialSelections(
  projectPath: string,
): Readonly<Record<string, PartialFileSelection>> {
  return useGitPartialSelectionStore((s) => s.byProject[projectPath] ?? EMPTY_PARTIAL_MAP)
}

/** Subscribes to one file's partial selection state (null when fully ticked or wholly unticked). */
export function useFilePartialSelection(
  projectPath: string,
  path: string,
): PartialFileSelection | null {
  return useGitPartialSelectionStore((s) => s.byProject[projectPath]?.[path] ?? null)
}

function pathOfLeftOutKey(key: string): string {
  return key.slice(key.indexOf('\0') + 1)
}

function leftOutMatchesFile(
  leftOut: readonly string[],
  path: string,
  oldPath: string | null,
): boolean {
  for (let i = 0; i < leftOut.length; i++) {
    const p = pathOfLeftOutKey(leftOut[i]!)
    if (p === path || (oldPath !== null && p === oldPath)) return true
  }
  return false
}

function removeFromLeftOut(
  leftOut: readonly string[],
  path: string,
  oldPath: string | null,
): string[] {
  return leftOut.filter((key) => {
    const p = pathOfLeftOutKey(key)
    return p !== path && (oldPath === null || p !== oldPath)
  })
}

function addToLeftOut(leftOut: readonly string[], path: string): string[] {
  if (leftOut.includes(path)) return [...leftOut]
  return [...leftOut, path]
}

function setFileEntry(projectPath: string, path: string, entry: PartialFileSelection | null): void {
  useGitPartialSelectionStore.setState((s) => {
    const prevProject = s.byProject[projectPath]
    if (entry === null) {
      if (!prevProject || !(path in prevProject)) return s
      const nextProject = { ...prevProject }
      delete nextProject[path]
      if (Object.keys(nextProject).length === 0) {
        const nextAll = { ...s.byProject }
        delete nextAll[projectPath]
        return { byProject: nextAll }
      }
      return { byProject: { ...s.byProject, [projectPath]: nextProject } }
    }
    return {
      byProject: {
        ...s.byProject,
        [projectPath]: { ...(prevProject ?? {}), [path]: entry },
      },
    }
  })
}

/** Clears partial selections for specific file paths (e.g. after ticking/unticking in Changes or committing). */
export function clearPartialForFiles(projectPath: string, paths: readonly string[]): void {
  if (paths.length === 0) return
  for (let i = 0; i < paths.length; i++) bumpReconcileSeq(projectPath, paths[i]!)
  useGitPartialSelectionStore.setState((s) => {
    const prevProject = s.byProject[projectPath]
    if (!prevProject) return s
    let changed = false
    const nextProject = { ...prevProject }
    for (let i = 0; i < paths.length; i++) {
      const path = paths[i]!
      if (path in nextProject) {
        delete nextProject[path]
        changed = true
      }
    }
    if (!changed) return s
    if (Object.keys(nextProject).length === 0) {
      const nextAll = { ...s.byProject }
      delete nextAll[projectPath]
      return { byProject: nextAll }
    }
    return { byProject: { ...s.byProject, [projectPath]: nextProject } }
  })
}

/** Clears every partial file selection in `projectPath` (e.g. Select all / Deselect all). */
export function clearAllPartialForProject(projectPath: string): void {
  bumpAllReconcileSeq(projectPath)
  useGitPartialSelectionStore.setState((s) => {
    if (!(projectPath in s.byProject)) return s
    const nextAll = { ...s.byProject }
    delete nextAll[projectPath]
    return { byProject: nextAll }
  })
}

/**
 * Toggles one change block's commit checkbox inside a working-tree diff.
 * - Unticking the last ticked change unticks the whole file in `useGitStore.leftOut`.
 * - Ticking a change inside a wholly unticked file re-enables the file with only that change ticked.
 * - Ticking the last excluded change restores the file to fully ticked (`on`).
 */
export function toggleDiffChange(
  projectPath: string,
  snapshot: DiffChangeSnapshot,
  changeIndex: number,
): void {
  if (changeIndex < 0 || changeIndex >= snapshot.changes.length) return
  bumpReconcileSeq(projectPath, snapshot.path)
  const keys = diffChangeIdentityKeys(snapshot.changes)
  const targetKey = keys[changeIndex]!
  const leftOut = useGitStore.getState().leftOut[projectPath] ?? NO_LEFT_OUT

  if (leftOutMatchesFile(leftOut, snapshot.path, snapshot.oldPath)) {
    setLeftOut(projectPath, removeFromLeftOut(leftOut, snapshot.path, snapshot.oldPath))
    if (keys.length <= 1) {
      setFileEntry(projectPath, snapshot.path, null)
      return
    }
    const excludedKeys = keys.filter((_, i) => i !== changeIndex)
    setFileEntry(projectPath, snapshot.path, {
      ...snapshot,
      keys,
      excludedKeys,
    })
    return
  }

  const prevEntry = useGitPartialSelectionStore.getState().byProject[projectPath]?.[snapshot.path]
  const currentExcluded = new Set<string>()
  if (prevEntry) {
    const reconciled = reconcileExcludedChanges(keys, prevEntry.excludedKeys)
    if (reconciled.kind === 'partial') {
      for (const k of reconciled.excludedKeys) currentExcluded.add(k)
    } else if (reconciled.kind === 'none') {
      for (const k of keys) currentExcluded.add(k)
    }
  }

  if (currentExcluded.has(targetKey)) currentExcluded.delete(targetKey)
  else currentExcluded.add(targetKey)

  if (currentExcluded.size === 0) {
    setFileEntry(projectPath, snapshot.path, null)
    return
  }
  if (currentExcluded.size >= keys.length) {
    setFileEntry(projectPath, snapshot.path, null)
    setLeftOut(projectPath, addToLeftOut(leftOut, snapshot.path))
    return
  }

  setFileEntry(projectPath, snapshot.path, {
    ...snapshot,
    keys,
    excludedKeys: keys.filter((k) => currentExcluded.has(k)),
  })
}

/**
 * Reconciles an existing partial selection for `snapshot.path` after the file changes on disk.
 * Changes that are still identical keep their unticked state; new or modified changes start ticked.
 */
export function syncDiffSnapshot(projectPath: string, snapshot: DiffChangeSnapshot): void {
  bumpReconcileSeq(projectPath, snapshot.path)
  const prevEntry = useGitPartialSelectionStore.getState().byProject[projectPath]?.[snapshot.path]
  if (!prevEntry) return

  const nextKeys = diffChangeIdentityKeys(snapshot.changes)
  if (
    prevEntry.oldPath === snapshot.oldPath &&
    prevEntry.oldVersion === snapshot.oldVersion &&
    prevEntry.newVersion === snapshot.newVersion &&
    prevEntry.keys.length === nextKeys.length &&
    prevEntry.keys.every((k, i) => k === nextKeys[i])
  ) {
    return
  }

  const reconciled = reconcileExcludedChanges(nextKeys, prevEntry.excludedKeys)
  if (reconciled.kind === 'all') {
    setFileEntry(projectPath, snapshot.path, null)
    return
  }
  if (reconciled.kind === 'none') {
    setFileEntry(projectPath, snapshot.path, null)
    const leftOut = useGitStore.getState().leftOut[projectPath] ?? NO_LEFT_OUT
    setLeftOut(projectPath, addToLeftOut(leftOut, snapshot.path))
    return
  }
  setFileEntry(projectPath, snapshot.path, {
    ...snapshot,
    keys: nextKeys,
    excludedKeys: reconciled.excludedKeys,
  })
}

/**
 * Keeps partial selections aligned with the live `git.changes` list: drops files that are no
 * longer changed, conflicted, or wholly left out, and follows renames.
 */
export function prunePartialSelections(
  projectPath: string,
  files: readonly ChangedFile[],
  leftOut: readonly string[],
): void {
  const prevProject = useGitPartialSelectionStore.getState().byProject[projectPath]
  if (!prevProject) return

  const excludedFiles = leftOutFiles(files, leftOut)
  const activeByPath = new Map<string, ChangedFile>()
  const renamedFromOld = new Map<string, ChangedFile>()
  for (const file of files) {
    if (file.status === 'conflicted' || excludedFiles.has(file)) continue
    activeByPath.set(file.path, file)
    if (file.status === 'renamed' && file.oldPath !== null) {
      renamedFromOld.set(file.oldPath, file)
    }
  }

  let changed = false
  const nextProject: Record<string, PartialFileSelection> = {}
  for (const [path, entry] of Object.entries(prevProject)) {
    const direct = activeByPath.get(path)
    if (direct) {
      nextProject[path] = entry
      continue
    }
    const moved = renamedFromOld.get(path)
    if (moved) {
      nextProject[moved.path] = { ...entry, path: moved.path, oldPath: moved.oldPath }
      changed = true
      continue
    }
    changed = true
  }

  if (!changed) return
  useGitPartialSelectionStore.setState((s) => {
    if (Object.keys(nextProject).length === 0) {
      const nextAll = { ...s.byProject }
      delete nextAll[projectPath]
      return { byProject: nextAll }
    }
    return { byProject: { ...s.byProject, [projectPath]: nextProject } }
  })
}

export interface PartialReconcileOutcome {
  /** Paths whose partial selection was updated, cleared, or pruned. */
  reconciledPaths: string[]
  /** Paths moved into `leftOut` because every remaining change in the file is unticked. */
  movedToLeftOut: string[]
  /** Paths whose live diff could not be fetched; their existing partial selection stays intact. */
  failedPaths: string[]
}

const EMPTY_RECONCILE_OUTCOME: PartialReconcileOutcome = {
  reconciledPaths: [],
  movedToLeftOut: [],
  failedPaths: [],
}

/**
 * Reconciles partially-selected files in `projectPath` against live working-tree diffs so files
 * edited while their `DiffPreview` is unmounted never stay stuck on stale versions or hashes.
 * No-ops without IPC calls when `projectPath` has no partial selections matching `paths`.
 */
export async function reconcilePartialSelections(
  projectPath: string,
  files?: readonly ChangedFile[],
  paths?: readonly string[],
): Promise<PartialReconcileOutcome> {
  const initialMap = useGitPartialSelectionStore.getState().byProject[projectPath]
  if (!initialMap || Object.keys(initialMap).length === 0) return EMPTY_RECONCILE_OUTCOME

  const filterSet = paths ? new Set(paths) : null
  if (filterSet && files !== undefined) {
    const renamedTargets = new Map<string, string>()
    for (const file of files) {
      if (file.status === 'renamed' && file.oldPath !== null) {
        renamedTargets.set(file.oldPath, file.path)
      }
    }
    const anyRelevant = Object.values(initialMap).some((entry) => {
      if (filterSet.has(entry.path)) return true
      if (entry.oldPath !== null && filterSet.has(entry.oldPath)) return true
      const moved = renamedTargets.get(entry.path)
      return moved !== undefined && filterSet.has(moved)
    })
    if (!anyRelevant) return EMPTY_RECONCILE_OUTCOME
  }

  let liveFiles: readonly ChangedFile[]
  if (files !== undefined) {
    liveFiles = files
  } else {
    try {
      liveFiles = await host('git.changes', { projectPath })
    } catch {
      return {
        reconciledPaths: [],
        movedToLeftOut: [],
        failedPaths: Object.keys(initialMap),
      }
    }
  }

  const beforePruneKeys = new Set(
    Object.keys(useGitPartialSelectionStore.getState().byProject[projectPath] ?? {}),
  )
  prunePartialSelections(
    projectPath,
    liveFiles,
    useGitStore.getState().leftOut[projectPath] ?? NO_LEFT_OUT,
  )
  const afterPrune = useGitPartialSelectionStore.getState().byProject[projectPath]

  const reconciledPaths: string[] = []
  const movedToLeftOut: string[] = []
  const failedPaths: string[] = []

  const survivingOldPaths = new Set<string>()
  if (afterPrune) {
    for (const entry of Object.values(afterPrune)) {
      if (entry.oldPath !== null) survivingOldPaths.add(entry.oldPath)
    }
  }
  for (const prevPath of beforePruneKeys) {
    if ((!afterPrune || !(prevPath in afterPrune)) && !survivingOldPaths.has(prevPath)) {
      if (!filterSet || filterSet.has(prevPath)) reconciledPaths.push(prevPath)
    }
  }

  if (!afterPrune || Object.keys(afterPrune).length === 0) {
    return { reconciledPaths, movedToLeftOut, failedPaths }
  }

  const activeByPath = new Map<string, ChangedFile>()
  const ambiguousPaths = new Set<string>()
  for (const file of liveFiles) {
    if (file.status === 'conflicted') continue
    if (activeByPath.has(file.path)) ambiguousPaths.add(file.path)
    else activeByPath.set(file.path, file)
  }

  const targets = Object.values(afterPrune).filter((entry) => {
    if (ambiguousPaths.has(entry.path)) return false
    if (!activeByPath.has(entry.path)) return false
    if (!filterSet) return true
    return filterSet.has(entry.path) || (entry.oldPath !== null && filterSet.has(entry.oldPath))
  })
  if (targets.length === 0) {
    return { reconciledPaths, movedToLeftOut, failedPaths }
  }

  let parseDiffFromFilePromise: Promise<
    (typeof import('@pierre/diffs'))['parseDiffFromFile']
  > | null = null
  const loadParser = () => {
    if (!parseDiffFromFilePromise) {
      parseDiffFromFilePromise = import('@pierre/diffs').then((mod) => mod.parseDiffFromFile)
    }
    return parseDiffFromFilePromise
  }

  await Promise.all(
    targets.map(async (target) => {
      const file = activeByPath.get(target.path)
      if (!file) return
      const key = reconcileKey(projectPath, file.path)
      const seq = bumpReconcileSeq(projectPath, file.path)

      let diff: FileDiff
      try {
        diff = await host('git.fileDiff', {
          projectPath,
          path: file.path,
          oldPath: file.oldPath,
          ref: null,
        })
      } catch {
        failedPaths.push(file.path)
        return
      }

      if (latestReconcileSeq.get(key) !== seq) return
      const current = useGitPartialSelectionStore.getState().byProject[projectPath]?.[file.path]
      if (!current) return

      const expectedOldPath = file.status === 'renamed' ? file.oldPath : null
      const oldVersion = diff.oldVersion ?? null
      const newVersion = diff.newVersion ?? null
      const tabView = prepareDiffTabView(diff, null)
      const hasAnyVersion = oldVersion !== null || newVersion !== null
      if (tabView.kind !== 'full' || (!tabView.oldText && !tabView.newText) || !hasAnyVersion) {
        clearPartialForFiles(projectPath, [file.path])
        reconciledPaths.push(file.path)
        return
      }

      if (
        current.oldPath === expectedOldPath &&
        current.oldVersion === oldVersion &&
        current.newVersion === newVersion
      ) {
        return
      }

      const parseDiffFromFile = await loadParser()
      if (latestReconcileSeq.get(key) !== seq) return
      const stillCurrent =
        useGitPartialSelectionStore.getState().byProject[projectPath]?.[file.path]
      if (!stillCurrent) return

      const fileDiff = parseDiffFromFile(
        tabView.oldText === null ? null : { name: file.path, contents: tabView.oldText },
        tabView.newText === null ? null : { name: file.path, contents: tabView.newText },
      )
      const changeRefs = extractDiffChangeRefs({
        oldLines: fileDiff.deletionLines,
        newLines: fileDiff.additionLines,
        hunks: fileDiff.hunks,
        isPartial: fileDiff.isPartial,
      })
      if (fileDiff.isPartial || changeRefs.length === 0) {
        clearPartialForFiles(projectPath, [file.path])
        reconciledPaths.push(file.path)
        return
      }

      const leftOutBefore = useGitStore.getState().leftOut[projectPath] ?? NO_LEFT_OUT
      const wasLeftOut = leftOutMatchesFile(leftOutBefore, file.path, expectedOldPath)
      syncDiffSnapshot(projectPath, {
        path: file.path,
        oldPath: expectedOldPath,
        oldVersion,
        newVersion,
        changes: changeRefs,
      })
      const leftOutAfter = useGitStore.getState().leftOut[projectPath] ?? NO_LEFT_OUT
      if (!wasLeftOut && leftOutMatchesFile(leftOutAfter, file.path, expectedOldPath)) {
        movedToLeftOut.push(file.path)
      }
      reconciledPaths.push(file.path)
    }),
  )

  return { reconciledPaths, movedToLeftOut, failedPaths }
}

/**
 * Returns the `PartialFileCommit` descriptors for those files in `paths` that have only a subset
 * of their changes ticked.
 */
export function collectPartialFileCommits(
  projectPath: string,
  paths: readonly string[],
): PartialFileCommit[] {
  const projectMap = useGitPartialSelectionStore.getState().byProject[projectPath]
  if (!projectMap || paths.length === 0) return []
  const out: PartialFileCommit[] = []
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i]!
    const entry = projectMap[path]
    if (!entry) continue
    const included = selectIncludedChanges(entry.changes, entry.keys, entry.excludedKeys)
    if (included.length === 0 || included.length >= entry.changes.length) continue
    out.push({
      path: entry.path,
      oldPath: entry.oldPath,
      oldVersion: entry.oldVersion,
      newVersion: entry.newVersion,
      changes: included,
    })
  }
  return out
}

export interface SavedFileSelection {
  partial: PartialFileSelection | null
  wasLeftOut: boolean
}

/** Captures a file's partial/left-out selection before a single-change revert so Undo restores it. */
export function snapshotFileSelection(
  projectPath: string,
  path: string,
  oldPath: string | null,
): SavedFileSelection {
  const partial = useGitPartialSelectionStore.getState().byProject[projectPath]?.[path] ?? null
  const leftOut = useGitStore.getState().leftOut[projectPath] ?? NO_LEFT_OUT
  return {
    partial,
    wasLeftOut: leftOutMatchesFile(leftOut, path, oldPath),
  }
}

/** Restores a file's prior partial/left-out selection after undoing a single-change revert. */
export function restoreFileSelection(
  projectPath: string,
  path: string,
  oldPath: string | null,
  saved: SavedFileSelection,
): void {
  bumpReconcileSeq(projectPath, path)
  const leftOut = useGitStore.getState().leftOut[projectPath] ?? NO_LEFT_OUT
  if (saved.wasLeftOut) {
    setFileEntry(projectPath, path, null)
    setLeftOut(projectPath, addToLeftOut(leftOut, path))
    return
  }
  if (leftOutMatchesFile(leftOut, path, oldPath)) {
    setLeftOut(projectPath, removeFromLeftOut(leftOut, path, oldPath))
  }
  setFileEntry(projectPath, path, saved.partial)
}
