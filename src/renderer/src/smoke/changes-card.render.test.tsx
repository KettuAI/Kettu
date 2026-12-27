import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { ChangedFile, GitStatus } from '@shared/git'
import type { ToolEntry } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { clearChangesCache } from '@renderer/features/git/use-git-data'
import { ChangesCard } from '@renderer/features/session/entries/changes-card'
import { useGitStore } from '@renderer/stores/git'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { useViewStore } from '@renderer/stores/view'
import { seedStores, settle } from './fixtures'

const REPO = '/Users/me/code/app'
const NON_GIT = '/Users/me/code/notes'
const REMOTE_HOST = '0123456789abcdef0123456789abcdef'
const REMOTE_REPO = `kettu-host:${REMOTE_HOST}:/home/dev/repo`

let changesResponse: ChangedFile[] = []

Object.assign(window.kettu, {
  agents: {
    request: (method: string) => {
      if (method === 'git.changes') return Promise.resolve(changesResponse)
      return new Promise(() => {})
    },
    onEvent: () => () => {},
    onConnection: () => () => {},
  },
})

function makeGitStatus(
  projectPath: string,
  repoRoot: string | null,
  overrides: Partial<GitStatus['changes']> = {},
  updatedAt = 1,
): GitStatus {
  return {
    projectPath,
    repo: repoRoot ? { root: repoRoot, gitDir: `${repoRoot}/.git` } : null,
    head: {
      branch: repoRoot ? 'feat/demo' : null,
      oid: repoRoot ? 'a'.repeat(40) : null,
      detached: false,
    },
    upstream: null,
    base: null,
    changes: {
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
      insertions: 0,
      deletions: 0,
      ...overrides,
    },
    operation: null,
    commits: [],
    remote: null,
    defaultBranch: 'main',
    push: { kind: 'noRemote' },
    lastFetchedAt: null,
    updatedAt,
    stale: false,
  }
}

function seedTurnSession(
  sessionId: string,
  projectPath: string,
  diffs: { path: string; oldText: string | null; newText: string }[],
  options?: { botWork?: boolean },
): string[] {
  const toolEntry: ToolEntry = {
    id: 't:1',
    kind: 'tool',
    title: 'Edit',
    toolKind: 'edit',
    status: 'completed',
    content: diffs.map((d) => ({ type: 'diff', oldStart: 1, newStart: 1, ...d })),
    locations: diffs.map((d) => ({ path: d.path })),
    permission: null,
    permissionResult: null,
  }
  const replica = {
    status: 'ready',
    error: null,
    older: null,
    loadingOlder: false,
    olderFailure: null,
    gap: null,
    plan: null,
    state: {
      order: [toolEntry.id],
      byId: { [toolEntry.id]: toolEntry },
      session: {
        id: sessionId,
        agentId: 'claude-code',
        title: 'Turn changes test',
        projectPath,
        status: 'idle',
        origin: options?.botWork ? 'bot_work' : 'user',
        parentId: null,
        commands: [],
        config: [],
        queue: [],
        turnStartedAt: null,
      },
    },
  }
  useThreadsStore.setState((s) => ({
    replicas: { ...s.replicas, [sessionId]: replica } as typeof s.replicas,
  }))
  useSessionsStore.setState((s) => ({
    byId: {
      ...s.byId,
      [sessionId]: {
        ...s.byId['s-demo']!,
        id: sessionId,
        projectPath,
        ...(options?.botWork
          ? { origin: 'bot_work' as const, bot: { botId: 'bot-1', role: 'work' as const } }
          : { origin: 'user' as const, bot: undefined }),
      },
    },
  }))
  return ['t:1']
}

beforeEach(() => {
  seedStores()
  clearChangesCache()
  changesResponse = []
  useGitStore.setState({ status: {}, currentPr: {}, commitAsk: {}, repositories: {} })
  useViewStore.setState({ main: { kind: 'session', sessionId: 's-turn' } })
})

afterEach(() => {
  cleanup()
  clearChangesCache()
})

