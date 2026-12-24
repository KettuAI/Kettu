import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { Platform } from '@shared/platform'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptResult } from '../connection'
import { Diagnostics } from '../diagnostics'
import { createExec } from '../git/exec'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'
import { createValidators } from '../validate'
import { createWorktreeGit } from '../worktrees/git'
import { WorktreeManager } from '../worktrees/manager'

const PLATFORM = process.platform as Platform
const tempDirs: string[] = []
const managers: SessionManager[] = []

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function gitEnv(configFile: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: configFile,
  }
}

async function initRepo(dir: string, env: NodeJS.ProcessEnv): Promise<void> {
  await mkdir(dir, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, env })
  await writeFile(path.join(dir, 'README.md'), '# demo\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir, env })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir, env })
}

async function createSecurityHarness() {
  const rawDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-ext-wt-sec-'))
  const dir = await realpath(rawDir)
  tempDirs.push(dir)

  const configFile = path.join(dir, 'empty.gitconfig')
  await writeFile(configFile, '')
  const env = gitEnv(configFile)
  const { exec } = createExec(() => env)

  const repoA = path.join(dir, 'repo-a')
  const repoB = path.join(dir, 'repo-b')
  const unregisteredRepo = path.join(dir, 'repo-unregistered')
  await Promise.all([initRepo(repoA, env), initRepo(repoB, env), initRepo(unregisteredRepo, env)])

  const wtA = path.join(dir, 'wt-a')
  const wtB = path.join(dir, 'wt-b')
  const wtUnregistered = path.join(dir, 'wt-unregistered')
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat/a', wtA], { cwd: repoA, env })
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat/b', wtB], { cwd: repoB, env })
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat/unreg', wtUnregistered], {
    cwd: unregisteredRepo,
    env,
  })

  const registered = new Map<string, { path: string; folders: string[] }>([
    [repoA, { path: repoA, folders: [repoA] }],
    [repoB, { path: repoB, folders: [repoB] }],
  ])

  const makeConfig = (): ConfigOption[] => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'agent',
      choices: [
        { value: 'read-only', name: 'Read only' },
        { value: 'agent', name: 'Agent' },
        { value: 'agent-full-access', name: 'Full access' },
      ],
    },
  ]

  let acpSeq = 0
  const connection: Partial<AgentConnection> = {
    isClosed: false,
    systemPromptAppend: true,
    newSession: async () => ({ sessionId: `acp-${++acpSeq}`, config: makeConfig() }),
    resumeSession: async (acpSessionId) => ({ sessionId: acpSessionId, config: makeConfig() }),
    setConfigOption: async () => makeConfig(),
    prompt: async (): Promise<PromptResult> => ({
      stopReason: 'end_turn' as StopReason,
      tokens: null,
      models: [],
    }),
    cancel: async () => {},
    register: () => {},
    unregister: () => {},
    reopen: () => {},
    closeSession: async () => {},
  }
  const runtime = {
    init: { capabilities: { resumeSession: true, closeSession: true } },
    connection,
  }

  const worktreeGit = createWorktreeGit({
    exec,
    platform: PLATFORM,
    homeDir: path.join(dir, 'home'),
  })
  const worktrees = new WorktreeManager({
    git: worktreeGit,
    platform: PLATFORM,
    settings: () => ({
      branchTemplate: 'kettu/{slug}',
      copy: [],
      setup: null,
      waitForSetup: false,
    }),
    root: () => path.join(dir, 'managed-worktrees'),
    env: async () => env,
    log: () => {},
  })

  const scratchDir = path.join(dir, 'scratch')
  await mkdir(scratchDir, { recursive: true })

  const sessions = new SessionManager({
    platform: PLATFORM,
    agents: {
      has: (id: AgentId) => id === 'codex',
      name: () => 'Codex',
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      offersFullAccess: () => true,
      status: () => ({ capabilities: {}, signIn: 'signed-in' }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      authRequired: () => {},
      signedIn: () => {},
    } as unknown as AgentManager,
    projects: {
      list: () => [...registered.values()],
      find: (folder: string) => registered.get(folder) ?? null,
      resolveDirectory: async (folder: string) => realpath(folder),
      add: async () => {},
    } as unknown as Projects,
    scratch: {
      contains: (folder: string) => folder === scratchDir,
      create: async () => scratchDir,
    } as unknown as ScratchFolders,
    worktrees,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
  })
  managers.push(sessions)
  await sessions.load()

  return {
    dir,
    env,
    repoA,
    repoB,
    unregisteredRepo,
    wtA,
    wtB,
    wtUnregistered,
    sessions,
    worktrees,
  }
}

