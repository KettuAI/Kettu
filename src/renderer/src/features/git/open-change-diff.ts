import type { ChangedFile, GitStatus } from '@shared/git'
import { hostPath } from '@renderer/lib/host-paths'
import { diffId, diffKey, openDiff, useFilesStore } from '@renderer/stores/files'
import { isPathWithinRepo, sameRepoPath } from '@renderer/stores/project-repos'
import type { OpenDocOptions } from '@renderer/stores/view'
import { projectRelative } from './sync'
import { peekFileDiff } from './use-git-data'

export interface OpenChangeDiffOptions extends OpenDocOptions {
  /** Owning panel project folder when `status.projectPath` is a nested or added repository. */
  panelProjectPath?: string
  /** When true with a non-null `commit`, compares that commit against the working tree. */
  toWorkingTree?: boolean
  /** Optional base commit when comparing two refs, such as a PR merge-base to head. */
  baseRef?: string | null
  /** Pull/merge request URL when opening a file from a PR's changed files list. */
  prUrl?: string
  /** Target branch name of the PR/MR shown on the left side of split diffs. */
  prBase?: string
  /** Source branch name of the PR/MR shown on the right side of split diffs. */
  prHead?: string
}

/** Computes a file's path relative to `panelProjectPath` when `repoRoot` is nested inside it. */
export function repoFileInProject(
  repoRoot: string,
  panelProjectPath: string,
  repoRelativePath: string,
): string | null {
  const direct = projectRelative(repoRoot, panelProjectPath, repoRelativePath)
  if (direct !== null) return direct
  if (!isPathWithinRepo(repoRoot, panelProjectPath)) return null
  const base = hostPath(panelProjectPath).replace(/\\/g, '/').replace(/\/+$/, '')
  const sub = hostPath(repoRoot).replace(/\\/g, '/').replace(/\/+$/, '')
  const relDir = sub.slice(base.length).replace(/^\/+/, '')
  return relDir ? `${relDir}/${repoRelativePath}` : repoRelativePath
}

/** Shows a file's change, in the working tree or in a commit, in a diff tab. */
export function openChangeDiff(
  status: GitStatus,
  file: ChangedFile,
  commit: string | null,
  options: OpenChangeDiffOptions = { preview: true },
): void {
  const { panelProjectPath, toWorkingTree, baseRef, prUrl, prBase, prHead, ...docOptions } = options
  const root = status.repo?.root ?? status.projectPath
  const isSubRepo = !!panelProjectPath && !sameRepoPath(status.projectPath, panelProjectPath)
  const targetProject = isSubRepo ? panelProjectPath : status.projectPath
  const repoPath = isSubRepo ? status.projectPath : undefined
  const target = {
    path: file.path,
    oldPath: file.oldPath,
    ref: commit,
    ...(toWorkingTree && commit !== null ? { toWorkingTree: true } : {}),
    ...(baseRef && { baseRef }),
    ...(prUrl && { prUrl }),
    ...(prBase && { prBase }),
    ...(prHead && { prHead }),
    projectFile:
      file.status === 'deleted'
        ? null
        : isSubRepo
          ? repoFileInProject(root, targetProject, file.path)
          : projectRelative(root, targetProject, file.path),
    ...(repoPath && { repoPath }),
  }
  openDiff(targetProject, target, docOptions)
  // Prime a freshly created working-tree diff tab from an already-loaded inline preview so
  // switching to the full diff tab avoids a loading flash while the background refresh runs.
  if (commit === null && !baseRef) {
    const key = diffKey(targetProject, diffId({ path: file.path, ref: null, repoPath }))
    const cached = peekFileDiff(status.projectPath, file)
    if (cached && useFilesStore.getState().diffs[key]?.result === null) {
      useFilesStore.setState((s) =>
        s.diffs[key]?.result === null
          ? { diffs: { ...s.diffs, [key]: { ...s.diffs[key], result: cached } } }
          : s,
      )
    }
  }
}
