import { describe, expect, it } from 'vitest'
import { DEFAULT_WORKTREE_SETTINGS, type SetupMinutes } from '@shared/git'
import type { Platform } from '@shared/platform'
import type { WorktreeRecord } from '../storage'
import type { WorktreeGit, WorktreeInspection } from './api'
import { MAX_SETUP_LOG_ENTRIES, WorktreeManager, type PrepareState } from './manager'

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

  it('clears cached setup logs after full removal and keeps them on partial or failed removal (#6924)', async () => {
    let failRemove = false
    let partialKept = false
    const manager = new WorktreeManager({
      git: makeGitStub({
        runSetup: async (_command, options) => {
          options.onOutput?.('installing dependencies\n')
          return { exitCode: 0, timedOut: false, tail: '' }
        },
        remove: async () => {
          if (failRemove) throw new Error('locked')
          if (partialKept) {
            return {
              branchDeleted: false,
              kept: [
                {
                  repo: '/work/project/repo-a',
                  path: '/work/project-worktrees/fix-race/repo-a',
                  reason: 'dirty',
                },
              ],
            }
          }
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
    await manager.prepare('/work/project', record, () => undefined)
    expect(manager.setupLog(record.path)).toEqual({
      log: 'installing dependencies\n',
      start: 0,
      end: 'installing dependencies\n'.length,
    })

    // Failed remove must keep setup log intact.
    failRemove = true
    await expect(
      manager.remove('/work/project', record, { branch: 'delete', expected: CLEAN_INSPECTION }),
    ).rejects.toThrow('locked')
    expect(manager.setupLog(record.path).log).toBe('installing dependencies\n')

    // Partial remove (kept repositories remain) keeps setup log intact.
    failRemove = false
    partialKept = true
    await manager.remove('/work/project', record, { branch: 'delete', expected: CLEAN_INSPECTION })
    expect(manager.setupLog(record.path).log).toBe('installing dependencies\n')

    // Full removal clears both logs and written offset.
    partialKept = false
    await manager.remove('/work/project', record, { branch: 'delete', expected: CLEAN_INSPECTION })
    expect(manager.setupLog(record.path)).toEqual({ log: '', start: 0, end: 0 })
  })

  it('bounds retained setup logs to MAX_SETUP_LOG_ENTRIES without evicting running setups (#6924)', async () => {
    let releaseActive!: () => void
    const manager = new WorktreeManager({
      git: makeGitStub({
        runSetup: async (_command, options) => {
          options.onOutput?.(`log:${options.cwd}`)
          if (options.cwd === '/work/wt-active') {
            await new Promise<void>((resolve) => {
              releaseActive = resolve
            })
          }
          return { exitCode: 0, timedOut: false, tail: '' }
        },
      }),
      platform: PLATFORM,
      settings: () => ({
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup: 'echo ok',
        waitForSetup: false,
      }),
      root: () => null,
      env: async () => ({}),
      log: () => undefined,
    })

    const activeRecord = makeRecord({ path: '/work/wt-active' })
    const activePrep = manager.prepare('/work/project', activeRecord, () => undefined)
    await new Promise((resolve) => setTimeout(resolve, 0))

    for (let i = 0; i < MAX_SETUP_LOG_ENTRIES + 5; i++) {
      await manager.prepare('/work/project', makeRecord({ path: `/work/wt-${i}` }), () => undefined)
    }

    // Active preparation's log is retained; oldest completed entries were evicted.
    expect(manager.setupLog('/work/wt-active').log).toBe('log:/work/wt-active')
    expect(manager.setupLog('/work/wt-0')).toEqual({ log: '', start: 0, end: 0 })
    expect(manager.setupLog(`/work/wt-${MAX_SETUP_LOG_ENTRIES + 4}`).log).toBe(
      `log:/work/wt-${MAX_SETUP_LOG_ENTRIES + 4}`,
    )

    releaseActive()
    await activePrep
  })
})

describe('WorktreeManager subdirectory single-repo targets (#7676)', () => {
  it('targets record.cwd for single-repo copyLocalFiles, recreate, and runSetup while keying logs on record.path', async () => {
    const copyCalls: Array<{ source: string; target: string; extra: string[] }> = []
    const setupCalls: Array<{
      command: string
      cwd: string
      projectPath: string
      repositories: string[] | undefined
    }> = []

    const manager = new WorktreeManager({
      git: makeGitStub({
        copyLocalFiles: async (source, target, extra) => {
          copyCalls.push({ source, target, extra })
          return { copied: ['.env'], skipped: [] }
        },
        runSetup: async (command, options) => {
          setupCalls.push({
            command,
            cwd: options.cwd,
            projectPath: options.projectPath,
            repositories: options.repositories,
          })
          options.onOutput?.('subdir setup ok\n')
          return { exitCode: 0, timedOut: false, tail: '' }
        },
      }),
      platform: PLATFORM,
      settings: () => ({
        branchTemplate: 'kettu/{slug}',
        copy: ['.env'],
        setup: './scripts/setup.sh',
        waitForSetup: true,
      }),
      root: () => null,
      env: async () => ({}),
      log: () => undefined,
    })

    const projectPath = '/work/monorepo/packages/web'
    const record = makeRecord({
      path: '/work/monorepo-worktrees/fix-subdir',
      cwd: '/work/monorepo-worktrees/fix-subdir/packages/web',
    })

    const states: PrepareState[] = []
    const result = await manager.prepare(projectPath, record, (state) => states.push(state))
    expect(result).toEqual({ state: 'ready' })
    expect(states).toEqual([{ state: 'setup' }, { state: 'ready' }])
    expect(copyCalls).toEqual([
      {
        source: projectPath,
        target: '/work/monorepo-worktrees/fix-subdir/packages/web',
        extra: ['.env'],
      },
    ])
    expect(setupCalls).toEqual([
      {
        command: './scripts/setup.sh',
        cwd: '/work/monorepo-worktrees/fix-subdir/packages/web',
        projectPath,
        repositories: ['/work/monorepo-worktrees/fix-subdir'],
      },
    ])
    expect(manager.setupLog(record.path)).toEqual({
      log: 'subdir setup ok\n',
      start: 0,
      end: 'subdir setup ok\n'.length,
    })

    await manager.recreate(projectPath, record)
    await manager.copyLocalFiles(projectPath, record)
    expect(copyCalls).toHaveLength(3)
    expect(copyCalls[1]?.target).toBe('/work/monorepo-worktrees/fix-subdir/packages/web')
    expect(copyCalls[2]?.target).toBe('/work/monorepo-worktrees/fix-subdir/packages/web')
  })

  it('preserves record.path targeting for root single-repo and multi-repo task-folder worktrees', async () => {
    const copyCalls: Array<{ source: string; target: string }> = []
    const setupCwds: string[] = []
    const setupRepos: Array<string[] | undefined> = []

    const manager = new WorktreeManager({
      git: makeGitStub({
        copyLocalFiles: async (source, target) => {
          copyCalls.push({ source, target })
          return { copied: [], skipped: [] }
        },
        runSetup: async (_command, options) => {
          setupCwds.push(options.cwd)
          setupRepos.push(options.repositories)
          return { exitCode: 0, timedOut: false, tail: '' }
        },
      }),
      platform: PLATFORM,
      settings: () => ({
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup: 'echo ok',
        waitForSetup: true,
      }),
      root: () => null,
      env: async () => ({}),
      log: () => undefined,
    })

    const rootRecord = makeRecord({ path: '/work/project-worktrees/root-task' })
    expect(await manager.prepare('/work/project', rootRecord, () => undefined)).toEqual({
      state: 'ready',
    })

    const multiRecord = makeRecord({
      path: '/work/ws-worktrees/ws-multi-task',
      cwd: '/work/ws-worktrees/ws-multi-task/ws',
      repositories: [
        {
          repo: '/work/ws/api',
          path: '/work/ws-worktrees/ws-multi-task/ws/api',
          base: 'main',
          baseOid: '0123456789abcdef',
        },
        {
          repo: '/work/extra',
          path: '/work/ws-worktrees/ws-multi-task/extra',
          base: 'main',
          baseOid: '0123456789abcdef',
        },
      ],
    })
    expect(await manager.prepare('/work/ws', multiRecord, () => undefined)).toEqual({
      state: 'ready',
    })

    expect(copyCalls).toEqual([
      { source: '/work/project', target: '/work/project-worktrees/root-task' },
      { source: '/work/ws/api', target: '/work/ws-worktrees/ws-multi-task/ws/api' },
      { source: '/work/extra', target: '/work/ws-worktrees/ws-multi-task/extra' },
    ])
    expect(setupCwds).toEqual([
      '/work/project-worktrees/root-task',
      '/work/ws-worktrees/ws-multi-task',
    ])
    expect(setupRepos).toEqual([
      ['/work/project-worktrees/root-task'],
      ['/work/ws-worktrees/ws-multi-task/ws/api', '/work/ws-worktrees/ws-multi-task/extra'],
    ])
  })
})

describe('WorktreeManager.createDefault explicit deep repositories (#7852)', () => {
  it('delegates explicit repositories and ignoreRepositories to git.create even when shallow discovery is empty', async () => {
    const createRequests: Array<{
      projectPath: string
      projectRoot?: string
      repositories?: string[]
      projectRepositories?: string[]
      ignoreRepositories?: string[]
    }> = []
    let defaultBaseCalls = 0

    const manager = new WorktreeManager({
      git: makeGitStub({
        defaultBase: async () => {
          defaultBaseCalls += 1
          return null
        },
        create: async (request) => {
          createRequests.push({
            projectPath: request.projectPath,
            projectRoot: request.projectRoot,
            repositories: request.repositories,
            projectRepositories: request.projectRepositories,
            ignoreRepositories: request.ignoreRepositories,
          })
          return makeRecord({
            path: '/work/ws-worktrees/ws-deep',
            repositories: [
              {
                repo: '/work/ws/workspaces/group-a/repos/repo-a',
                path: '/work/ws-worktrees/ws-deep/workspaces/group-a/repos/repo-a',
                base: 'main',
                baseOid: '0123456789abcdef',
              },
            ],
          })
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
      projectRepositories: async (target) => {
        if (target === '/work/ws') {
          return {
            projectRoot: '/work/ws',
            repositories: [],
            ignoreRepositories: ['workspaces/group-a/repos/ignored'],
          }
        }
        return null
      },
      env: async () => ({}),
      log: () => undefined,
    })

    // Without explicit repositories, a plain project with empty shallow discovery still returns null.
    expect(await manager.createDefault('/work/ws', { text: 'plain workspace' })).toBeNull()
    expect(createRequests).toHaveLength(0)

    // With explicit repositories, createDefault delegates to git.create with ignoreRepositories.
    const record = await manager.createDefault('/work/ws', {
      text: 'deep repo task',
      repositories: ['workspaces/group-a/repos/repo-a'],
    })
    expect(record).not.toBeNull()
    expect(createRequests).toEqual([
      {
        projectPath: '/work/ws',
        projectRoot: '/work/ws',
        repositories: ['workspaces/group-a/repos/repo-a'],
        projectRepositories: [],
        ignoreRepositories: ['workspaces/group-a/repos/ignored'],
      },
    ])

    // Unregistered folder (projectRepositories returns null) with explicit repositories also delegates.
    const extraRecord = await manager.createDefault('/work/extra-folder', {
      text: 'extra folder deep repo',
      repositories: ['a/b/c/repo'],
    })
    expect(extraRecord).not.toBeNull()
    expect(defaultBaseCalls).toBe(0)
    expect(createRequests[1]).toEqual({
      projectPath: '/work/extra-folder',
      projectRoot: undefined,
      repositories: ['a/b/c/repo'],
      projectRepositories: undefined,
      ignoreRepositories: undefined,
    })
  })

  it('forwards explicit base from createDefault and bypasses the non-Git null shortcut (#7492)', async () => {
    const receivedBases: Array<string | undefined> = []
    let defaultBaseCalls = 0
    const manager = new WorktreeManager({
      git: makeGitStub({
        defaultBase: async () => {
          defaultBaseCalls += 1
          return null
        },
        create: async (request) => {
          receivedBases.push(request.base)
          return makeRecord({ base: request.base ?? 'dev' })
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

    // Without explicit base, a non-Git folder returns null.
    expect(await manager.createDefault('/work/plain', { text: 'no base' })).toBeNull()
    expect(defaultBaseCalls).toBe(1)

    // With explicit base, createDefault delegates directly so git.create validates it.
    const record = await manager.createDefault('/work/repo', {
      text: 'explicit base',
      base: 'release/v1',
    })
    expect(record?.base).toBe('release/v1')
    expect(receivedBases).toEqual(['release/v1'])
    expect(defaultBaseCalls).toBe(1)
  })
})

describe('WorktreeManager setup time limit (#10196)', () => {
  const failing = async (setupMinutes?: SetupMinutes, timedOut = true) => {
    const limits: number[] = []
    const manager = new WorktreeManager({
      git: makeGitStub({
        runSetup: async (_command, options) => {
          limits.push(options.timeoutMs)
          return { exitCode: timedOut ? null : 1, timedOut, tail: 'Resolving packages' }
        },
      }),
      platform: PLATFORM,
      settings: () => ({
        ...DEFAULT_WORKTREE_SETTINGS,
        setup: 'pnpm install',
        ...(setupMinutes === undefined ? {} : { setupMinutes }),
      }),
      root: () => null,
      env: async () => ({}),
      log: () => undefined,
    })
    const state = await manager.prepare('/work/project', makeRecord(), () => undefined)
    return { limits, failure: state.state === 'setup-failed' ? state.failure : null }
  }

  it('stops after 10 minutes when the project names no limit, and says so', async () => {
    expect(await failing()).toEqual({
      limits: [600_000],
      failure: {
        stage: 'setup',
        exitCode: null,
        message: 'Resolving packages',
        timedOut: true,
        minutes: 10,
      },
    })
  })

  it("uses the project's own limit", async () => {
    const { limits, failure } = await failing(60)
    expect(limits).toEqual([3_600_000])
    expect(failure).toMatchObject({ timedOut: true, minutes: 60 })
  })

  it('does not call a command that failed on its own out of time', async () => {
    const { failure } = await failing(30, false)
    expect(failure).toEqual({ stage: 'setup', exitCode: 1, message: 'Resolving packages' })
  })
})
