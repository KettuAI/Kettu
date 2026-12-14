import { create } from 'zustand'
import { branchProblem, fillBranchTemplate } from '@shared/branch-name'
import type { ProjectWorktreeSettings } from '@shared/git'
import type { WorkspaceWhere } from '@shared/worktree-workspace'

// New session's workspace choice (Local vs New worktree), branch base, and custom branch slug.
// Per-project remembered choices stay in localStorage under `worktree-choice` for the `remember`
// global policy; one-off composer switches live in `manual` until that draft sends.

const KEY = 'worktree-choice'

type Where = WorkspaceWhere

interface WorktreeChoiceStore {
  /** Each project's remembered choice in localStorage (used when global policy is 'remember'). */
  remembered: Record<string, Where>
  /** Explicit per-draft selection in the composer (highest precedence; cleared on submit). */
  manual: Record<string, Where>
  /** The base picked for each project's next worktree; none means its current branch. */
  base: Record<string, string>
  /** What the user wrote for the next worktree's `{slug}`; null lets Kettu name it. */
  slug: string | null
  /** Each project's branch template, as last read from its host. */
  template: Record<string, string>
  /** Why a project's template couldn't be read, until it is. */
  templateError: Record<string, string>
  /** Each project's full worktree settings as last read or saved from its host. */
  settings: Record<string, ProjectWorktreeSettings>
  /** User-selected source repository paths per project for multi-repo worktrees. */
  repositories: Record<string, string[]>
  /** Project worktree default repository selection (`'all'` or paths), as last read from host. */
  defaultRepositories: Record<string, 'all' | string[] | undefined>
}

function load(): Record<string, Where> {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? '{}') as unknown
    if (typeof parsed !== 'object' || parsed === null) return {}
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, Where] => entry[1] === 'local' || entry[1] === 'worktree',
      ),
    )
  } catch {
    return {}
  }
}

export const useWorktreeChoice = create<WorktreeChoiceStore>(() => ({
  remembered: load(),
  manual: {},
  base: {},
  slug: null,
  template: {},
  templateError: {},
  settings: {},
  repositories: {},
  defaultRepositories: {},
}))

/**
 * Records an explicit manual workspace switch for the current draft. Persists into per-project
 * localStorage only when `remember` is true (global policy is 'remember' and project follows it).
 */
export function chooseWhere(
  projectPath: string,
  where: Where,
  options?: { remember?: boolean },
): void {
  const persist = options?.remember === true
  useWorktreeChoice.setState((s) => ({
    manual: { ...s.manual, [projectPath]: where },
    ...(persist ? { remembered: { ...s.remembered, [projectPath]: where } } : {}),
  }))
  if (persist) {
    try {
      localStorage.setItem(KEY, JSON.stringify(useWorktreeChoice.getState().remembered))
    } catch {
      // Kept in memory for this window.
    }
  }
}

/** Restores an explicit manual workspace choice (e.g. after a failed session start). */
export function setManualWhere(projectPath: string, where: Where): void {
  useWorktreeChoice.setState((s) => ({ manual: { ...s.manual, [projectPath]: where } }))
}

/**
 * Clears the temporary per-draft manual workspace choice for `projectPath`. When `expected` is
 * given, clears only if the stored value still matches it so concurrent edits are preserved.
 */
export function clearManualWhere(projectPath: string, expected?: Where | null): void {
  useWorktreeChoice.setState((s) => {
    const current = s.manual[projectPath]
    if (current === undefined) return s
    if (expected !== undefined && current !== expected) return s
    const next = { ...s.manual }
    delete next[projectPath]
    return { manual: next }
  })
}

/** Clears temporary manual workspace choices across a project's primary and secondary folders. */
export function clearManualWhereForProject(projectPath: string, folders?: readonly string[]): void {
  const targets = new Set<string>([projectPath, ...(folders ?? [])])
  useWorktreeChoice.setState((s) => {
    let changed = false
    const next = { ...s.manual }
    for (const target of targets) {
      if (target in next) {
        delete next[target]
        changed = true
      }
    }
    return changed ? { manual: next } : s
  })
}