it('hides commit and undo on a committed turn while keeping read-only recorded diff review (#11353)', async () => {
  const toolIds = seedTurnSession('s-clean', REPO, [
    { path: `${REPO}/a.ts`, oldText: 'const a = 1\n', newText: 'const a = 2\n' },
    { path: `${REPO}/b.ts`, oldText: 'const b = 1\n', newText: 'const b = 2\n' },
  ])
  useGitStore.setState({
    status: { [REPO]: makeGitStatus(REPO, REPO, { staged: 0, unstaged: 0, untracked: 0 }, 10) },
  })

  const { container } = render(
    <TooltipProvider>
      <ChangesCard sessionId="s-clean" projectPath={REPO} toolIds={toolIds} />
    </TooltipProvider>,
  )
  await settle()

  expect(container.querySelector('[data-changes-undo]')).toBeNull()
  expect(container.querySelector('[data-commit-split]')).toBeNull()

  const actionButtons = [
    ...container.querySelectorAll<HTMLButtonElement>('.ks-changes__actions button'),
  ]
  expect(actionButtons).toHaveLength(1)
  fireEvent.click(actionButtons[0]!)
  await settle()

  expect(container.querySelector('[data-diff-block]')).not.toBeNull()
})

it('preselects only remaining dirty files for commit and disables undo after a partial commit (#11353)', async () => {
  const toolIds = seedTurnSession('s-partial', REPO, [
    { path: `${REPO}/a.ts`, oldText: 'const a = 1\n', newText: 'const a = 2\n' },
    { path: `${REPO}/b.ts`, oldText: 'const b = 1\n', newText: 'const b = 2\n' },
  ])
  changesResponse = [
    { path: 'b.ts', oldPath: null, status: 'modified', insertions: 1, deletions: 1 },
  ]
  useGitStore.setState({
    status: { [REPO]: makeGitStatus(REPO, REPO, { unstaged: 1 }, 20) },
  })

  const { container } = render(
    <TooltipProvider>
      <ChangesCard sessionId="s-partial" projectPath={REPO} toolIds={toolIds} />
    </TooltipProvider>,
  )
  await settle()

  const undoBtn = container.querySelector<HTMLButtonElement>('[data-changes-undo]')
  expect(undoBtn).not.toBeNull()
  expect(undoBtn!.disabled).toBe(true)

  const commitMain = container.querySelector<HTMLButtonElement>('[data-commit-split-main]')
  expect(commitMain).not.toBeNull()
  fireEvent.click(commitMain!)
  await settle()

  expect(useGitStore.getState().commitAsk[REPO]?.only).toEqual(['b.ts'])
})

it('hides commit on a clean remote kettu-host Bot work session (#11353)', async () => {
  const toolIds = seedTurnSession(
    's-remote-bot',
    REMOTE_REPO,
    [{ path: '/home/dev/repo/app.ts', oldText: 'const x = 1\n', newText: 'const x = 2\n' }],
    { botWork: true },
  )
  useGitStore.setState({
    status: {
      [REMOTE_REPO]: makeGitStatus(REMOTE_REPO, '/home/dev/repo', { unstaged: 0 }, 30),
    },
  })

  const { container } = render(
    <TooltipProvider>
      <ChangesCard sessionId="s-remote-bot" projectPath={REMOTE_REPO} toolIds={toolIds} />
    </TooltipProvider>,
  )
  await settle()

  expect(container.querySelector('[data-changes-undo]')).toBeNull()
  expect(container.querySelector('[data-commit-split]')).toBeNull()
})

it('preserves undo button in a non-Git directory (#11353)', async () => {
  const toolIds = seedTurnSession('s-nongit', NON_GIT, [
    { path: `${NON_GIT}/notes.md`, oldText: 'old\n', newText: 'new\n' },
  ])
  useProjectsStore.setState((s) => ({
    projects: [
      ...s.projects,
      {
        ...s.projects[0]!,
        path: NON_GIT,
        name: 'notes',
        repositories: [{ path: NON_GIT, name: 'notes', source: 'root', git: false }],
      },
    ],
  }))
  useGitStore.setState({
    status: { [NON_GIT]: makeGitStatus(NON_GIT, null, {}, 40) },
  })

  const { container } = render(
    <TooltipProvider>
      <ChangesCard sessionId="s-nongit" projectPath={NON_GIT} toolIds={toolIds} />
    </TooltipProvider>,
  )
  await settle()

  const undoBtn = container.querySelector<HTMLButtonElement>('[data-changes-undo]')
  expect(undoBtn).not.toBeNull()
  expect(undoBtn!.disabled).toBe(false)
  expect(container.querySelector('[data-commit-split]')).toBeNull()
})
