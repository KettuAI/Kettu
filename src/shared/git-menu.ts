// Shared contract for the macOS Git menu bar: state pushed from the renderer and commands sent
// back to the focused window. The main process never evaluates Git rules on its own.

/** Actions exposed in the macOS Git menu bar and the cross-platform command palette. */
export type GitMenuAction =
  | 'commit'
  | 'commitAndPush'
  | 'fetch'
  | 'pull'
  | 'push'
  | 'switchBranch'
  | 'newBranch'
  | 'nextChange'
  | 'previousChange'
  | 'init'

export const GIT_MENU_ACTIONS: readonly GitMenuAction[] = [
  'commit',
  'commitAndPush',
  'fetch',
  'pull',
  'push',
  'switchBranch',
  'newBranch',
  'nextChange',
  'previousChange',
  'init',
] as const

export type GitMenuPushKind = 'push' | 'publishBranch' | 'publishRepo'

/** Upper bound for commit counts pushed over IPC to keep menu labels bounded. */
export const MAX_GIT_MENU_COUNT = 999_999

/**
 * Snapshot of the Git menu's enabled flags and dynamic label inputs pushed from the renderer
 * whenever the front session's Git state changes.
 */
export interface GitMenuState {
  commit: boolean
  commitAndPush: boolean
  fetch: boolean
  pull: boolean
  /** Commits behind upstream for the Pull item label; 0 renders plain "Pull". */
  pullCount: number
  push: boolean
  pushKind: GitMenuPushKind
  /** Commits ahead of upstream when `pushKind === 'push'`; 0 renders plain "Push". */
  pushCount: number
  switchBranch: boolean
  newBranch: boolean
  nextChange: boolean
  previousChange: boolean
  init: boolean
}

export const DISABLED_GIT_MENU_STATE: Readonly<GitMenuState> = {
  commit: false,
  commitAndPush: false,
  fetch: false,
  pull: false,
  pullCount: 0,
  push: false,
  pushKind: 'push',
  pushCount: 0,
  switchBranch: false,
  newBranch: false,
  nextChange: false,
  previousChange: false,
  init: false,
}

export type GitMenuCommand = { kind: 'git'; action: GitMenuAction }

export interface GitMenuSends {
  /** Pushes the front session's Git menu state to main whenever it changes. */
  'app:set-git-menu': [state: GitMenuState]
}

export interface GitMenuPart {
  /** Updates the macOS Git menu bar state; absent in the web client. */
  gitMenu?: {
    setState(state: GitMenuState): void
  }
}

function isGitMenuPushKind(value: unknown): value is GitMenuPushKind {
  return value === 'push' || value === 'publishBranch' || value === 'publishRepo'
}

function isCount(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_GIT_MENU_COUNT
  )
}

/** Validates an untrusted IPC payload for `app:set-git-menu`; returns null if malformed. */
export function parseGitMenuState(raw: unknown): GitMenuState | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (
    typeof r.commit !== 'boolean' ||
    typeof r.commitAndPush !== 'boolean' ||
    typeof r.fetch !== 'boolean' ||
    typeof r.pull !== 'boolean' ||
    !isCount(r.pullCount) ||
    typeof r.push !== 'boolean' ||
    !isGitMenuPushKind(r.pushKind) ||
    !isCount(r.pushCount) ||
    typeof r.switchBranch !== 'boolean' ||
    typeof r.newBranch !== 'boolean' ||
    typeof r.nextChange !== 'boolean' ||
    typeof r.previousChange !== 'boolean' ||
    typeof r.init !== 'boolean'
  ) {
    return null
  }
  return {
    commit: r.commit,
    commitAndPush: r.commitAndPush,
    fetch: r.fetch,
    pull: r.pull,
    pullCount: r.pullCount,
    push: r.push,
    pushKind: r.pushKind,
    pushCount: r.pushCount,
    switchBranch: r.switchBranch,
    newBranch: r.newBranch,
    nextChange: r.nextChange,
    previousChange: r.previousChange,
    init: r.init,
  }
}

/** Whether two Git menu snapshots have identical enabled states and label inputs. */
export function sameGitMenuState(a: GitMenuState, b: GitMenuState): boolean {
  return (
    a.commit === b.commit &&
    a.commitAndPush === b.commitAndPush &&
    a.fetch === b.fetch &&
    a.pull === b.pull &&
    a.pullCount === b.pullCount &&
    a.push === b.push &&
    a.pushKind === b.pushKind &&
    a.pushCount === b.pushCount &&
    a.switchBranch === b.switchBranch &&
    a.newBranch === b.newBranch &&
    a.nextChange === b.nextChange &&
    a.previousChange === b.previousChange &&
    a.init === b.init
  )
}

/** Whether two Git menu snapshots render the exact same menu item labels. */
export function sameGitMenuLabels(a: GitMenuState, b: GitMenuState): boolean {
  return a.pullCount === b.pullCount && a.pushKind === b.pushKind && a.pushCount === b.pushCount
}