describe('External linked worktree security boundary (#11087)', () => {
  it('accepts a mutually linked worktree registered in Git metadata and marks it externalWorktree', async () => {
    const h = await createSecurityHarness()

    const summary = await h.sessions.create({
      agentId: 'codex',
      projectPath: h.repoA,
      worktree: { path: h.wtA },
    })
    expect(summary.projectPath).toBe(h.repoA)
    expect(summary.worktree?.path).toBe(h.wtA)
    expect(summary.worktree?.branch).toBe('feat/a')
    expect(summary.worktree?.externalWorktree).toBe(true)
  })

  it('rejects one-way or broken Git worktree pointers that do not mutually reference each other', async () => {
    const h = await createSecurityHarness()

    // 1. Forged folder whose `.git` points into repoA's worktree gitdir while repoA points at wtA.
    const forgedDir = path.join(h.dir, 'forged-wt')
    await mkdir(forgedDir, { recursive: true })
    await writeFile(path.join(forgedDir, '.git'), await readFile(path.join(h.wtA, '.git'), 'utf8'))
    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.repoA,
        worktree: { path: forgedDir },
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    // 2. Tampered back-pointer (`<commonDir>/worktrees/<id>/gitdir` redirected elsewhere).
    const wtTampered = path.join(h.dir, 'wt-tampered')
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat/tampered', wtTampered], {
      cwd: h.repoA,
      env: h.env,
    })
    const dotGitText = await readFile(path.join(wtTampered, '.git'), 'utf8')
    const gitDir = dotGitText.replace(/^gitdir:\s*/i, '').trim()
    await writeFile(path.join(gitDir, 'gitdir'), `${path.join(h.wtA, '.git')}\n`)
    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.repoA,
        worktree: { path: wtTampered },
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('rejects symlinks (leaf, ancestor, and .git file) and ".." traversal segments', async () => {
    const h = await createSecurityHarness()
    const validators = createValidators(PLATFORM)

    // 1. Validator rejects `..` traversal in `worktree.path`.
    expect(() =>
      validators['sessions.create']({
        agentId: 'codex',
        projectPath: h.repoA,
        worktree: { path: `${h.dir}/sub/../wt-a` },
      }),
    ).toThrow(/traversal|\.\./i)

    // 2. SessionManager defense-in-depth rejects `..` traversal directly as well.
    await mkdir(path.join(h.dir, 'sub'), { recursive: true })
    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.repoA,
        worktree: { path: `${h.dir}/sub/../wt-a` },
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    // 3. Leaf symlink pointing to a real linked worktree is rejected.
    const leafLink = path.join(h.dir, 'link-to-wt-a')
    await symlink(h.wtA, leafLink)
    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.repoA,
        worktree: { path: leafLink },
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    // 4. Ancestor directory symlink leading to a real linked worktree is rejected.
    const parentLink = path.join(h.dir, 'parent-link')
    await symlink(h.dir, parentLink)
    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.repoA,
        worktree: { path: path.join(parentLink, 'wt-a') },
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    // 5. Worktree whose `.git` entry was replaced with a symlink is rejected.
    const wtSymDotGit = path.join(h.dir, 'wt-sym-dotgit')
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat/symgit', wtSymDotGit], {
      cwd: h.repoA,
      env: h.env,
    })
    const savedDotGit = path.join(h.dir, 'real-dotgit-file')
    await writeFile(savedDotGit, await readFile(path.join(wtSymDotGit, '.git'), 'utf8'))
    await rm(path.join(wtSymDotGit, '.git'))
    await symlink(savedDotGit, path.join(wtSymDotGit, '.git'))
    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.repoA,
        worktree: { path: wtSymDotGit },
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('rejects another repository worktree, parent repo widening, and deleted directories', async () => {
    const h = await createSecurityHarness()

    // 1. Linked worktree of another repository is rejected.
    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.repoA,
        worktree: { path: h.wtB },
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    // 2. Subdirectory project cannot widen to its enclosing repository's worktree root.
    const subProject = path.join(h.repoA, 'packages', 'web')
    await mkdir(subProject, { recursive: true })
    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: subProject,
        worktree: { path: h.wtA },
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    // 3. Deleted worktree directory (still registered in Git as prunable) is rejected.
    const wtDeleted = path.join(h.dir, 'wt-deleted')
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat/deleted', wtDeleted], {
      cwd: h.repoA,
      env: h.env,
    })
    await rm(wtDeleted, { recursive: true, force: true })
    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.repoA,
        worktree: { path: wtDeleted },
      }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  it('prevents paired computers and read-only or scoped sessions from widening scope via external worktrees', async () => {
    const h = await createSecurityHarness()

    // 1. Paired computer targeting an unregistered repository's external worktree is forbidden.
    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.unregisteredRepo,
        worktree: { path: h.wtUnregistered },
        device: { id: '0123456789abcdef0123456789abcdef', name: 'Paired Mac' },
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })

    // 2. Paired computer cross-host delegation (`remoteStartedBy` / `from`) cannot attach external worktrees.
    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.repoA,
        worktree: { path: h.wtA },
        remoteStartedBy: { hostId: 'host-peer', sessionId: 'sess-peer' },
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })

    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.repoA,
        worktree: { path: h.wtA },
        from: { sessionId: 'sess-peer', title: 'Peer', hostId: 'host-peer', report: false },
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })

    // 3. Paired / remote scoped grants (`authorizedRoots` / `allowedPaths`) cannot escape via worktree.path.
    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.repoA,
        worktree: { path: h.wtA },
        authorizedRoots: [h.repoA],
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })

    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.repoA,
        worktree: { path: h.wtA },
        allowedPaths: ['README.md'],
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })

    // 4. Read-only scoped session (`scope.level === 'read'`) cannot attach an external worktree.
    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.repoA,
        worktree: { path: h.wtA },
        scope: { level: 'read', web: false },
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })

    // 5. Explicit read-only mode session (`options.mode === 'read-only'`) cannot attach an external worktree.
    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.repoA,
        worktree: { path: h.wtA },
        options: { mode: 'read-only' },
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })

    // 6. Existing read-only session cannot spawn into an external worktree via startedBy / modeStarterId.
    const roSession = await h.sessions.create({
      agentId: 'codex',
      projectPath: h.repoA,
      options: { mode: 'read-only' },
    })
    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.repoA,
        worktree: { path: h.wtA },
        startedBy: roSession.id,
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })

    // 7. Paired computer on an already-registered project works ONLY for that project's own worktree.
    const pairedOk = await h.sessions.create({
      agentId: 'codex',
      projectPath: h.repoA,
      worktree: { path: h.wtA },
      device: { id: '0123456789abcdef0123456789abcdef', name: 'Paired Mac' },
    })
    expect(pairedOk.worktree?.path).toBe(h.wtA)
    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.repoA,
        worktree: { path: h.wtB },
        device: { id: '0123456789abcdef0123456789abcdef', name: 'Paired Mac' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
  })
})
