import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  GitHubReference,
  GitStatus,
  GitTools,
  Issue,
  PullRequest,
  PullRequestStack,
} from '@shared/git'
import { onHost } from '@renderer/lib/host-paths'

// Avoid parsing the multi-megabyte icon bundle transitively pulled in by bootstrap.ts.
vi.mock(
  '@hugeicons/core-free-icons',
  () =>
    new Proxy(
      {},
      {
        get: (_target, prop) => (prop === '__esModule' ? true : prop === 'then' ? undefined : prop),
        has: (_target, prop) => prop !== 'then',
      },
    ),
)

const REMOTE_A = 'a'.repeat(32)
const REMOTE_B = 'b'.repeat(32)

const PR_URL = 'https://github.com/acme/private-repo/pull/42'
const ISSUE_URL = 'https://github.com/acme/private-repo/issues/99'
const PR_REF: GitHubReference = {
  kind: 'pull',
  owner: 'acme',
  repo: 'private-repo',
  number: 42,
  url: PR_URL,
}
const ISSUE_REF: GitHubReference = {
  kind: 'issue',
  owner: 'acme',
  repo: 'private-repo',
  number: 99,
  url: ISSUE_URL,
}

function makePr(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    owner: 'acme',
    repo: 'private-repo',
    number: 42,
    title: 'Fix remote routing',
    url: PR_URL,
    state: 'open',
    head: 'feat/remote',
    base: 'main',
    author: { login: 'octocat', name: 'The Octocat', bot: false },
    createdAt: 1_000,
    updatedAt: 2_000,
    mergedAt: null,
    closedAt: null,
    additions: 10,
    deletions: 2,
    changedFiles: 3,
    review: null,
    mergeable: 'clean',
    checks: { state: 'passing', passed: 2, failed: 0, pending: 0, runs: [] },
    ...overrides,
  }
}

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    owner: 'acme',
    repo: 'private-repo',
    number: 99,
    title: 'Unify gh routing',
    url: ISSUE_URL,
    state: 'open',
    author: { login: 'octocat', name: 'The Octocat', bot: false },
    createdAt: 1_000,
    closedAt: null,
    comments: 4,
    labels: [],
    labelCount: 0,
    closedBy: null,
    ...overrides,
  }
}

function makeTools(state: GitTools['gh']['state'], account: string | null = null): GitTools {
  return {
    git: { found: true, version: '2.47.0' },
    gh: { state, version: state === 'not-installed' ? null : '2.62.0', account },
  }
}

function makeStatus(projectPath: string): GitStatus {
  return {
    projectPath,
    repo: { root: projectPath, gitDir: `${projectPath}/.git` },
    head: { branch: 'feat/remote', oid: '1234567', detached: false },
    defaultBranch: 'main',
    upstream: null,
    base: null,
    remote: null,
    push: null,
    changes: {
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
      insertions: 0,
      deletions: 0,
    },
    commits: [],
    operation: null,
    lastFetchedAt: null,
    updatedAt: 1_000,
    stale: false,
  }
}

interface MockEnv {
  localRequest: ReturnType<typeof vi.fn>
  remoteRequest: ReturnType<typeof vi.fn>
  avatarLoad: ReturnType<typeof vi.fn>
  setVisibility: (state: 'visible' | 'hidden') => void
}

function stubGlobals(): MockEnv {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  })
  let visibilityState: 'visible' | 'hidden' = 'visible'
  vi.stubGlobal('document', {
    get visibilityState() {
      return visibilityState
    },
  })
  const never = new Promise(() => {})
  const localRequest = vi.fn(() => never)
  const remoteRequest = vi.fn(() => never)
  const avatarLoad = vi.fn()
  vi.stubGlobal('window', {
    matchMedia: () => ({ matches: false }),
    kettu: {
      platform: 'darwin',
      client: 'desktop',
      hostPlatform: () => 'darwin',
      agents: {
        request: localRequest,
        onEvent: () => () => {},
        onConnection: () => () => {},
      },
      hosts: {
        request: remoteRequest,
        onChanged: () => () => {},
        onSession: () => () => {},
        status: vi.fn(() => never),
      },
      avatars: {
        load: avatarLoad,
      },
      settings: {
        get: vi.fn(() => never),
        update: vi.fn(() => never),
        onChanged: () => () => {},
      },
      marketplace: {
        setKeys: vi.fn(() => never),
        setAgentEnv: vi.fn(() => never),
      },
      remote: {
        status: vi.fn(() => never),
        onChanged: () => () => {},
      },
      sharing: {
        status: vi.fn(() => never),
        onChanged: () => () => {},
      },
    },
  })
  return {
    localRequest,
    remoteRequest,
    avatarLoad,
    setVisibility: (state) => {
      visibilityState = state
    },
  }
}

async function flushAsync(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve()
}

