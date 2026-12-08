// Verifies end-to-end worktree allocation for Bot work sessions (local and remote) and Bot
// routines on real Git repositories: write-capable sessions get an isolated worktree cut from
// the repository's default branch (not the project folder's HEAD), read-only sessions run
// directly in the project folder, and non-Git folders gracefully skip worktree creation (#3902).

import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotSessionRef } from '@shared/bots'
import type { Platform } from '@shared/platform'
import type { ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import { createExec } from '../git/exec'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import { createWorktreeGit } from '../worktrees/git'
import { WorktreeManager } from '../worktrees/manager'

const PLATFORM = process.platform as Platform
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: 'utf8' })
}

async function commit(cwd: string, file: string, text: string): Promise<void> {
  await writeFile(path.join(cwd, file), text)
  git(cwd, 'add', file)
  git(cwd, 'commit', '-q', '-m', `edit ${file}`)
}

function makeBotRef(overrides: Partial<BotSessionRef> = {}): BotSessionRef {
  return {
    botId: 'bot-3902',
    role: 'work',
    requestId: 'req-3902',
    homeHostId: null,
    botName: 'Dev',
    botHandle: 'dev',
    sourceKind: 'main',
    ...overrides,
  }
}

describe('Bot worktree allocation with SessionManager and real Git repos (#3902)', () => {
  let dir: string
  let repoDir: string
  let plainDir: string
  let devOid: string
  let wipOid: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-bot-worktree-')))
    repoDir = path.join(dir, 'project')
    plainDir = path.join(dir, 'plain-notes')
    await mkdir(repoDir, { recursive: true })
    await mkdir(plainDir, { recursive: true })

    // Set up a repo whose default branch is `dev` (via origin/HEAD) while the user's checkout
    // sits on a diverged feature branch `feat/user-wip`.
    git(repoDir, 'init', '-q', '-b', 'dev')
    await commit(repoDir, 'README.md', 'default dev\n')
    devOid = git(repoDir, 'rev-parse', 'dev').trim()

    const bareOrigin = path.join(dir, 'origin.git')
    git(dir, 'init', '-q', '--bare', bareOrigin)
    git(repoDir, 'remote', 'add', 'origin', bareOrigin)
    git(repoDir, 'push', '-q', '-u', 'origin', 'dev')
    git(repoDir, 'remote', 'set-head', 'origin', 'dev')

    git(repoDir, 'switch', '-q', '-c', 'feat/user-wip')
    await commit(repoDir, 'wip.txt', 'user uncommitted work branch\n')
    wipOid = git(repoDir, 'rev-parse', 'HEAD').trim()
    expect(wipOid).not.toBe(devOid)
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      m.shutdown()
      await m.flush()
    }
    await rm(dir, { recursive: true, force: true })
  })

  function createHarness() {
    const newSessionCwds: string[] = []
    const targets = new Map<string, { apply(output: unknown): void }>()
    const logs: string[] = []
    let nextAcp = 1

    const modeConfig = (): ConfigOption[] => [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'default',
        choices: [
          { value: 'default', name: 'Ask' },
          { value: 'acceptEdits', name: 'Accept edits' },
          { value: 'auto', name: 'Auto' },
          { value: 'bypassPermissions', name: 'Full access' },
        ],
      },
    ]

    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (acpId: string, target: { apply(output: unknown): void }) => {
        targets.set(acpId, target)
      },
      unregister: (acpId: string) => {
        targets.delete(acpId)
      },
      newSession: async (cwd: string) => {
        newSessionCwds.push(cwd)
        return { sessionId: `acp-${nextAcp++}`, config: modeConfig(), commands: [] }
      },
      loadSession: async () => ({ config: modeConfig(), commands: [] }),
      setConfigOption: async (_id: string, optionId: string, value: string | boolean) =>
        modeConfig().map((o) => (o.id === optionId ? { ...o, value } : o)),
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
      cancel: async () => {},
      closeSession: async () => {},
    }

    const runtime = {
      agentId: 'claude-code' as const,
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }

    const exec = createExec(() => ({ ...process.env, ...GIT_ENV })).exec
    const worktrees = new WorktreeManager({
      git: createWorktreeGit({
        exec,
        platform: PLATFORM,
        homeDir: path.join(dir, 'home'),
      }),
      platform: PLATFORM,
      settings: () => ({
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup: null,
        waitForSetup: false,
      }),
      root: () => null,
      env: async () => ({ ...process.env, ...GIT_ENV }),
      log: () => {},
    })

    const sessions = new SessionManager({
      platform: PLATFORM,
      agents: {
        has: () => true,
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_id: string, config: unknown[]) => config,
        status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
        whileOpening: (_id: string, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady: async () => runtime,
        name: () => 'Claude Code',
        signedIn: () => {},
        authRequired: () => {},
        hasContext: () => false,
        refreshLimits: async () => {},
      } as unknown as AgentManager,
      projects: {
        list: () => [],
        find: () => undefined,
        resolveDirectory: async (folder: string) => realpath(folder),
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      worktrees,
      file: sessionsFile(dir, () => {}),
      returned: returnedFile(dir, () => {}),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(dir, 'reports'),
      diagnostics: Object.assign(new Diagnostics(), {
        log: (_level: string, message: string) => {
          logs.push(message)
        },
      }),
      git: () => null,
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () => ({ startModes: {} }) as never,
    })
    managers.push(sessions)
    return { sessions, newSessionCwds, targets, logs }
  }

  it('allocates a worktree cut from default branch for write-capable createBotWorkSession, skips for read-only, extra folders, and plain dirs', async () => {
    const { sessions, newSessionCwds } = createHarness()
    await sessions.load()

    // 1. Write-capable Bot work session gets a worktree cut from `dev` even when worktree: false is passed.
    const writeRes = await sessions.createBotWorkSession({
      projectPath: repoDir,
      agentId: 'claude-code',
      model: null,
      prompt: 'Fix auth check',
      title: 'Fix auth check',
      level: 'write',
      worktree: false,
      bot: makeBotRef({ requestId: 'req-write' }),
    })
    const writeSummary = sessions.summary(writeRes.sessionId)
    expect(writeRes.branch).toBe('kettu/fix-auth-check')
    expect(writeSummary.worktree).toBeDefined()
    expect(writeSummary.worktree?.base).toBe('dev')
    expect(writeSummary.worktree?.baseOid).toBe(devOid)
    expect(git(writeSummary.worktree!.path, 'rev-parse', 'HEAD').trim()).toBe(devOid)
    expect(newSessionCwds[0]).toBe(writeSummary.worktree!.path)
    // User checkout remains untouched on feat/user-wip.
    expect(git(repoDir, 'branch', '--show-current').trim()).toBe('feat/user-wip')

    // 2. Read-only Bot work session runs in the project folder even when worktree: true is passed.
    const readRes = await sessions.createBotWorkSession({
      projectPath: repoDir,
      agentId: 'claude-code',
      model: null,
      prompt: 'Inspect auth',
      title: 'Inspect auth',
      level: 'read',
      worktree: true,
      bot: makeBotRef({ requestId: 'req-read' }),
    })
    const readSummary = sessions.summary(readRes.sessionId)
    expect(readRes.branch).toBeNull()
    expect(readSummary.worktree).toBeUndefined()
    expect(newSessionCwds[1]).toBe(repoDir)

    // 3. Extra folder (registerProject: false) never creates a worktree.
    const extraRes = await sessions.createBotWorkSession({
      projectPath: repoDir,
      agentId: 'claude-code',
      model: null,
      prompt: 'Edit extra folder',
      title: 'Edit extra folder',
      level: 'commands',
      registerProject: false,
      bot: makeBotRef({ requestId: 'req-extra' }),
    })
    expect(extraRes.branch).toBeNull()
    expect(sessions.summary(extraRes.sessionId).worktree).toBeUndefined()
    expect(newSessionCwds[2]).toBe(repoDir)

    // 4. Plain non-Git folder gracefully runs without a worktree instead of failing.
    const plainRes = await sessions.createBotWorkSession({
      projectPath: plainDir,
      agentId: 'claude-code',
      model: null,
      prompt: 'Update notes',
      title: 'Update notes',
      level: 'write',
      bot: makeBotRef({ requestId: 'req-plain' }),
    })
    expect(plainRes.branch).toBeNull()
    expect(sessions.summary(plainRes.sessionId).worktree).toBeUndefined()
    expect(newSessionCwds[3]).toBe(plainDir)
  })

  it('allocates a worktree cut from default branch on remote Bot sessions.create based on level, ignoring caller HEAD base', async () => {
    const { sessions, newSessionCwds } = createHarness()
    await sessions.load()

    // 1. Write-capable remote Bot session cuts from `dev`, not `HEAD` (`feat/user-wip`), even when caller passed base: 'HEAD'.
    const remoteWrite = await sessions.create({
      agentId: 'claude-code',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Patch API' }],
      title: 'Patch API',
      scope: { level: 'edit', web: true },
      worktree: { base: 'HEAD' },
      bot: makeBotRef({ requestId: 'req-remote-write', homeHostId: 'host-home' }),
    })
    expect(remoteWrite.worktree).toBeDefined()
    expect(remoteWrite.worktree?.base).toBe('dev')
    expect(remoteWrite.worktree?.baseOid).toBe(devOid)
    expect(git(remoteWrite.worktree!.path, 'rev-parse', 'HEAD').trim()).toBe(devOid)
    expect(newSessionCwds[0]).toBe(remoteWrite.worktree!.path)

    // 2. Write-capable remote Bot session with full-access and omitted worktree still gets a default-branch worktree.
    const remoteFull = await sessions.create({
      agentId: 'claude-code',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Upgrade deps' }],
      title: 'Upgrade deps',
      scope: { level: 'commands', web: true },
      permissionMode: 'full-access',
      bot: makeBotRef({ requestId: 'req-remote-full', homeHostId: 'host-home' }),
    })
    expect(remoteFull.worktree).toBeDefined()
    expect(remoteFull.worktree?.base).toBe('dev')
    expect(remoteFull.worktree?.baseOid).toBe(devOid)

    // 3. Read-only remote Bot session runs in the project folder even when caller sent worktree: { base: 'HEAD' }.
    const remoteRead = await sessions.create({
      agentId: 'claude-code',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Check logs' }],
      title: 'Check logs',
      scope: { level: 'read', web: true },
      worktree: { base: 'HEAD' },
      bot: makeBotRef({ requestId: 'req-remote-read', homeHostId: 'host-home' }),
    })
    expect(remoteRead.worktree).toBeUndefined()
    expect(remoteRead.branch).toBeNull()
    expect(newSessionCwds[2]).toBe(repoDir)

    // 4. Write-capable remote Bot session on a plain non-Git folder falls back gracefully.
    const remotePlain = await sessions.create({
      agentId: 'claude-code',
      projectPath: plainDir,
      prompt: [{ type: 'text', text: 'Write report' }],
      title: 'Write report',
      scope: { level: 'edit', web: true },
      worktree: { base: 'HEAD' },
      bot: makeBotRef({ requestId: 'req-remote-plain', homeHostId: 'host-home' }),
    })
    expect(remotePlain.worktree).toBeUndefined()
    expect(newSessionCwds[3]).toBe(plainDir)
  })

  it('allocates a default-branch worktree for write-capable Bot routines and runs read-only and standalone routines in the project folder', async () => {
    const { sessions, newSessionCwds } = createHarness()
    await sessions.load()

    // 1. Write-capable Bot routine cuts from `dev`, not `feat/user-wip`.
    const botWriteRun = await sessions.createRun({
      agentId: 'claude-code',
      projectPath: repoDir,
      options: {},
      prompt: 'Fix lint errors',
      routine: { routineId: 'r-write', runId: 'run-1', trigger: 'schedule', scheduledFor: 1000 },
      scope: { level: 'edit', web: true },
      mode: 'default',
      worktree: true,
      worktreeText: 'Nightly lint fix',
      bot: makeBotRef({ requestId: 'req-rt-write', sourceKind: 'routine' }),
    })
    expect(botWriteRun.worktree).toBeDefined()
    expect(botWriteRun.branch).toBe('kettu/nightly-lint-fix')
    expect(botWriteRun.worktree?.base).toBe('dev')
    expect(botWriteRun.worktree?.baseOid).toBe(devOid)
    expect(git(botWriteRun.worktree!.path, 'rev-parse', 'HEAD').trim()).toBe(devOid)
    expect(newSessionCwds[0]).toBe(botWriteRun.worktree!.path)

    // 2. Read-only Bot routine runs in the project folder even if worktree: true is passed.
    const botReadRun = await sessions.createRun({
      agentId: 'claude-code',
      projectPath: repoDir,
      options: {},
      prompt: 'Audit dependencies',
      routine: { routineId: 'r-read', runId: 'run-2', trigger: 'schedule', scheduledFor: 1000 },
      scope: { level: 'read', web: true },
      mode: 'default',
      worktree: true,
      worktreeText: 'Dependency audit',
      bot: makeBotRef({ requestId: 'req-rt-read', sourceKind: 'routine' }),
    })
    expect(botReadRun.worktree).toBeUndefined()
    expect(botReadRun.branch).toBeNull()
    expect(newSessionCwds[1]).toBe(repoDir)

    // 3. Standalone routine (no Bot) keeps running directly in the project folder.
    const standaloneRun = await sessions.createRun({
      agentId: 'claude-code',
      projectPath: repoDir,
      options: {},
      prompt: 'Standalone edit',
      routine: { routineId: 'r-solo', runId: 'run-3', trigger: 'manual', scheduledFor: null },
      scope: { level: 'edit', web: true },
      mode: 'default',
    })
    expect(standaloneRun.worktree).toBeUndefined()
    expect(newSessionCwds[2]).toBe(repoDir)

    // 4. Write-capable Bot routine on a non-Git folder falls back gracefully.
    const botPlainRun = await sessions.createRun({
      agentId: 'claude-code',
      projectPath: plainDir,
      options: {},
      prompt: 'Clean notes',
      routine: { routineId: 'r-plain', runId: 'run-4', trigger: 'schedule', scheduledFor: 1000 },
      scope: { level: 'commands', web: true },
      mode: 'default',
      worktree: true,
      worktreeText: 'Clean notes',
      bot: makeBotRef({ requestId: 'req-rt-plain', sourceKind: 'routine' }),
    })
    expect(botPlainRun.worktree).toBeUndefined()
    expect(newSessionCwds[3]).toBe(plainDir)
  })

  it('removes a Bot work session’s worktree once its change is merged, and when the user discards it', async () => {
    const { sessions } = createHarness()
    await sessions.load()
    const work = async (title: string, requestId: string) => {
      const res = await sessions.createBotWorkSession({
        projectPath: repoDir,
        agentId: 'claude-code',
        model: null,
        prompt: title,
        title,
        level: 'commands',
        bot: makeBotRef({ requestId }),
      })
      return { sessionId: res.sessionId, worktree: sessions.summary(res.sessionId).worktree! }
    }

    // Merged: kept while the change is not in its base, removed with its branch once it is.
    const merged = await work('Fix login retry', 'req-merge')
    await commit(merged.worktree.path, 'retry.ts', 'export const retry = true\n')
    expect(await sessions.removeBotWorktree(merged.sessionId, 'merged')).toBe('kept')
    const head = git(merged.worktree.path, 'rev-parse', 'HEAD').trim()
    git(repoDir, 'update-ref', 'refs/heads/dev', head)
    expect(await sessions.removeBotWorktree(merged.sessionId, 'merged')).toBe('removed')
    await expect(stat(merged.worktree.path)).rejects.toBeDefined()
    expect(git(repoDir, 'branch', '--list', merged.worktree.branch).trim()).toBe('')
    expect(await sessions.removeBotWorktree(merged.sessionId, 'merged')).toBe('gone')

    // Discarded: the worktree goes even with changes in it, and so does the branch Kettu made.
    const dropped = await work('Try another approach', 'req-discard')
    await commit(dropped.worktree.path, 'idea.ts', 'export const idea = 1\n')
    await writeFile(path.join(dropped.worktree.path, 'scratch.txt'), 'not committed\n')
    expect(await sessions.removeBotWorktree(dropped.sessionId, 'merged')).toBe('kept')
    expect(await sessions.removeBotWorktree(dropped.sessionId, 'discarded')).toBe('removed')
    await expect(stat(dropped.worktree.path)).rejects.toBeDefined()
    expect(git(repoDir, 'branch', '--list', dropped.worktree.branch).trim()).toBe('')
    // The user's own checkout is never touched.
    expect(git(repoDir, 'branch', '--show-current').trim()).toBe('feat/user-wip')
  })

  it('会话仍被后台任务或定时唤醒持有时禁止提前删除未交付工作树，并在释放后删除且记录审计日志 (#4623)', async () => {
    const { sessions, targets, logs } = createHarness()
    await sessions.load()

    const work = await sessions.createBotWorkSession({
      projectPath: repoDir,
      agentId: 'claude-code',
      model: null,
      prompt: 'Run long background verification',
      title: 'Background check',
      level: 'commands',
      bot: makeBotRef({ requestId: 'req-bg-hold' }),
    })
    const summary = sessions.summary(work.sessionId)
    const wt = summary.worktree!
    const acpId = summary.acpSessionId!
    const target = targets.get(acpId)!
    // 等待首轮结束进入 ready 状态，再模拟后台长命令持仓。
    await vi.waitFor(() => expect(sessions.summary(work.sessionId).status).toBe('ready'))

    // 模拟会话未改动仓内代码但启动了后台长命令（session held: background）。
    target.apply({ patches: [], effects: [{ kind: 'background', running: true }] })
    expect(sessions.sessionHoldReason(work.sessionId)).toBe('background')

    // 工作树内无改动，但在后台任务持有期间必须拒绝自动清理，保留工作树和分支。
    expect(await sessions.removeBotWorktree(work.sessionId, 'merged')).toBe('kept')
    await expect(stat(wt.path)).resolves.toBeDefined()
    expect(git(repoDir, 'branch', '--list', wt.branch).trim()).toContain(wt.branch)
    expect(
      logs.some(
        (line) =>
          line.includes('Skipped worktree cleanup') &&
          line.includes(work.sessionId) &&
          line.includes(wt.branch) &&
          line.includes('background'),
      ),
    ).toBe(true)

    // 切换为定时唤醒持仓同样必须保护工作树不被提前删除。
    target.apply({
      patches: [],
      effects: [
        { kind: 'backgroundRunning', running: false, listed: true },
        { kind: 'scheduled', jobs: 1 },
      ],
    })
    expect(sessions.sessionHoldReason(work.sessionId)).toBe('scheduled')
    expect(await sessions.removeBotWorktree(work.sessionId, 'merged')).toBe('kept')
    await expect(stat(wt.path)).resolves.toBeDefined()

    // 后台与定时任务全部结束后，允许清理工作树与分支，并输出含 sessionId、branch、reason 的审计日志。
    target.apply({ patches: [], effects: [{ kind: 'scheduled', jobs: 0 }] })
    expect(sessions.sessionHoldReason(work.sessionId)).toBeNull()
    expect(await sessions.removeBotWorktree(work.sessionId, 'merged')).toBe('removed')
    await expect(stat(wt.path)).rejects.toBeDefined()
    expect(git(repoDir, 'branch', '--list', wt.branch).trim()).toBe('')
    expect(
      logs.some(
        (line) =>
          line.includes('Removed worktree') &&
          line.includes(work.sessionId) &&
          line.includes(wt.branch) &&
          line.includes('reason=bot-merged'),
      ),
    ).toBe(true)
  })
})
