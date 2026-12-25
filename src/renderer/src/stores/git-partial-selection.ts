// External per-change commit selection store for working-tree files.
// What is ticked belongs to the view, not to Git's staging area: files default to all changes
// ticked, unticking some changes puts the file into a partial ('mixed') state, unticking the last
// change moves the file into `useGitStore.leftOut`, and ticking the file in Changes takes all
// changes again.

import { create } from 'zustand'
import {
  diffChangeIdentityKeys,
  reconcileExcludedChanges,
  selectIncludedChanges,
  type DiffChangeRef,
  type PartialFileCommit,
} from '@shared/diff-change'
import type { ChangedFile } from '@shared/git'
import { leftOutFiles } from '@renderer/features/git/pane/commit-selection'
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