async function setupGitOnly() {
  vi.resetModules()
  const env = stubGlobals()
  const git = await import('./git')
  return { env, git }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('host-scoped GitHub gh routing in git store (#2699)', () => {
  it('routes loadPullRequest, loadReference (issue), loadAvatar, and loadGitTools to local vs remote host', async () => {
    const { env, git } = await setupGitOnly()
    const localPr = makePr({ title: 'Local PR' })
    const remotePr = makePr({ title: 'Remote Private PR' })
    const localIssue = makeIssue({ title: 'Local Issue' })
    const remoteIssue = makeIssue({ title: 'Remote Issue' })
    const localTools = makeTools('not-installed')
    const remoteTools = makeTools('ready', 'remote-dev')

    env.localRequest.mockImplementation(async (method: string) => {
      if (method === 'git.pullRequest') return localPr
      if (method === 'git.issue') return { kind: 'issue', issue: localIssue }
      if (method === 'git.avatarUrl') return 'https://avatars.githubusercontent.com/u/1'
      if (method === 'git.tools') return localTools
      return undefined
    })
    env.remoteRequest.mockImplementation(async (_hostId: string, method: string) => {
      if (method === 'git.pullRequest') return remotePr
      if (method === 'git.issue') return { kind: 'issue', issue: remoteIssue }
      if (method === 'git.avatarUrl') return 'https://avatars.githubusercontent.com/u/2'
      if (method === 'git.tools') return remoteTools
      return undefined
    })
    env.avatarLoad.mockImplementation(async (url: string) => `data:image/png;base64,${url}`)

    // Pull requests
    expect(await git.loadPullRequest(PR_URL, false, null)).toEqual(localPr)
    expect(await git.loadPullRequest(PR_URL, false, REMOTE_A)).toEqual(remotePr)
    expect(env.localRequest).toHaveBeenCalledWith('git.pullRequest', { url: PR_URL })
    expect(env.remoteRequest).toHaveBeenCalledWith(REMOTE_A, 'git.pullRequest', { url: PR_URL })

    // Issues
    git.loadReference(ISSUE_REF, false, null)
    git.loadReference(ISSUE_REF, false, REMOTE_A)
    await flushAsync()
    expect(git.issueOf(git.useGitStore.getState(), null, ISSUE_URL)).toEqual(localIssue)
    expect(git.issueOf(git.useGitStore.getState(), REMOTE_A, ISSUE_URL)).toEqual(remoteIssue)
    expect(env.localRequest).toHaveBeenCalledWith('git.issue', { url: ISSUE_URL })
    expect(env.remoteRequest).toHaveBeenCalledWith(REMOTE_A, 'git.issue', { url: ISSUE_URL })

    // Avatars
    git.loadAvatar('octocat', null)
    git.loadAvatar('octocat', REMOTE_A)
    await flushAsync()
    expect(git.avatarOf(git.useGitStore.getState(), null, 'octocat')).toBe(
      'data:image/png;base64,https://avatars.githubusercontent.com/u/1',
    )
    expect(git.avatarOf(git.useGitStore.getState(), REMOTE_A, 'octocat')).toBe(
      'data:image/png;base64,https://avatars.githubusercontent.com/u/2',
    )
    expect(env.localRequest).toHaveBeenCalledWith('git.avatarUrl', { login: 'octocat' })
    expect(env.remoteRequest).toHaveBeenCalledWith(REMOTE_A, 'git.avatarUrl', { login: 'octocat' })

    // Git tools
    await Promise.all([git.loadGitTools(null), git.loadGitTools(REMOTE_A)])
    const state = git.useGitStore.getState()
    expect(git.ghStateOf(state, null)).toBe('not-installed')
    expect(git.ghStateOf(state, REMOTE_A)).toBe('ready')
    expect(git.gitToolsOf(state, REMOTE_A)?.gh.account).toBe('remote-dev')
    expect(env.localRequest).toHaveBeenCalledWith('git.tools', undefined)
    expect(env.remoteRequest).toHaveBeenCalledWith(REMOTE_A, 'git.tools', undefined)
  })

  it('isolates reference errors, PR caches, and issue-to-PR aliases across hosts', async () => {
    const { env, git } = await setupGitOnly()
    const remoteAPr = makePr({ title: 'Secret PR on A', state: 'merged', mergedAt: 3_000 })
    const remoteBPr = makePr({ title: 'Open PR on B', state: 'open' })

    env.localRequest.mockImplementation(async (method: string) => {
      if (method === 'git.pullRequest') throw new Error('gh not installed')
      if (method === 'git.issue') throw new Error('HTTP 404')
      if (method === 'git.tools') return makeTools('not-installed')
      return undefined
    })
    env.remoteRequest.mockImplementation(async (hostId: string, method: string) => {
      if (method === 'git.pullRequest') {
        return hostId === REMOTE_A ? remoteAPr : remoteBPr
      }
      if (method === 'git.issue') {
        if (hostId === REMOTE_A) {
          return { kind: 'pull', pullRequest: makePr({ url: PR_URL, title: 'Aliased PR on A' }) }
        }
        return { kind: 'issue', issue: makeIssue({ title: 'Plain issue on B' }) }
      }
      if (method === 'git.tools') return makeTools('ready')
      return undefined
    })

    // Local failure does not block or pollute remote hosts for the same URL.
    expect(await git.loadPullRequest(PR_URL, false, null)).toBeNull()
    expect(await git.loadPullRequest(PR_URL, false, REMOTE_A)).toEqual(remoteAPr)
    expect(await git.loadPullRequest(PR_URL, false, REMOTE_B)).toEqual(remoteBPr)

    const s1 = git.useGitStore.getState()
    expect(git.pullRequestOf(s1, null, PR_URL)).toBeUndefined()
    expect(git.referenceErrorOf(s1, null, PR_URL)).toBe('gh not installed')
    expect(git.pullRequestOf(s1, REMOTE_A, PR_URL)?.title).toBe('Secret PR on A')
    expect(git.referenceErrorOf(s1, REMOTE_A, PR_URL)).toBeNull()
    expect(git.pullRequestOf(s1, REMOTE_B, PR_URL)?.title).toBe('Open PR on B')
    expect(git.isReferenceSettled(s1, PR_REF, REMOTE_A)).toBe(true)
    expect(git.isReferenceSettled(s1, PR_REF, REMOTE_B)).toBe(false)

    // Same issue URL resolves to a PR alias on REMOTE_A and an issue on REMOTE_B.
    await Promise.all([
      git.retryReference(ISSUE_REF, REMOTE_A),
      git.retryReference(ISSUE_REF, REMOTE_B),
    ])
    const s2 = git.useGitStore.getState()
    expect(git.pullRequestOf(s2, REMOTE_A, ISSUE_URL)?.title).toBe('Aliased PR on A')
    expect(git.issueOf(s2, REMOTE_A, ISSUE_URL)).toBeUndefined()
    expect(git.pullRequestOf(s2, REMOTE_B, ISSUE_URL)).toBeUndefined()
    expect(git.issueOf(s2, REMOTE_B, ISSUE_URL)?.title).toBe('Plain issue on B')
  })

  it('routes git.watchReferences per host and cleans up watches on host switch, visibility change, failure, and reconnect', async () => {
    vi.useFakeTimers()
    const { env, git } = await setupGitOnly()
    env.localRequest.mockResolvedValue(undefined)
    env.remoteRequest.mockResolvedValue(undefined)

    const localUrl = 'https://github.com/local/repo/pull/1'
    const remoteAUrl = 'https://github.com/remote-a/repo/pull/2'
    const remoteBUrl = 'https://github.com/remote-b/repo/pull/3'

    // Watch a remote-A reference while viewing a remote session.
    const releaseA = git.watchReference(remoteAUrl, REMOTE_A)
    await vi.advanceTimersByTimeAsync(300)
    expect(env.localRequest).not.toHaveBeenCalled()
    expect(env.remoteRequest).toHaveBeenCalledTimes(1)
    expect(env.remoteRequest).toHaveBeenLastCalledWith(REMOTE_A, 'git.watchReferences', {
      urls: [remoteAUrl],
    })

    // Switch from remote-A session to a local + remote-B session:
    // 短暂释放后先进入退订宽限期，不立即发空列表以防滚动/重排引起 1->0->1 震荡；宽限期结束后才真正退订 remote-A。
    releaseA()
    // Calling release twice is a no-op and never underflows counts.
    releaseA()
    const releaseLocal = git.watchReference(localUrl, null)
    const releaseB = git.watchReference(remoteBUrl, REMOTE_B)
    await vi.advanceTimersByTimeAsync(300)

    expect(env.localRequest).toHaveBeenCalledWith('git.watchReferences', { urls: [localUrl] })
    expect(env.remoteRequest).toHaveBeenCalledWith(REMOTE_B, 'git.watchReferences', {
      urls: [remoteBUrl],
    })
    expect(env.remoteRequest).not.toHaveBeenCalledWith(REMOTE_A, 'git.watchReferences', {
      urls: [],
    })
    await vi.advanceTimersByTimeAsync(5_300)
    expect(env.remoteRequest).toHaveBeenCalledWith(REMOTE_A, 'git.watchReferences', { urls: [] })

    // Window hidden pauses watches on all active hosts; visible resumes them.
    env.localRequest.mockClear()
    env.remoteRequest.mockClear()
    env.setVisibility('hidden')
    git.syncReferences(true)
    expect(env.localRequest).toHaveBeenCalledWith('git.watchReferences', { urls: [] })
    expect(env.remoteRequest).toHaveBeenCalledWith(REMOTE_B, 'git.watchReferences', { urls: [] })

    env.localRequest.mockClear()
    env.remoteRequest.mockClear()
    env.setVisibility('visible')
    git.syncReferences(true)
    expect(env.localRequest).toHaveBeenCalledWith('git.watchReferences', { urls: [localUrl] })
    expect(env.remoteRequest).toHaveBeenCalledWith(REMOTE_B, 'git.watchReferences', {
      urls: [remoteBUrl],
    })

    // Remote disconnect clears sent tracking; reconnect re-subscribes only that host.
    env.localRequest.mockClear()
    env.remoteRequest.mockClear()
    git.gitHostClosed(REMOTE_B)
    git.rewatchGit(REMOTE_B)
    expect(env.localRequest).not.toHaveBeenCalled()
    expect(env.remoteRequest).toHaveBeenCalledWith(REMOTE_B, 'git.watchReferences', {
      urls: [remoteBUrl],
    })

    // If sending watchReferences fails (e.g. host briefly offline), a later sync retries it.
    env.remoteRequest.mockClear()
    env.remoteRequest.mockRejectedValueOnce(new Error('host offline'))
    git.syncReferences(true, REMOTE_B)
    await flushAsync()
    env.remoteRequest.mockResolvedValue(undefined)
    git.syncReferences(false, REMOTE_B)
    expect(env.remoteRequest).toHaveBeenCalledTimes(2)
    expect(env.remoteRequest).toHaveBeenLastCalledWith(REMOTE_B, 'git.watchReferences', {
      urls: [remoteBUrl],
    })

    // Default watcher + elevated board watcher sends boardUrls; releasing board watcher reverts to default only.
    const releaseSharedDefault = git.watchReference(remoteBUrl, REMOTE_B)
    const releaseSharedBoard = git.watchReference(remoteBUrl, REMOTE_B, 'board')
    await vi.advanceTimersByTimeAsync(300)
    expect(env.remoteRequest).toHaveBeenLastCalledWith(REMOTE_B, 'git.watchReferences', {
      urls: [remoteBUrl],
      boardUrls: [remoteBUrl],
    })
    releaseSharedBoard()
    await vi.advanceTimersByTimeAsync(300)
    expect(env.remoteRequest).toHaveBeenLastCalledWith(REMOTE_B, 'git.watchReferences', {
      urls: [remoteBUrl],
    })
    releaseSharedDefault()

    // 宽限期内重新 watch 同一 URL 应吸收抖动，不产生 <0 items> -> <1 items> 震荡。
    env.localRequest.mockClear()
    env.remoteRequest.mockClear()
    releaseLocal()
    await vi.advanceTimersByTimeAsync(1_000)
    const releaseLocalAgain = git.watchReference(localUrl, null)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(env.localRequest).not.toHaveBeenCalledWith('git.watchReferences', { urls: [] })

    releaseLocalAgain()
    releaseB()
    await vi.advanceTimersByTimeAsync(5_300)
    expect(env.localRequest).toHaveBeenCalledWith('git.watchReferences', { urls: [] })
    expect(env.remoteRequest).toHaveBeenCalledWith(REMOTE_B, 'git.watchReferences', { urls: [] })
  })

  it('scopes bootstrap git.tools/git.reference events, HostScope tools, refreshGitProject, createPullRequest, and forgetHostGit', async () => {
    vi.resetModules()
    const env = stubGlobals()
    const git = await import('./git')
    const hostScope = await import('./host-scope')
    const bootstrap = await import('@renderer/app/bootstrap')
    const never = new Promise(() => {})

    env.localRequest.mockImplementation((method: string) => {
      if (method === 'git.tools') return Promise.resolve(makeTools('not-installed'))
      return never
    })
    env.remoteRequest.mockImplementation((_hostId: string, method: string, params?: unknown) => {
      if (method === 'git.tools') return Promise.resolve(makeTools('ready', 'remote-user'))
      if (method === 'git.status') {
        const projectPath = (params as { projectPath: string }).projectPath
        return Promise.resolve(makeStatus(projectPath))
      }
      if (method === 'git.currentPullRequest') return Promise.resolve(null)
      if (method === 'git.createPullRequest') {
        return Promise.resolve(makePr({ title: 'Created on remote' }))
      }
      return never
    })

    // Local tools loaded as not-installed; refreshing a remote project still loads remote tools.
    await git.loadGitTools(null)
    const remoteProject = onHost(REMOTE_A, '/work/repo')
    git.refreshGitProject(remoteProject)
    await flushAsync()
    expect(git.ghStateOf(git.useGitStore.getState(), REMOTE_A)).toBe('ready')
    expect(git.ghStateOf(git.useGitStore.getState(), null)).toBe('not-installed')

    // HostScope.useGitStore reads the same per-host state in useGitStore.
    expect(hostScope.LOCAL_SCOPE.useGitStore.getState().tools?.gh.state).toBe('not-installed')
    expect(hostScope.hostScope(REMOTE_A).useGitStore.getState().tools?.gh.state).toBe('ready')

    // Remote push events update only that host's slice.
    const updatedPr = makePr({ title: 'Pushed from remote', state: 'merged', mergedAt: 5_000 })
    bootstrap.onHostEvent(
      { type: 'git.reference', url: PR_URL, found: { kind: 'pull', pullRequest: updatedPr } },
      REMOTE_A,
    )
    bootstrap.onHostEvent({ type: 'git.tools', tools: makeTools('signed-out') }, REMOTE_A)

    const afterEvents = git.useGitStore.getState()
    expect(git.pullRequestOf(afterEvents, REMOTE_A, PR_URL)?.title).toBe('Pushed from remote')
    expect(git.pullRequestOf(afterEvents, null, PR_URL)).toBeUndefined()
    expect(git.ghStateOf(afterEvents, REMOTE_A)).toBe('signed-out')
    expect(hostScope.hostScope(REMOTE_A).useGitStore.getState().tools?.gh.state).toBe('signed-out')
    expect(git.ghStateOf(afterEvents, null)).toBe('not-installed')

    // createPullRequest caches the PR under the project's host.
    await git.createPullRequest(remoteProject, {
      title: 'Created on remote',
      body: '',
      base: 'main',
      draft: false,
    })
    expect(git.pullRequestOf(git.useGitStore.getState(), REMOTE_A, PR_URL)?.title).toBe(
      'Created on remote',
    )
    expect(git.pullRequestOf(git.useGitStore.getState(), null, PR_URL)).toBeUndefined()

    // Forgetting a removed host clears only its cached slice.
    git.forgetHostGit(REMOTE_A)
    const afterForget = git.useGitStore.getState()
    expect(git.pullRequestOf(afterForget, REMOTE_A, PR_URL)).toBeUndefined()
    expect(git.ghStateOf(afterForget, REMOTE_A)).toBeNull()
    expect(git.ghStateOf(afterForget, null)).toBe('not-installed')
  }, 15_000)

  it('loads, isolates, settles, retries, and gracefully degrades GitHub stacks per host (#2844)', async () => {
    const { env, git } = await setupGitOnly()
    const STACK_URL = 'https://github.com/acme/private-repo/stacks/7'
    const STACK_REF: GitHubReference = {
      kind: 'stack',
      owner: 'acme',
      repo: 'private-repo',
      number: 7,
      url: STACK_URL,
    }
    const openStack: PullRequestStack = {
      url: STACK_URL,
      owner: 'acme',
      repo: 'private-repo',
      number: 7,
      title: 'Auth stack',
      state: 'open',
      base: 'main',
      createdAt: 1_000,
      updatedAt: 2_000,
      pullRequests: [
        {
          number: 11,
          url: 'https://github.com/acme/private-repo/pull/11',
          state: 'open',
          head: 'feat/auth-1',
          title: null,
        },
      ],
    }

    env.localRequest.mockImplementation(async (method: string) => {
      if (method === 'git.stack') throw new Error('Unknown method: git.stack')
      if (method === 'git.tools') return makeTools('ready', 'local-dev')
      return undefined
    })
    env.remoteRequest.mockImplementation(
      async (hostId: string, method: string, params?: unknown) => {
        if (method === 'git.stack') {
          if (hostId === REMOTE_A) return { kind: 'stack', stack: openStack }
          const fresh = (params as { fresh?: boolean } | undefined)?.fresh
          return fresh
            ? { kind: 'stack', stack: { ...openStack, state: 'closed' } }
            : { kind: 'unavailable', reason: 'not-found' }
        }
        if (method === 'git.tools') return makeTools('ready', 'remote-dev')
        return undefined
      },
    )

    // Local RPC error degrades cleanly to stackUnavailable without populating referenceErrors.
    git.loadReference(STACK_REF, false, null)
    git.loadReference(STACK_REF, false, REMOTE_A)
    git.loadReference(STACK_REF, false, REMOTE_B)
    await flushAsync()

    const s1 = git.useGitStore.getState()
    expect(git.stackOf(s1, null, STACK_URL)).toBeUndefined()
    expect(git.stackUnavailableOf(s1, null, STACK_URL)).toBe('unavailable')
    expect(git.referenceErrorOf(s1, null, STACK_URL)).toBeNull()

    expect(git.stackOf(s1, REMOTE_A, STACK_URL)).toEqual(openStack)
    expect(git.isReferenceSettled(s1, STACK_REF, REMOTE_A)).toBe(false)

    expect(git.stackOf(s1, REMOTE_B, STACK_URL)).toBeUndefined()
    expect(git.stackUnavailableOf(s1, REMOTE_B, STACK_URL)).toBe('not-found')
    expect(git.isReferenceSettled(s1, STACK_REF, REMOTE_B)).toBe(true)

    // Explicit retry sends fresh: true and updates cached stack state.
    await git.retryReference(STACK_REF, REMOTE_B)
    const s2 = git.useGitStore.getState()
    expect(env.remoteRequest).toHaveBeenLastCalledWith(REMOTE_B, 'git.stack', {
      url: STACK_URL,
      fresh: true,
    })
    expect(git.stackOf(s2, REMOTE_B, STACK_URL)?.state).toBe('closed')
    expect(git.stackUnavailableOf(s2, REMOTE_B, STACK_URL)).toBeNull()
    expect(git.isReferenceSettled(s2, STACK_REF, REMOTE_B)).toBe(true)

    // Signing in to gh clears prior auth-related stack fallbacks.
    git.receiveReference(STACK_URL, { kind: 'unavailable', reason: 'gh-signed-out' }, REMOTE_A)
    git.receiveGitTools(REMOTE_A, makeTools('ready', 'remote-dev'))
    expect(git.stackUnavailableOf(git.useGitStore.getState(), REMOTE_A, STACK_URL)).toBeNull()
  })

  it('打开或切换仓库时不自动触发 git.commitMessage，且清理陈旧提交框报错', async () => {
    const env = stubGlobals()
    const git = await import('./git')

    const ownerProject = '/workspace/monorepo'
    const repoA = '/workspace/monorepo/packages/a'
    const repoB = '/workspace/monorepo/packages/b'

    env.localRequest.mockImplementation(async (method: string) => {
      if (method === 'git.status') return makeStatus(repoB)
      if (method === 'git.currentPullRequest') return null
      if (method === 'git.tools') return makeTools('ready')
      return undefined
    })

    // 预置上次残留的生成报错以及用户已手写的草稿内容。
    git.updateCommitBox(repoA, {
      message: 'chore: keep user draft A',
      edited: true,
      problem: 'stale error from previous attempt A',
    })
    git.updateCommitBox(repoB, {
      message: 'chore: keep user draft B',
      edited: true,
      problem: 'stale error from previous attempt B',
    })

    // 打开面板时仅清理陈旧报错，不发起 git.commitMessage。
    git.clearCommitBoxProblem(repoA)
    expect(git.useGitStore.getState().box[repoA]).toMatchObject({
      message: 'chore: keep user draft A',
      edited: true,
      problem: null,
      writing: false,
    })

    // 重新给 repoA 写入报错后，从 repoA 切换到 repoB：两边残留错误均应清零，且绝不自动调用 git.commitMessage。
    git.updateCommitBox(repoA, { problem: 'stale error A again' })
    git.useGitStore.setState({ selectedRepo: { [ownerProject]: repoA } })
    git.selectProjectRepository(ownerProject, repoB)
    await flushAsync()

    const state = git.useGitStore.getState()
    expect(state.selectedRepo[ownerProject]).toBe(repoB)
    expect(state.box[repoA]?.problem).toBeNull()
    expect(state.box[repoB]?.problem).toBeNull()
    expect(state.box[repoB]?.message).toBe('chore: keep user draft B')
    expect(env.localRequest.mock.calls.map(([method]) => method)).not.toContain('git.commitMessage')

    // 用户手动编辑提交信息时也会同步清除旧报错。
    git.updateCommitBox(repoB, { problem: 'previous commit failure' })
    git.editCommitBoxMessage(repoB, 'fix: manual message')
    expect(git.useGitStore.getState().box[repoB]).toMatchObject({
      message: 'fix: manual message',
      edited: true,
      problem: null,
    })
  })

  it('仅在显式调用 generateCommitMessage 时发起生成，并正确处理成功、失败、卸载与防重入', async () => {
    const env = stubGlobals()
    const git = await import('./git')
    const repo = '/workspace/app'

    let resolveCommitMessage!: (value: string) => void
    env.localRequest.mockImplementation((method: string) => {
      if (method === 'git.changes') {
        return Promise.resolve([{ path: 'src/index.ts', status: 'modified' }])
      }
      if (method === 'git.commitMessage') {
        return new Promise<string>((resolve) => {
          resolveCommitMessage = resolve
        })
      }
      return Promise.resolve(null)
    })

    // 显式触发生成，且进行中重复调用会被防重入忽略。
    const first = git.generateCommitMessage(repo, ['src/index.ts', 'src/gone.ts'])
    const duplicate = await git.generateCommitMessage(repo, ['src/index.ts'])
    expect(duplicate).toBe(false)
    expect(git.useGitStore.getState().box[repo]?.writing).toBe(true)

    await flushAsync()
    expect(env.localRequest).toHaveBeenCalledWith('git.commitMessage', {
      projectPath: repo,
      paths: ['src/index.ts'],
    })

    resolveCommitMessage('feat: generated commit message')
    expect(await first).toBe(true)
    expect(git.useGitStore.getState().box[repo]).toMatchObject({
      message: 'feat: generated commit message',
      edited: false,
      writing: false,
      problem: null,
    })

    // 面板可见时生成失败会记录清晰错误；面板已卸载时失败不残留到下次打开。
    env.localRequest.mockImplementation(async (method: string) => {
      if (method === 'git.changes') {
        return [{ path: 'src/index.ts', status: 'modified' }]
      }
      if (method === 'git.commitMessage') {
        throw new Error('clear unsupported agent explanation')
      }
      return null
    })

    expect(await git.generateCommitMessage(repo, ['src/index.ts'], { isVisible: () => true })).toBe(
      false,
    )
    expect(git.useGitStore.getState().box[repo]).toMatchObject({
      writing: false,
      problem: 'clear unsupported agent explanation',
    })

    expect(
      await git.generateCommitMessage(repo, ['src/index.ts'], { isVisible: () => false }),
    ).toBe(false)
    expect(git.useGitStore.getState().box[repo]).toMatchObject({
      writing: false,
      problem: null,
    })

    // 若勾选文件已无工作区变更，则跳过 git.commitMessage 请求。
    env.localRequest.mockClear()
    env.localRequest.mockImplementation(async (method: string) => {
      if (method === 'git.changes') return []
      return null
    })
    expect(await git.generateCommitMessage(repo, ['src/index.ts'])).toBe(false)
    expect(env.localRequest.mock.calls.map(([method]) => method)).toEqual(['git.changes'])
  })

  it('精准分类并记录 GitHub 引用错误类型：not-found 视为已稳定，gh 恢复就绪时仅清理认证类失败 (#4366)', async () => {
    const { env, git } = await setupGitOnly()
    const { PortRequestError } = await import('@shared/port-rpc')

    const missingRef: GitHubReference = {
      kind: 'issue',
      owner: 'acme',
      repo: 'private-repo',
      number: 4,
      url: 'https://github.com/acme/private-repo/issues/4',
    }
    const authRef: GitHubReference = {
      kind: 'issue',
      owner: 'acme',
      repo: 'private-repo',
      number: 5,
      url: 'https://github.com/acme/private-repo/issues/5',
    }
    const networkRef: GitHubReference = {
      kind: 'pull',
      owner: 'acme',
      repo: 'private-repo',
      number: 6,
      url: 'https://github.com/acme/private-repo/pull/6',
    }
    const legacyNotFoundRef: GitHubReference = {
      kind: 'issue',
      owner: 'acme',
      repo: 'private-repo',
      number: 7,
      url: 'https://github.com/acme/private-repo/issues/7',
    }

    env.localRequest.mockImplementation(async (method: string, params?: unknown) => {
      const url = (params as { url?: string } | undefined)?.url
      if (method === 'git.issue' && url === missingRef.url) {
        throw new PortRequestError({
          code: 'not_found',
          message: '#4 was not found in this repository',
          data: { reason: 'not-found' },
        })
      }
      if (method === 'git.issue' && url === authRef.url) {
        throw new PortRequestError({
          code: 'auth_required',
          message: 'The GitHub CLI is not signed in',
          data: { reason: 'gh-signed-out' },
        })
      }
      if (method === 'git.pullRequest' && url === networkRef.url) {
        throw new PortRequestError({
          code: 'unavailable',
          message: 'Post "https://api.github.com/graphql": EOF',
          data: { reason: 'network' },
        })
      }
      if (method === 'git.issue' && url === legacyNotFoundRef.url) {
        // 兼容未升级的旧版远端 host：仅返回 git_error + 原始 GraphQL 错误文本。
        throw new PortRequestError({
          code: 'git_error',
          message: 'gh: Could not resolve to an issue or pull request with the number of 7.',
        })
      }
      if (method === 'git.tools') return makeTools('ready', 'octocat')
      return undefined
    })

    git.loadReference(missingRef, false, null)
    git.loadReference(authRef, false, null)
    git.loadReference(networkRef, false, null)
    git.loadReference(legacyNotFoundRef, false, null)
    await flushAsync()

    const s1 = git.useGitStore.getState()
    expect(git.referenceErrorKindOf(s1, null, missingRef.url)).toBe('not-found')
    expect(git.referenceErrorKindOf(s1, null, authRef.url)).toBe('gh-signed-out')
    expect(git.referenceErrorKindOf(s1, null, networkRef.url)).toBe('network')
    expect(git.referenceErrorKindOf(s1, null, legacyNotFoundRef.url)).toBe('not-found')

    // not-found 视为已稳定，停止后台无效轮询；网络/认证失败则保持未稳定以便恢复后刷新。
    expect(git.isReferenceSettled(s1, missingRef, null)).toBe(true)
    expect(git.isReferenceSettled(s1, legacyNotFoundRef, null)).toBe(true)
    expect(git.isReferenceSettled(s1, authRef, null)).toBe(false)
    expect(git.isReferenceSettled(s1, networkRef, null)).toBe(false)

    // gh 恢复就绪时仅清理 gh-signed-out / gh-missing 失败记录，保留 not-found 与 network。
    git.receiveGitTools(null, makeTools('ready', 'octocat'))
    const s2 = git.useGitStore.getState()
    expect(git.referenceErrorKindOf(s2, null, authRef.url)).toBeNull()
    expect(git.referenceErrorOf(s2, null, authRef.url)).toBeNull()
    expect(git.referenceErrorKindOf(s2, null, missingRef.url)).toBe('not-found')
    expect(git.referenceErrorKindOf(s2, null, networkRef.url)).toBe('network')
  })

  it('refreshAllProjectRepositories 并发刷新全部仓库、防重入、保留新鲜状态且不污染未监听仓库 (#4601)', async () => {
    const { env, git } = await setupGitOnly()
    const summaryKey = '/workspace'
    const repoWatched = '/workspace/kettu'
    const repoUnwatched = '/workspace/relay'
    const repoNoRemote = '/workspace/local-only'
    const repoBusy = '/workspace/busy-repo'
    const repoFail = '/workspace/broken'

    // 预置 watched 仓库已有 status、busy 仓库正在执行 pull、local-only 仓库无 remote。
    git.useGitStore.setState({
      status: {
        [repoWatched]: {
          ...makeStatus(repoWatched),
          remote: {
            name: 'origin',
            url: 'https://github.com/acme/kettu.git',
            github: { owner: 'acme', repo: 'kettu' },
          },
        },
        [repoNoRemote]: makeStatus(repoNoRemote),
      },
      running: {
        [repoBusy]: { kind: 'pull', startedAt: 100 },
      },
      repositories: {
        [summaryKey]: [
          {
            root: repoWatched,
            name: 'kettu',
            source: 'discovered',
            branch: 'dev',
            upstream: 'origin/dev',
            ahead: 0,
            behind: 0,
            changed: 0,
            github: { owner: 'acme', repo: 'kettu' },
          },
          {
            root: repoUnwatched,
            name: 'relay',
            source: 'discovered',
            branch: 'main',
            upstream: 'origin/main',
            ahead: 0,
            behind: 0,
            changed: 0,
            github: { owner: 'acme', repo: 'relay' },
          },
        ],
      },
    })

    let releaseUnwatchedFetch!: () => void
    const unwatchedGate = new Promise<void>((resolve) => {
      releaseUnwatchedFetch = resolve
    })
    const fetchOrder: string[] = []

    env.localRequest.mockImplementation(async (method: string, params?: unknown) => {
      if (method === 'git.fetch') {
        const projectPath = (params as { projectPath: string }).projectPath
        fetchOrder.push(projectPath)
        if (projectPath === repoWatched) {
          return {
            log: '',
            status: {
              ...makeStatus(repoWatched),
              head: { branch: 'dev', oid: 'aaaaaaa', detached: false },
              upstream: { name: 'origin/dev', ahead: 1, behind: 2 },
              remote: {
                name: 'origin',
                url: 'https://github.com/acme/kettu.git',
                github: { owner: 'acme', repo: 'kettu' },
              },
              changes: {
                staged: 1,
                unstaged: 0,
                untracked: 0,
                conflicted: 0,
                insertions: 3,
                deletions: 1,
              },
            },
          }
        }
        if (projectPath === repoUnwatched) {
          await unwatchedGate
          return {
            log: '',
            status: {
              ...makeStatus(repoUnwatched),
              head: { branch: 'main', oid: 'bbbbbbb', detached: false },
              upstream: { name: 'origin/main', ahead: 0, behind: 3 },
              remote: {
                name: 'origin',
                url: 'https://github.com/acme/relay.git',
                github: { owner: 'acme', repo: 'relay' },
              },
            },
          }
        }
        if (projectPath === repoFail) {
          throw new Error('fatal: unable to access remote')
        }
      }
      if (method === 'git.repositories') {
        // 故意模拟旧版远端主机 5 秒缓存返回陈旧 behind: 0，验证前端仍以新鲜 fetch 结果兜底覆盖。
        return [
          {
            root: repoWatched,
            name: 'kettu',
            source: 'discovered',
            branch: 'dev',
            upstream: 'origin/dev',
            ahead: 0,
            behind: 0,
            changed: 0,
            github: { owner: 'acme', repo: 'kettu' },
          },
          {
            root: repoUnwatched,
            name: 'relay',
            source: 'discovered',
            branch: 'main',
            upstream: 'origin/main',
            ahead: 0,
            behind: 0,
            changed: 0,
            github: { owner: 'acme', repo: 'relay' },
          },
        ]
      }
      return undefined
    })

    // 同时发起两次刷新（包含重复路径）：应去重并复用同一轮 in-flight Promise。
    const p1 = git.refreshAllProjectRepositories(summaryKey, [
      repoWatched,
      repoUnwatched,
      repoWatched,
      repoNoRemote,
      repoBusy,
      repoFail,
    ])
    const p2 = git.refreshAllProjectRepositories(summaryKey, [repoWatched, repoUnwatched])
    expect(p2).toBe(p1)
    expect(git.useGitStore.getState().refreshingAllRepos[summaryKey]).toBe(true)

    await flushAsync()
    expect(git.useGitStore.getState().running[repoUnwatched]?.kind).toBe('fetch')

    releaseUnwatchedFetch()
    const result = await p1

    expect(result).toEqual({
      total: 5,
      fetched: 2,
      skipped: 2,
      failed: 1,
      behindRepos: 2,
      behindCommits: 5,
    })
    // 无 remote 与 busy 仓库均未发起无效 git.fetch
    expect(fetchOrder.sort()).toEqual([repoFail, repoUnwatched, repoWatched].sort())

    const after = git.useGitStore.getState()
    expect(after.refreshingAllRepos[summaryKey]).toBeUndefined()
    expect(after.running[repoWatched]).toBeUndefined()
    expect(after.running[repoUnwatched]).toBeUndefined()
    // busy 仓库的原有 pull 状态不受干扰
    expect(after.running[repoBusy]?.kind).toBe('pull')
    // 失败仓库记录了错误，供用户查看日志
    expect(after.failed[repoFail]).toMatchObject({
      kind: 'fetch',
      log: 'fatal: unable to access remote',
    })
    // 已存在的 watched 仓库同步更新了 live status
    expect(after.status[repoWatched]?.upstream?.behind).toBe(2)
    // 未 watch 的子仓库不写入孤儿 status，仅通过 repositories 摘要反映最新 behind: 3
    expect(after.status[repoUnwatched]).toBeUndefined()
    expect(after.repositories[summaryKey]).toEqual([
      expect.objectContaining({ root: repoWatched, ahead: 1, behind: 2, changed: 1 }),
      expect.objectContaining({ root: repoUnwatched, ahead: 0, behind: 3, changed: 0 }),
    ])
  })

  it('refreshAllProjectRepositories 遇到无 remote 报错时静默跳过而不污染 failed', async () => {
    const { env, git } = await setupGitOnly()
    const summaryKey = '/workspace'
    const repoLocal = '/workspace/no-remote'

    env.localRequest.mockImplementation(async (method: string) => {
      if (method === 'git.fetch') {
        throw new Error('fatal: No remote repository specified.')
      }
      if (method === 'git.repositories') {
        return [
          {
            root: repoLocal,
            name: 'no-remote',
            source: 'discovered',
            branch: 'main',
            upstream: null,
            ahead: 0,
            behind: 0,
            changed: 0,
            github: null,
          },
        ]
      }
      return undefined
    })

    const result = await git.refreshAllProjectRepositories(summaryKey, [repoLocal])
    expect(result).toEqual({
      total: 1,
      fetched: 0,
      skipped: 1,
      failed: 0,
      behindRepos: 0,
      behindCommits: 0,
    })
    expect(git.useGitStore.getState().failed[repoLocal]).toBeUndefined()
  })
})
