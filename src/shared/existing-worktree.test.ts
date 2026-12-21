import { describe, expect, it } from 'vitest'
import type { SessionWorktree } from '@shared/git'
import {
  canStartNewSessionInWorktree,
  dedupeWorktreeRemovalSessions,
  hostAdvertisesExistingWorktree,
  isExistingWorktreeRequest,
  isUsableExistingWorktree,
  resolveWorktreeBranchActions,
  resolveWorktreeTrayState,
  runningSessionsInWorktree,
  sameWorktreeFolder,
  type WorktreeBranchSession,
} from '@shared/existing-worktree'
import { SESSION_EXISTING_WORKTREE_FEATURE } from '@shared/remote/protocol'

const BASE_OID = 'a'.repeat(40)

function makeWorktree(overrides: Partial<SessionWorktree> = {}): SessionWorktree {
  return {
    path: '/repo-worktrees/wt-1',
    branch: 'kettu/feat-1',
    base: 'main',
    baseOid: BASE_OID,
    state: 'ready',
    ...overrides,
  }
}

function makeSession(overrides: Partial<WorktreeBranchSession> = {}): WorktreeBranchSession {
  return {
    id: 'sess-1',
    projectPath: '/repo',
    title: 'Feature 1',
    parentId: null,
    origin: 'user',
    scratch: false,
    archivedAt: null,
    updatedAt: 100,
    worktree: makeWorktree(),
    ...overrides,
  }
}

