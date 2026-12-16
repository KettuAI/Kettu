import { describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import type { WorktreeRecord } from '../storage'
import type { WorktreeGit, WorktreeInspection } from './api'
import { WorktreeManager, type PrepareState } from './manager'

const PLATFORM = process.platform as Platform

function makeRecord(overrides: Partial<WorktreeRecord> = {}): WorktreeRecord {
  return {
    path: '/work/project-worktrees/fix-race',
    branch: 'kettu/fix-race',
    base: 'main',
    baseOid: '0123456789abcdef',
    ...overrides,
  }
}

const CLEAN_INSPECTION: WorktreeInspection = {
  exists: true,
  branchExists: true,
  head: '0123456789abcdef',
  uncommitted: 0,
  unpushed: 0,
  merged: true,
}

function makeGitStub(overrides: Partial<WorktreeGit> = {}): WorktreeGit {
  return {
    rootFor: async () => '/work/project-worktrees',
    defaultBase: async () => 'main',
    create: async () => makeRecord(),
    renameBranch: async () => null,
    copyLocalFiles: async () => ({ copied: [], skipped: [] }),
    runSetup: async () => ({ exitCode: 0, timedOut: false, tail: '' }),
    inspect: async () => CLEAN_INSPECTION,
    resolveLinkedWorktree: async () => ({ kind: 'not_linked_worktree' }),
    remove: async () => ({ branchDeleted: true }),
    addRepository: async () => ({
      repo: '/work/project',
      path: '/work/project-worktrees/fix-race',
      base: 'main',
      baseOid: '0123456789abcdef',
    }),
    recreate: async () => undefined,
    prune: async () => undefined,
    ...overrides,
  }
}

describe('WorktreeManager.remove setup teardown (#6478)', () => {
  it('awaits running setup termination after abort() before calling git.remove()', async () => {
    const events: string[] = []
    let releaseSetup!: () => void
    let setupStarted!: () => void
    const started = new Promise<void>((resolve) => {
      setupStarted = resolve
    })

    const manager = new WorktreeManager({
      git: makeGitStub({
        runSetup: async (_command, options) => {
          events.push('setup:start')
          options.signal?.addEventListener('abort', () => {
            events.push('setup:aborted')
          })
          setupStarted()
          await new Promise<void>((resolve) => {
            releaseSetup = () => {
              events.push('setup:exited')
              resolve()
            }
          })
          return { exitCode: null, timedOut: false, tail: '' }
        },
        remove: async () => {
          events.push('git.remove')
          return { branchDeleted: true }
        },
      }),
      platform: PLATFORM,
      settings: () => ({
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup: 'pnpm install',
        waitForSetup: false,
      }),
      root: () => null,
      env: async () => ({}),
      log: () => undefined,
    })

    const record = makeRecord()
    const states: PrepareState[] = []
    const preparing = manager.prepare('/work/project', record, (state) => states.push(state))
    await started
    expect(manager.isPreparing(record.path)).toBe(true)

    let removeDone = false
    const removing = manager
      .remove('/work/project', record, { branch: 'delete', expected: CLEAN_INSPECTION })
      .then((res) => {
        removeDone = true
        return res
      })

    // Flush microtasks: abort fired synchronously, but git.remove must wait until setup finishes.
    await Promise.resolve()
    await Promise.resolve()
    expect(events).toEqual(['setup:start', 'setup:aborted'])
    expect(removeDone).toBe(false)

    releaseSetup()
    const result = await removing
    await preparing

    expect(result).toEqual({ branchDeleted: true })
    expect(events).toEqual(['setup:start', 'setup:aborted', 'setup:exited', 'git.remove'])
    expect(manager.isPreparing(record.path)).toBe(false)
    // Stopped preparation must not report a spurious setup-failed state.
    expect(states).toEqual([{ state: 'setup' }])
  })

  it('aborts and waits cleanly during env resolution without spawning runSetup', async () => {
    const events: string[] = []
    let releaseEnv!: () => void
    let envStarted!: () => void
    const started = new Promise<void>((resolve) => {
      envStarted = resolve
    })

    const manager = new WorktreeManager({
      git: makeGitStub({
        runSetup: async () => {
          events.push('setup:should-not-run')
          return { exitCode: 0, timedOut: false, tail: '' }
        },
        remove: async () => {
          events.push('git.remove')
          return { branchDeleted: false }
        },
      }),
      platform: PLATFORM,
      settings: () => ({
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup: 'echo hi',
        waitForSetup: false,
      }),
      root: () => null,
      env: async () => {
        events.push('env:start')
        envStarted()
        await new Promise<void>((resolve) => {
          releaseEnv = () => {
            events.push('env:done')
            resolve()
          }
        })
        return {}
      },
      log: () => undefined,
    })

    const record = makeRecord()
    const preparing = manager.prepare('/work/project', record, () => undefined)
    await started

    const removing = manager.remove('/work/project', record, {
      branch: 'keep',
      expected: CLEAN_INSPECTION,
    })
    await Promise.resolve()
    expect(events).toEqual(['env:start'])

    releaseEnv()
    await removing
    await preparing

    expect(events).toEqual(['env:start', 'env:done', 'git.remove'])
  })

  it('calls git.remove immediately when no preparation is running', async () => {
    let removed = 0
    const manager = new WorktreeManager({
      git: makeGitStub({
        remove: async () => {
          removed += 1
          return { branchDeleted: true }
        },
      }),
      platform: PLATFORM,
      settings: () => ({
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup: null,
        waitForSetup: false,
      }),
      root: () => null,
      env: async () => ({}),
      log: () => undefined,
    })

    const result = await manager.remove('/work/project', makeRecord(), {
      branch: 'delete',
      expected: CLEAN_INSPECTION,
    })
    expect(result).toEqual({ branchDeleted: true })
    expect(removed).toBe(1)
  })
})