export function chooseBase(projectPath: string, base: string | null): void {
  useWorktreeChoice.setState((s) => {
    const next = { ...s.base }
    if (base === null) delete next[projectPath]
    else next[projectPath] = base
    return { base: next }
  })
}

export function writeSlug(slug: string | null): void {
  useWorktreeChoice.setState({ slug: slug === '' ? null : slug })
}

export function keepTemplate(projectPath: string, template: string): void {
  useWorktreeChoice.setState((s) => {
    const templateError = { ...s.templateError }
    delete templateError[projectPath]
    return { template: { ...s.template, [projectPath]: template }, templateError }
  })
}

export function templateFailed(projectPath: string, message: string): void {
  useWorktreeChoice.setState((s) => ({
    templateError: { ...s.templateError, [projectPath]: message },
  }))
}

export function keepWorktreeSettings(projectPath: string, settings: ProjectWorktreeSettings): void {
  useWorktreeChoice.setState((s) => ({
    settings: { ...s.settings, [projectPath]: settings },
  }))
}

export function chooseWorktreeRepositories(projectPath: string, repositories: string[]): void {
  useWorktreeChoice.setState((s) => ({
    repositories: { ...s.repositories, [projectPath]: [...repositories] },
  }))
}

export function keepDefaultRepositories(
  projectPath: string,
  repositories: 'all' | string[] | undefined,
): void {
  useWorktreeChoice.setState((s) => ({
    defaultRepositories: {
      ...s.defaultRepositories,
      [projectPath]: Array.isArray(repositories) ? [...repositories] : repositories,
    },
  }))
}

/**
 * The template's text around the `{slug}` the user writes. A template without `{slug}` leaves the
 * whole name to the user.
 */
export function slugFrame(template: string): { before: string; after: (slug: string) => string } {
  // The host refuses to save a template with another placeholder, so it always fills.
  const parts = (fillBranchTemplate(template, { slug: '\0' }) ?? '\0').split('\0')
  if (parts.length < 2) return { before: '', after: () => '' }
  return { before: parts[0]!, after: (slug) => parts.slice(1).join(slug) }
}

/**
 * The branch the user named for a project's next worktree: null when Kettu names it, undefined
 * while the project's template is unread.
 */
export function namedBranch(
  s: Pick<WorktreeChoiceStore, 'slug' | 'template'>,
  projectPath: string,
): string | null | undefined {
  if (!s.slug) return null
  const template = s.template[projectPath]
  if (template === undefined) return undefined
  const frame = slugFrame(template)
  return frame.before + s.slug + frame.after(s.slug)
}

/** What holds New session back in the branch the user named for a project, if anything. */
export function branchHold(
  s: WorktreeChoiceStore,
  projectPath: string,
): 'invalid' | 'reading' | 'failed' | null {
  const branch = namedBranch(s, projectPath)
  if (branch === undefined) return s.templateError[projectPath] ? 'failed' : 'reading'
  return branch !== null && branchProblem(branch) !== null ? 'invalid' : null
}

/** What New session asks for a project: null to work in its folder. */
export function worktreeRequest(
  projectPath: string,
  where: Where,
  currentBranch: string | null,
  repositories?: readonly string[],
  baseRepoPath?: string | null,
): { base: string; branch?: string; repositories?: string[] } | null {
  if (where !== 'worktree') return null
  const state = useWorktreeChoice.getState()
  // Before the project's status is read, its checked-out commit: a chosen worktree never quietly
  // becomes the project's folder.
  const baseKey = baseRepoPath ?? projectPath
  const from = state.base[baseKey] ?? currentBranch ?? 'HEAD'
  const branch = namedBranch(state, projectPath)
  return {
    base: from,
    ...(branch ? { branch } : {}),
    ...(repositories !== undefined ? { repositories: [...repositories] } : {}),
  }
}
