import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { DEFAULT_WORKTREE_SETTINGS } from '@shared/git'
import type { Platform } from '@shared/platform'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import { createExec } from '../git/exec'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import {
  JsonFile,
  parseSessionsFile,
  returnedFile,
  type SessionRecord,
  type SessionsFile,
} from '../storage'
import type { ThreadStore } from '../threads/store'
import { createWorktreeGit } from '../worktrees/git'
import { WorktreeManager } from '../worktrees/manager'

const DAY = 24 * 60 * 60 * 1000
const NOW = 1_750_000_000_000
const LONG = 60_000
const PLATFORM = process.platform as Platform
const ENV = {
  LC_ALL: 'C',
  GIT_CONFIG_GLOBAL: path.join(tmpdir(), 'kettu-no-gitconfig'),
  GIT_CONFIG_SYSTEM: path.join(tmpdir(), 'kettu-no-gitconfig'),
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, ...ENV },
    encoding: 'utf8',
    stdio: 'pipe',
  })
}

let dir: string
let repo: string
let worktrees: WorktreeManager
let manager: SessionManager | null = null

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-run-retention-')))
  repo = path.join(dir, 'repo')
  await mkdir(repo)
  git(repo, 'init', '-q', '-b', 'main')
  await writeFile(path.join(repo, 'a.txt'), 'a\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'first')
  worktrees = new WorktreeManager({
    git: createWorktreeGit({
      exec: createExec(() => ({ ...process.env, ...ENV })).exec,
      platform: PLATFORM,
      homeDir: path.join(dir, 'home'),
    }),
    platform: PLATFORM,
    settings: () => DEFAULT_WORKTREE_SETTINGS,
    root: () => null,
    env: async () => process.env,
    log: () => {},
  })
})

afterEach(async () => {
  manager?.shutdown()
  await manager?.flush()
  manager = null
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

async function host(records: SessionRecord[]): Promise<SessionManager> {
  const file = path.join(dir, 'state', 'sessions.json')
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify({ version: 1, sessions: records }))
  manager = new SessionManager({
    platform: PLATFORM,
    agents: {
      hooks: null,
      has: () => true,
      name: () => 'Claude Code',
      runningConfig: () => null,
      sessionsChanged: () => {},
      status: () => ({ capabilities: { prompt: {} }, limits: [] }),
      runtime: () => null,
      context: () => false,
      contextEstimates: () => false,
      usesRouter: () => false,
    } as unknown as AgentManager,
    projects: { list: () => [] } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    worktrees,
    file: new JsonFile<SessionsFile>({
      file,
      version: 1,
      migrations: {},
      parse: parseSessionsFile,
      empty: () => ({ version: 1, sessions: [] }),
      log: () => {},
      debounceMs: 0,
    }),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    // Each holds only the message its run began with.
    threads: {
      byKind: async (id: string) => ({
        head: { agentId: 'claude-code', acpSessionId: `acp-${id}` },
        entries: [{ pos: 0, entry: { kind: 'user', id: 'm', content: [] } }],
      }),
    } as unknown as ThreadStore,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as unknown as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
    now: () => NOW,
  })
  await manager.load()
  return manager
}

it(
  'keeps the sessions of old runs with uncommitted, unmerged or unreadable work (#9640)',
  async () => {
    const records: SessionRecord[] = []
    for (const id of ['clean', 'dirty', 'unmerged', 'unreadable']) {
      const worktree = await worktrees.create(repo, { base: 'main', text: id })
      records.push({
        id,
        agentId: 'claude-code',
        acpSessionId: `acp-${id}`,
        projectPath: repo,
        title: id,
        createdAt: NOW - 20 * DAY,
        updatedAt: NOW - 10 * DAY,
        lastViewedAt: NOW - 9 * DAY,
        parentId: null,
        origin: 'routine',
        description: null,
        branch: worktree.branch,
        worktree,
      })
    }
    const folder = (id: string) => records.find((item) => item.id === id)!.worktree!.path
    await writeFile(path.join(folder('dirty'), 'new.txt'), 'unsaved\n')
    await writeFile(path.join(folder('unmerged'), 'a.txt'), 'changed\n')
    git(folder('unmerged'), 'commit', '-q', '-am', 'work')
    await writeFile(path.join(folder('unreadable'), '.git'), 'gitdir: /nowhere\n')

    const { runRetention } = await host(records)
    expect(await runRetention.settledHold('dirty')).toBe('worktree')
    expect(await runRetention.settledHold('unmerged')).toBe('worktree')
    expect(await runRetention.settledHold('unreadable')).toBe('worktree')
    expect(await runRetention.settledHold('clean')).toBeNull()
  },
  LONG,
)