describe('existing-worktree helpers', () => {
  it('distinguishes { path } requests from new-worktree requests', () => {
    expect(isExistingWorktreeRequest({ path: '/wt/1' })).toBe(true)
    expect(isExistingWorktreeRequest({ base: 'main' })).toBe(false)
    expect(isExistingWorktreeRequest({ base: 'main', branch: 'kettu/a' })).toBe(false)
    expect(isExistingWorktreeRequest(null)).toBe(false)
    expect(isExistingWorktreeRequest(undefined)).toBe(false)
  })

  it('rejects removed, gone, missing, setup-failed, or empty worktrees as unusable', () => {
    expect(isUsableExistingWorktree(makeWorktree({ state: 'ready' }))).toBe(true)
    expect(isUsableExistingWorktree(makeWorktree({ state: 'setup' }))).toBe(true)
    expect(isUsableExistingWorktree(makeWorktree({ state: 'creating' }))).toBe(true)
    expect(isUsableExistingWorktree(makeWorktree({ state: 'removed' }))).toBe(false)
    expect(isUsableExistingWorktree(makeWorktree({ state: 'gone' }))).toBe(false)
    expect(isUsableExistingWorktree(makeWorktree({ state: 'missing' }))).toBe(false)
    expect(isUsableExistingWorktree(makeWorktree({ state: 'setup-failed' }))).toBe(false)
    expect(isUsableExistingWorktree(makeWorktree({ path: '' }))).toBe(false)
    expect(isUsableExistingWorktree(undefined)).toBe(false)
  })

  it('gates capability flag across local desktop, web, and paired remote hosts', () => {
    expect(hostAdvertisesExistingWorktree({ isWeb: false, hostId: null })).toBe(true)

    expect(
      hostAdvertisesExistingWorktree({
        isWeb: true,
        hostId: null,
        webOnline: true,
        webFeatures: [SESSION_EXISTING_WORKTREE_FEATURE],
      }),
    ).toBe(true)
    expect(
      hostAdvertisesExistingWorktree({
        isWeb: true,
        hostId: null,
        webOnline: true,
        webFeatures: [],
      }),
    ).toBe(false)
    expect(
      hostAdvertisesExistingWorktree({
        isWeb: true,
        hostId: null,
        webOnline: false,
        webFeatures: [SESSION_EXISTING_WORKTREE_FEATURE],
      }),
    ).toBe(false)

    expect(
      hostAdvertisesExistingWorktree({
        isWeb: false,
        hostId: 'remote-new',
        remoteHosts: [
          { id: 'remote-new', online: true, features: [SESSION_EXISTING_WORKTREE_FEATURE] },
          { id: 'remote-old', online: true, features: ['session-scope'] },
          { id: 'remote-off', online: false, features: [SESSION_EXISTING_WORKTREE_FEATURE] },
        ],
      }),
    ).toBe(true)
    expect(
      hostAdvertisesExistingWorktree({
        isWeb: false,
        hostId: 'remote-old',
        remoteHosts: [{ id: 'remote-old', online: true, features: ['session-scope'] }],
      }),
    ).toBe(false)
    expect(
      hostAdvertisesExistingWorktree({
        isWeb: false,
        hostId: 'remote-off',
        remoteHosts: [
          { id: 'remote-off', online: false, features: [SESSION_EXISTING_WORKTREE_FEATURE] },
        ],
      }),
    ).toBe(false)
  })

  it('gates session row menu eligibility to top-level non-scratch sessions with a live worktree on capable hosts', () => {
    const liveTopLevel = makeSession()
    expect(canStartNewSessionInWorktree(liveTopLevel, true)).toBe(true)
    expect(canStartNewSessionInWorktree(liveTopLevel, false)).toBe(false)

    expect(canStartNewSessionInWorktree(makeSession({ parentId: 'parent-1' }), true)).toBe(false)
    expect(canStartNewSessionInWorktree(makeSession({ origin: 'task' }), true)).toBe(false)
    expect(canStartNewSessionInWorktree(makeSession({ origin: 'subagent' }), true)).toBe(false)
    expect(canStartNewSessionInWorktree(makeSession({ origin: 'bot_main' }), true)).toBe(false)
    expect(canStartNewSessionInWorktree(makeSession({ origin: 'bot_work' }), true)).toBe(false)
    expect(canStartNewSessionInWorktree(makeSession({ scratch: true }), true)).toBe(false)
    expect(canStartNewSessionInWorktree(makeSession({ worktree: undefined }), true)).toBe(false)
    expect(
      canStartNewSessionInWorktree(
        makeSession({ worktree: makeWorktree({ state: 'removed' }) }),
        true,
      ),
    ).toBe(false)
    expect(
      canStartNewSessionInWorktree(
        makeSession({ worktree: makeWorktree({ state: 'missing' }) }),
        true,
      ),
    ).toBe(false)
    expect(
      canStartNewSessionInWorktree(
        makeSession({ worktree: makeWorktree({ state: 'setup-failed' }) }),
        true,
      ),
    ).toBe(false)
  })

  it('keeps the pre-selected worktree listed in the tray popover so the user can switch away and back', () => {
    const selection = { path: '/repo-worktrees/wt-1', branch: 'kettu/feat-1' }

    const active = resolveWorktreeTrayState({
      existing: selection,
      manual: 'existing',
      fallbackWhere: 'local',
      hostSupportsExistingWorktree: true,
    })
    expect(active).toEqual({
      effectiveWhere: 'existing',
      activeExisting: selection,
      listedExisting: selection,
    })

    const switchedToLocal = resolveWorktreeTrayState({
      existing: selection,
      manual: 'local',
      fallbackWhere: 'worktree',
      hostSupportsExistingWorktree: true,
    })
    expect(switchedToLocal).toEqual({
      effectiveWhere: 'local',
      activeExisting: null,
      listedExisting: selection,
    })

    const switchedToNewWorktree = resolveWorktreeTrayState({
      existing: selection,
      manual: 'worktree',
      fallbackWhere: 'local',
      hostSupportsExistingWorktree: true,
    })
    expect(switchedToNewWorktree).toEqual({
      effectiveWhere: 'worktree',
      activeExisting: null,
      listedExisting: selection,
    })

    const olderHost = resolveWorktreeTrayState({
      existing: selection,
      manual: 'existing',
      fallbackWhere: 'local',
      hostSupportsExistingWorktree: false,
    })
    expect(olderHost).toEqual({
      effectiveWhere: 'local',
      activeExisting: null,
      listedExisting: null,
    })
  })

  it('resolves branch switcher actions for Kettu worktrees and falls back to legacy jump on older hosts or external worktrees', () => {
    const olderSession = makeSession({ id: 'sess-older', updatedAt: 100 })
    const newerSession = makeSession({ id: 'sess-newer', updatedAt: 200 })

    const modern = resolveWorktreeBranchActions({
      branchName: 'kettu/feat-1',
      qualifiedWorktreeFolder: '/repo-worktrees/wt-1',
      sessions: [olderSession, newerSession],
      hostSupportsExistingWorktree: true,
    })
    expect(modern.mode).toBe('actions')
    expect(modern.openSession?.id).toBe('sess-newer')
    expect(modern.newSessionTarget).toEqual({
      projectPath: '/repo',
      worktreePath: '/repo-worktrees/wt-1',
      branch: 'kettu/feat-1',
    })

    // Older host hides the two-action UI and keeps legacy jump behavior.
    const olderHost = resolveWorktreeBranchActions({
      branchName: 'kettu/feat-1',
      qualifiedWorktreeFolder: '/repo-worktrees/wt-1',
      sessions: [olderSession, newerSession],
      hostSupportsExistingWorktree: false,
    })
    expect(olderHost.mode).toBe('jump')
    expect(olderHost.openSession?.id).toBe('sess-newer')
    expect(olderHost.newSessionTarget).toBeNull()

    // Multi-repo task-folder worktree matches a repository worktree sub-path back to the task folder.
    const multiRepoSession = makeSession({
      id: 'sess-multi',
      projectPath: '/ws',
      worktree: makeWorktree({
        path: '/ws-worktrees/task-1',
        branch: 'kettu/task-1',
        repositories: [
          {
            repo: '/ws/api',
            path: '/ws-worktrees/task-1/api',
            base: 'main',
            baseOid: BASE_OID,
          },
        ],
      }),
    })
    const multiRepo = resolveWorktreeBranchActions({
      branchName: 'kettu/task-1',
      qualifiedWorktreeFolder: '/ws-worktrees/task-1/api',
      sessions: [multiRepoSession],
      hostSupportsExistingWorktree: true,
    })
    expect(multiRepo.mode).toBe('actions')
    expect(multiRepo.openSession?.id).toBe('sess-multi')
    expect(multiRepo.newSessionTarget).toEqual({
      projectPath: '/ws',
      worktreePath: '/ws-worktrees/task-1',
      branch: 'kettu/task-1',
    })

    // Archived-only Kettu worktree still offers New session there (with openSession: null).
    const archivedOnly = resolveWorktreeBranchActions({
      branchName: 'kettu/feat-1',
      qualifiedWorktreeFolder: '/repo-worktrees/wt-1',
      sessions: [makeSession({ id: 'sess-arch', archivedAt: 500 })],
      hostSupportsExistingWorktree: true,
    })
    expect(archivedOnly.mode).toBe('actions')
    expect(archivedOnly.openSession).toBeNull()
    expect(archivedOnly.newSessionTarget?.worktreePath).toBe('/repo-worktrees/wt-1')

    // External unmanaged worktree (no Kettu session owns it) stays on legacy jump.
    const external = resolveWorktreeBranchActions({
      branchName: 'external-branch',
      qualifiedWorktreeFolder: '/somewhere/else',
      sessions: [newerSession],
      hostSupportsExistingWorktree: true,
    })
    expect(external.mode).toBe('jump')
    expect(external.openSession).toBeNull()
    expect(external.newSessionTarget).toBeNull()
  })

  it('counts running sessions in a worktree folder with subagent deduplication and self exclusion', () => {
    const wt = makeWorktree({ path: 'C:\\Worktrees\\WT-1' })
    const sessions = [
      {
        id: 'claude-1',
        parentId: null,
        origin: 'user' as const,
        status: 'running' as const,
        archivedAt: null,
        worktree: wt,
      },
      {
        id: 'sub-1',
        parentId: 'claude-1',
        origin: 'subagent' as const,
        status: 'running' as const,
        archivedAt: null,
        worktree: wt,
      },
      {
        id: 'codex-1',
        parentId: null,
        origin: 'user' as const,
        status: 'awaiting_permission' as const,
        archivedAt: null,
        worktree: makeWorktree({ path: 'c:/worktrees/wt-1/' }),
      },
      {
        id: 'idle-1',
        parentId: null,
        origin: 'user' as const,
        status: 'ready' as const,
        archivedAt: null,
        worktree: wt,
      },
      {
        id: 'archived-1',
        parentId: null,
        origin: 'user' as const,
        status: 'running' as const,
        archivedAt: 123,
        worktree: wt,
      },
      {
        id: 'other-wt',
        parentId: null,
        origin: 'user' as const,
        status: 'running' as const,
        archivedAt: null,
        worktree: makeWorktree({ path: 'C:\\Worktrees\\WT-2' }),
      },
    ]

    expect(sameWorktreeFolder('C:\\Worktrees\\WT-1', 'c:/worktrees/wt-1/')).toBe(true)
    expect(runningSessionsInWorktree(sessions, 'c:/worktrees/wt-1')).toBe(2)
    expect(runningSessionsInWorktree(sessions, 'c:/worktrees/wt-1', 'claude-1')).toBe(1)
    expect(runningSessionsInWorktree(sessions, 'c:/worktrees/wt-1', 'codex-1')).toBe(1)
  })

  it('deduplicates batch worktree removal candidates sharing the same worktree path', () => {
    const a = makeSession({ id: 'a', worktree: makeWorktree({ path: '/wt/shared' }) })
    const b = makeSession({ id: 'b', worktree: makeWorktree({ path: '/wt/shared/' }) })
    const c = makeSession({ id: 'c', worktree: makeWorktree({ path: '/wt/other' }) })
    expect(dedupeWorktreeRemovalSessions([a, b, c]).map((s) => s.id)).toEqual(['a', 'c'])
  })
})
