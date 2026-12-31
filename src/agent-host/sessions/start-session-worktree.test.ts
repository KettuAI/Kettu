import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptResult, SessionOptions } from '../connection'
import { Diagnostics } from '../diagnostics'
import { HostError, invalidParams } from '../errors'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { Attachments } from '../attachments'
import { attachmentStub } from '../validate/sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'
import type { WorktreeManager } from '../worktrees/manager'

const tempDirs: string[] = []
const managers: SessionManager[] = []

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createWorktreeAndBotRoleHarness(options?: {
  worktreeCreate?: WorktreeManager['create']
  worktreeCreateDefault?: WorktreeManager['createDefault']
  worktreeInspect?: WorktreeManager['inspect']
  worktreeRemove?: WorktreeManager['remove']
  resolveLinkedWorktree?: WorktreeManager['resolveLinkedWorktree']
  botWorkContext?: (botId: string, sessionId: string) => Promise<string | null>
  botWorkRulesContext?: (botId: string, sessionId: string) => Promise<string | null>
  roles?: Record<string, { ref: string; title: string; instructions: string }>
}) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-start-worktree-')))
  tempDirs.push(dir)
  const repoDir = path.join(dir, 'repo')
  const scratchDir = path.join(dir, 'scratch-1')
  const wtRoot = path.join(dir, 'worktrees')
  await mkdir(repoDir, { recursive: true })
  await mkdir(scratchDir, { recursive: true })
  await mkdir(wtRoot, { recursive: true })

  let acpSeq = 0
  let wtSeq = 0
  const newSessionCalls: { cwd: string; options: SessionOptions | undefined }[] = []
  const worktreeCreateCalls: { projectPath: string; request: Record<string, unknown> }[] = []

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

  const connection: Partial<AgentConnection> = {
    isClosed: false,
    systemPromptAppend: true,
    newSession: async (cwd, opts) => {
      newSessionCalls.push({ cwd, options: opts })
      return { sessionId: `acp-${++acpSeq}`, config: makeConfig() }
    },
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

  const worktrees: Partial<WorktreeManager> = {
    settings: () => ({ waitForSetup: false }) as never,
    prepare: async (_project, _record, onState) => {
      onState({ state: 'ready' })
      return { state: 'ready' }
    },
    stop: () => {},
    create:
      options?.worktreeCreate ??
      (async (projectPath, request) => {
        worktreeCreateCalls.push({ projectPath, request: { ...request } })
        const idx = ++wtSeq
        const wtPath = path.join(wtRoot, `wt-${idx}`)
        await mkdir(wtPath, { recursive: true })
        return {
          path: wtPath,
          branch: `kettu/child-${idx}`,
          base: request.base ?? 'HEAD',
          baseOid: 'a'.repeat(40),
        }
      }),
    ...(options?.worktreeCreateDefault ? { createDefault: options.worktreeCreateDefault } : {}),
    ...(options?.worktreeInspect ? { inspect: options.worktreeInspect } : {}),
    ...(options?.worktreeRemove ? { remove: options.worktreeRemove } : {}),
    ...(options?.resolveLinkedWorktree
      ? { resolveLinkedWorktree: options.resolveLinkedWorktree }
      : {}),
  }

  const rolesMap = options?.roles ?? {}

  const sessions = new SessionManager({
    attachments: new Attachments({ userDataPath: dir, log: () => {} }),
    platform: 'darwin',
    agents: {
      has: (id: AgentId) => id === 'codex' || id === 'claude-code',
      name: (id: AgentId) => (id === 'codex' ? 'Codex' : 'Claude Code'),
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
      list: () => [],
      find: () => null,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: {
      contains: (folder: string) => folder === scratchDir,
      create: async () => scratchDir,
    } as unknown as ScratchFolders,
    worktrees: worktrees as WorktreeManager,
    roles: {
      resolve: async (ref: string) => {
        const found = rolesMap[ref]
        if (!found) throw invalidParams(`Unknown role ${ref}`)
        return {
          ...found,
          description: found.title,
          suggests: {},
          origin: { kind: 'user' as const },
          needs: { skills: [], mcp: [] },
        }
      },
    } as never,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    ...(options?.botWorkContext ? { botWorkContext: options.botWorkContext } : {}),
    ...(options?.botWorkRulesContext ? { botWorkRulesContext: options.botWorkRulesContext } : {}),
    settings: () => ({ startModes: {} }) as never,
  })
  managers.push(sessions)
  await sessions.load()

  return {
    sessions,
    repoDir,
    wtRoot,
    newSessionCalls,
    worktreeCreateCalls,
  }
}

describe('SessionManager.startFromTool same-project local worktree (#5899)', () => {
  it('creates an isolated git worktree for a same-project local sub-session when worktree: true is passed', async () => {
    const h = await createWorktreeAndBotRoleHarness()
    const parent = await h.sessions.create(
      { agentId: 'codex', projectPath: h.repoDir, title: 'Parent' },
      'win-1',
    )

    const childId = await h.sessions.startFromTool(parent.id, {
      prompt: 'Implement fix in an isolated worktree',
      title: 'Isolated Child',
      options: {},
      worktree: true,
      repositories: ['packages/core'],
      report: true,
    })

    expect(h.worktreeCreateCalls).toHaveLength(1)
    expect(h.worktreeCreateCalls[0]).toMatchObject({
      projectPath: h.repoDir,
      request: { repositories: ['packages/core'] },
    })
    expect(h.worktreeCreateCalls[0]?.request.base).toBeUndefined()

    const childSummary = h.sessions.summary(childId)
    expect(childSummary.parentId).toBe(parent.id)
    expect(childSummary.projectPath).toBe(h.repoDir)
    expect(childSummary.worktree?.path).toBe(path.join(h.wtRoot, 'wt-1'))
    expect(childSummary.worktree?.branch).toBe('kettu/child-1')

    await vi.waitFor(() => expect(h.newSessionCalls).toHaveLength(2))
    expect(h.newSessionCalls[1]?.cwd).toBe(path.join(h.wtRoot, 'wt-1'))

    const info = h.sessions.sessionInfo(childId)
    expect(info).toMatchObject({
      id: childId,
      parentId: parent.id,
      worktreePath: path.join(h.wtRoot, 'wt-1'),
      worktreeBranch: 'kettu/child-1',
    })
  })

  it('keeps inheriting the parent worktree when worktree is omitted or false', async () => {
    const h = await createWorktreeAndBotRoleHarness()
    const parent = await h.sessions.create(
      {
        agentId: 'codex',
        projectPath: h.repoDir,
        worktree: { base: 'HEAD' },
        title: 'Parent In Worktree',
      },
      'win-1',
    )
    expect(parent.worktree?.path).toBe(path.join(h.wtRoot, 'wt-1'))

    // Default (worktree omitted): child shares parent's worktree.
    const sharedChildId = await h.sessions.startFromTool(parent.id, {
      prompt: 'Inspect parent worktree',
      options: {},
      report: false,
    })
    expect(h.worktreeCreateCalls).toHaveLength(1)
    expect(h.sessions.summary(sharedChildId).worktree?.path).toBe(path.join(h.wtRoot, 'wt-1'))

    // Explicit worktree: true: child gets its own new worktree distinct from parent's.
    const isolatedChildId = await h.sessions.startFromTool(parent.id, {
      prompt: 'Work on separate branch',
      options: {},
      worktree: true,
      report: false,
    })
    expect(h.worktreeCreateCalls).toHaveLength(2)
    expect(h.sessions.summary(isolatedChildId).worktree?.path).toBe(path.join(h.wtRoot, 'wt-2'))
    expect(h.sessions.summary(isolatedChildId).worktree?.branch).toBe('kettu/child-2')
  })

  it('surfaces a clear error instead of silently ignoring worktree: true on scratch or non-git folders', async () => {
    const h = await createWorktreeAndBotRoleHarness({
      worktreeCreate: async () => {
        throw new HostError('git_error', 'git rev-parse: fatal: not a git repository')
      },
    })
    const parent = await h.sessions.create(
      { agentId: 'codex', projectPath: h.repoDir, title: 'Plain folder' },
      'win-1',
    )

    // Non-git folder surfaces git_error rather than silently running in parent directory.
    await expect(
      h.sessions.startFromTool(parent.id, {
        prompt: 'Needs git worktree',
        options: {},
        worktree: true,
        report: false,
      }),
    ).rejects.toThrow(/not a git repository/i)

    // No-project scratch target with worktree: true surfaces invalid_params error.
    await expect(
      h.sessions.startFromTool(parent.id, {
        prompt: 'Scratch worktree',
        projectPath: null,
        options: {},
        worktree: true,
        report: false,
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
  })
})

describe('SessionManager.createBotWorkSession explicit role application (#5967)', () => {
  it('rejects missing attachments before allocating a worktree or starting a session', async () => {
    const h = await createWorktreeAndBotRoleHarness()
    await expect(
      h.sessions.createBotWorkSession({
        projectPath: h.repoDir,
        agentId: 'codex',
        model: null,
        prompt: [
          { type: 'text', text: 'Check' },
          { type: 'ref', ref: { kind: 'attachment', attachment: attachmentStub('gone') } },
        ],
        title: 'Check',
        level: 'commands',
        bot: { botId: 'bot-1', role: 'work', requestId: 'req-1', sourceKind: 'main' },
      }),
    ).rejects.toMatchObject({ code: 'not_found' })
    expect(h.worktreeCreateCalls).toHaveLength(0)
    expect(h.newSessionCalls).toHaveLength(0)
  })

  it('resolves and applies explicit role instructions and role notice on Bot work sessions', async () => {
    const h = await createWorktreeAndBotRoleHarness({
      roles: {
        reviewer: {
          ref: 'reviewer',
          title: 'Code Reviewer',
          instructions: 'Focus on security boundaries and regressions.',
        },
      },
    })

    const created = await h.sessions.createBotWorkSession({
      projectPath: h.repoDir,
      agentId: 'codex',
      model: null,
      prompt: 'Review this pull request',
      title: 'Review PR',
      level: 'read',
      role: 'reviewer',
      bot: {
        botId: 'bot-1',
        role: 'work',
        requestId: 'req-1',
        sourceKind: 'main',
      },
    })

    await vi.waitFor(() => expect(h.newSessionCalls).toHaveLength(1))
    expect(h.newSessionCalls[0]?.options?.systemPromptAppend).toContain('Code Reviewer')
    expect(h.newSessionCalls[0]?.options?.systemPromptAppend).toContain(
      'Focus on security boundaries and regressions.',
    )

    const snap = await h.sessions.snapshot(created.sessionId)
    expect(
      snap.entries.some(
        (entry) => entry.kind === 'notice' && entry.title.includes('Code Reviewer'),
      ),
    ).toBe(true)
  })
})

describe('Non-Git Bot work sessions suppress worktree delivery context (#6622)', () => {
  it('skips botWorkContext injection and reports worktree: false when createDefault returns null for a plain or unborn folder', async () => {
    const botWorkContext = vi.fn(
      async () =>
        '<kettu-bot-work>\nChange code in an isolated git worktree and call report_delivery.\n</kettu-bot-work>',
    )
    const h = await createWorktreeAndBotRoleHarness({
      worktreeCreateDefault: async () => null,
      botWorkContext,
    })

    const created = await h.sessions.createBotWorkSession({
      projectPath: h.repoDir,
      agentId: 'codex',
      model: null,
      prompt: 'Edit notes.txt',
      title: 'Edit plain folder',
      level: 'full',
      worktree: true,
      bot: {
        botId: 'bot-1',
        role: 'work',
        requestId: 'req-plain',
        sourceKind: 'main',
      },
    })

    await vi.waitFor(() => expect(h.newSessionCalls).toHaveLength(1))
    expect(created.worktree).toBe(false)
    expect(created.branch).toBeNull()
    expect(h.sessions.worktreeState(created.sessionId)).toBe('none')
    expect(h.sessions.sessionInfo(created.sessionId)?.worktreePath).toBeUndefined()
    expect(botWorkContext).not.toHaveBeenCalled()
    expect(h.newSessionCalls[0]?.options?.systemPromptAppend ?? '').not.toContain('report_delivery')
    expect(h.newSessionCalls[0]?.options?.systemPromptAppend ?? '').not.toContain(
      '<kettu-bot-work>',
    )
  })

  it('drops remote botContext and rejects reportRemoteBotDelivery when remote target falls back without a worktree', async () => {
    const remoteContext =
      '<kettu-bot-work>\nCommit in this git worktree and call report_delivery.\n</kettu-bot-work>'
    const h = await createWorktreeAndBotRoleHarness({
      worktreeCreateDefault: async () => null,
      botWorkContext: async () => null,
    })

    const summary = await h.sessions.create(
      {
        agentId: 'codex',
        projectPath: h.repoDir,
        prompt: [{ type: 'text', text: 'Update local file' }],
        title: 'Remote plain task',
        scope: { level: 'commands', web: true },
        permissionMode: 'full-access',
        worktree: { base: 'HEAD' },
        bot: {
          botId: 'bot-1',
          role: 'work',
          requestId: 'req-remote-plain',
          homeHostId: 'host-home',
          sourceKind: 'main',
        },
        botContext: remoteContext,
      },
      'remote-port',
    )

    await vi.waitFor(() => expect(h.newSessionCalls).toHaveLength(1))
    expect(summary.worktree).toBeUndefined()
    expect(summary.branch).toBeNull()
    expect(h.sessions.worktreeState(summary.id)).toBe('none')
    expect(h.newSessionCalls[0]?.options?.systemPromptAppend ?? '').not.toContain('report_delivery')
    expect(h.newSessionCalls[0]?.options?.systemPromptAppend ?? '').not.toContain(
      '<kettu-bot-work>',
    )
    await expect(
      h.sessions.reportRemoteBotDelivery(summary.id, {
        summary: 'Edited file',
        checks: [],
        checksMs: null,
        rule: null,
        steps: [],
      }),
    ).rejects.toThrow(/does not change code in a worktree of its own/i)
  })

  it('keeps injecting delivery context for both local and remote Bot work sessions that get a real worktree', async () => {
    const localContext =
      '<kettu-bot-work>\nLocal git worktree session: call report_delivery.\n</kettu-bot-work>'
    const remoteContext =
      '<kettu-bot-work>\nRemote git worktree session: call report_delivery.\n</kettu-bot-work>'
    let seq = 0
    const h = await createWorktreeAndBotRoleHarness({
      worktreeCreateDefault: async (projectPath) => {
        const idx = ++seq
        const wtPath = path.join(projectPath, '..', `wt-real-${idx}`)
        await mkdir(wtPath, { recursive: true })
        return {
          path: wtPath,
          branch: `kettu/git-${idx}`,
          base: 'dev',
          baseOid: 'b'.repeat(40),
        }
      },
      botWorkContext: async (_botId, sessionId) =>
        h.sessions.isRemoteBotWork(sessionId) ? null : localContext,
    })

    const local = await h.sessions.createBotWorkSession({
      projectPath: h.repoDir,
      agentId: 'codex',
      model: null,
      prompt: 'Fix bug',
      title: 'Local git fix',
      level: 'full',
      worktree: true,
      bot: {
        botId: 'bot-1',
        role: 'work',
        requestId: 'req-local-git',
        sourceKind: 'main',
      },
    })
    await vi.waitFor(() => expect(h.newSessionCalls).toHaveLength(1))
    expect(local.worktree).toBe(true)
    expect(local.branch).toBe('kettu/git-1')
    expect(h.sessions.worktreeState(local.sessionId)).toBe('active')
    expect(h.sessions.sessionInfo(local.sessionId)?.worktreePath).toBeTruthy()
    expect(h.newSessionCalls[0]?.options?.systemPromptAppend).toContain(localContext)

    const remote = await h.sessions.create(
      {
        agentId: 'codex',
        projectPath: h.repoDir,
        prompt: [{ type: 'text', text: 'Fix remote bug' }],
        title: 'Remote git fix',
        scope: { level: 'commands', web: true },
        permissionMode: 'full-access',
        worktree: { base: 'HEAD' },
        bot: {
          botId: 'bot-1',
          role: 'work',
          requestId: 'req-remote-git',
          homeHostId: 'host-home',
          sourceKind: 'main',
        },
        botContext: remoteContext,
      },
      'remote-port',
    )
    await vi.waitFor(() => expect(h.newSessionCalls).toHaveLength(2))
    expect(remote.worktree?.branch).toBe('kettu/git-2')
    expect(h.sessions.worktreeState(remote.id)).toBe('active')
    expect(h.newSessionCalls[1]?.options?.systemPromptAppend).toContain(remoteContext)
  })

  it('propagates explicit <kettu-bot-work-rules> to local and remote non-worktree Bot work sessions without leaking report_delivery (#11661)', async () => {
    const explicitRules = [
      '<kettu-bot-work-rules>',
      'You are an execution work session running a task dispatched by Kettu Bot "Dev" (@dev).',
      '',
      '## Work rules (from ROLE.md)',
      '## Coding Rules',
      '- Keep files under 500 lines.',
      '</kettu-bot-work-rules>',
    ].join('\n')
    const remoteWorktreeWithExplicitRules = [
      '<kettu-bot-work>',
      'You are an execution work session running a task dispatched by Kettu Bot "Dev" (@dev) in an isolated git worktree.',
      'Once the checks pass for a code change, call report_delivery once.',
      '',
      '## Work rules (from ROLE.md)',
      '## Coding Rules',
      '- Keep files under 500 lines.',
      '',
      '## Delivery & check rules (apply only when changing code)',
      '- Open a PR into dev.',
      '</kettu-bot-work>',
    ].join('\n')
    const botWorkContext = vi.fn(async () => remoteWorktreeWithExplicitRules)
    const botWorkRulesContext = vi.fn(async () => explicitRules)
    const h = await createWorktreeAndBotRoleHarness({
      worktreeCreateDefault: async () => null,
      botWorkContext,
      botWorkRulesContext,
    })

    const local = await h.sessions.createBotWorkSession({
      projectPath: h.repoDir,
      agentId: 'codex',
      model: null,
      prompt: 'Audit file lengths',
      title: 'Local non-git audit',
      level: 'read',
      worktree: false,
      bot: {
        botId: 'bot-1',
        role: 'work',
        requestId: 'req-ro-rules',
        sourceKind: 'main',
      },
    })
    await vi.waitFor(() => expect(h.newSessionCalls).toHaveLength(1))
    expect(local.worktree).toBe(false)
    expect(botWorkContext).not.toHaveBeenCalled()
    expect(botWorkRulesContext).toHaveBeenCalledWith('bot-1', local.sessionId)
    const localAppend = h.newSessionCalls[0]?.options?.systemPromptAppend ?? ''
    expect(localAppend).toContain('<kettu-bot-work-rules>')
    expect(localAppend).toContain('Keep files under 500 lines.')
    expect(localAppend).not.toContain('report_delivery')
    expect(localAppend).not.toContain('<kettu-bot-work>')

    const remote = await h.sessions.create(
      {
        agentId: 'codex',
        projectPath: h.repoDir,
        prompt: [{ type: 'text', text: 'Update plain script' }],
        title: 'Remote non-git fallback',
        scope: { level: 'commands', web: true },
        permissionMode: 'full-access',
        worktree: { base: 'HEAD' },
        bot: {
          botId: 'bot-1',
          role: 'work',
          requestId: 'req-remote-non-git-rules',
          homeHostId: 'host-home',
          sourceKind: 'main',
        },
        botContext: remoteWorktreeWithExplicitRules,
      },
      'remote-port',
    )
    await vi.waitFor(() => expect(h.newSessionCalls).toHaveLength(2))
    expect(remote.worktree).toBeUndefined()
    const remoteAppend = h.newSessionCalls[1]?.options?.systemPromptAppend ?? ''
    expect(remoteAppend).toContain('<kettu-bot-work-rules>')
    expect(remoteAppend).toContain('Keep files under 500 lines.')
    expect(remoteAppend).not.toContain('report_delivery')
    expect(remoteAppend).not.toContain('Open a PR into dev.')
  })
})

describe('Worktree baseBranch forwarding, base normalization, and resilient discard (#7492)', () => {
  it('forwards explicit baseBranch from startFromTool, createBotWorkSession, and remote bot sessions.create while recording normalized baseBranch', async () => {
    const createDefaultCalls: Array<Record<string, unknown>> = []
    let seq = 0
    const h = await createWorktreeAndBotRoleHarness({
      worktreeCreateDefault: async (projectPath, request) => {
        createDefaultCalls.push({ projectPath, ...request })
        const idx = ++seq
        const wtPath = path.join(projectPath, '..', `wt-base-${idx}`)
        await mkdir(wtPath, { recursive: true })
        return {
          path: wtPath,
          branch: `kettu/base-${idx}`,
          base: request.base ?? 'origin/dev',
          baseOid: 'c'.repeat(40),
        }
      },
    })

    const parent = await h.sessions.create(
      { agentId: 'codex', projectPath: h.repoDir, title: 'Parent' },
      'win-1',
    )
    await h.sessions.startFromTool(parent.id, {
      prompt: 'Branch off release/v1',
      options: {},
      worktree: true,
      baseBranch: 'release/v1',
      report: false,
    })
    expect(h.worktreeCreateCalls[0]?.request.base).toBe('release/v1')

    // Local Bot work session: omitted baseBranch returns normalized source base (`origin/dev` -> `dev`).
    const localDefault = await h.sessions.createBotWorkSession({
      projectPath: h.repoDir,
      agentId: 'codex',
      model: null,
      prompt: 'Fix on dev',
      title: 'Fix on dev',
      level: 'full',
      worktree: true,
      bot: { botId: 'bot-1', role: 'work', requestId: 'req-dev-1', sourceKind: 'main' },
    })
    expect(localDefault.baseBranch).toBe('dev')
    expect(createDefaultCalls[0]?.base).toBeUndefined()
    expect((await h.sessions.botWorkChange(localDefault.sessionId))?.base).toBe('dev')

    // Local Bot work session: explicit baseBranch is forwarded and normalized.
    const localExplicit = await h.sessions.createBotWorkSession({
      projectPath: h.repoDir,
      agentId: 'codex',
      model: null,
      prompt: 'Fix on release',
      title: 'Fix on release',
      level: 'full',
      worktree: true,
      baseBranch: 'refs/heads/release/v2',
      bot: { botId: 'bot-1', role: 'work', requestId: 'req-rel-1', sourceKind: 'main' },
    })
    expect(localExplicit.baseBranch).toBe('release/v2')
    expect(createDefaultCalls[1]?.base).toBe('refs/heads/release/v2')
    expect((await h.sessions.botWorkChange(localExplicit.sessionId))?.base).toBe('release/v2')

    // Remote Bot sessions.create: sentinel `base: 'HEAD'` omits explicit base; explicit branch is forwarded.
    await h.sessions.create(
      {
        agentId: 'codex',
        projectPath: h.repoDir,
        prompt: [{ type: 'text', text: 'Remote default' }],
        title: 'Remote default',
        scope: { level: 'commands', web: true },
        permissionMode: 'full-access',
        worktree: { base: 'HEAD' },
        bot: {
          botId: 'bot-1',
          role: 'work',
          requestId: 'req-rem-default',
          homeHostId: 'host-home',
          sourceKind: 'main',
        },
      },
      'remote-port',
    )
    expect(createDefaultCalls[2]?.base).toBeUndefined()

    await h.sessions.create(
      {
        agentId: 'codex',
        projectPath: h.repoDir,
        prompt: [{ type: 'text', text: 'Remote explicit' }],
        title: 'Remote explicit',
        scope: { level: 'commands', web: true },
        permissionMode: 'full-access',
        worktree: { base: 'dev' },
        bot: {
          botId: 'bot-1',
          role: 'work',
          requestId: 'req-rem-dev',
          homeHostId: 'host-home',
          sourceKind: 'main',
        },
      },
      'remote-port',
    )
    expect(createDefaultCalls[3]?.base).toBe('dev')
  })

  it('removeBotWorktree discard tolerates externally deleted worktree/branch, missing repo dir, and mid-remove races', async () => {
    let inspectMode: 'gone' | 'enoent' | 'race' = 'gone'
    let inspectCount = 0
    let removeCount = 0
    let seq = 0
    const h = await createWorktreeAndBotRoleHarness({
      worktreeCreateDefault: async (projectPath) => {
        const idx = ++seq
        const wtPath = path.join(projectPath, '..', `wt-discard-${idx}`)
        await mkdir(wtPath, { recursive: true })
        return {
          path: wtPath,
          branch: `kettu/discard-${idx}`,
          base: 'dev',
          baseOid: 'd'.repeat(40),
        }
      },
      worktreeInspect: async () => {
        inspectCount += 1
        if (inspectMode === 'enoent') {
          throw new HostError('git_error', 'git rev-parse: ENOENT no such file or directory')
        }
        if (inspectMode === 'race' && inspectCount === 1) {
          return {
            exists: true,
            branchExists: true,
            head: 'd'.repeat(40),
            uncommitted: 0,
            unpushed: 0,
            merged: false,
          }
        }
        return {
          exists: false,
          branchExists: false,
          head: null,
          uncommitted: 0,
          unpushed: 0,
          merged: false,
        }
      },
      worktreeRemove: async () => {
        removeCount += 1
        throw new HostError('conflict', 'Worktree changed since inspected')
      },
    })

    // A discard is refused while the first turn still runs.
    const ended = (id: string) =>
      vi.waitFor(() => expect(h.sessions.summary(id).status).toBe('ready'))

    // 1. Already gone on disk and branch -> marks removed and returns 'gone'.
    inspectMode = 'gone'
    const goneSess = await h.sessions.createBotWorkSession({
      projectPath: h.repoDir,
      agentId: 'codex',
      model: null,
      prompt: 'Task 1',
      title: 'Task 1',
      level: 'full',
      worktree: true,
      bot: { botId: 'bot-1', role: 'work', requestId: 'req-d1', sourceKind: 'main' },
    })
    await ended(goneSess.sessionId)
    expect(await h.sessions.removeBotWorktree(goneSess.sessionId, 'discarded')).toBe('gone')
    expect(h.sessions.worktreeState(goneSess.sessionId)).toBe('removed')

    // 2. Project directory renamed/moved (ENOENT during inspect) -> marks removed and returns 'gone'.
    inspectMode = 'enoent'
    const movedSess = await h.sessions.createBotWorkSession({
      projectPath: h.repoDir,
      agentId: 'codex',
      model: null,
      prompt: 'Task 2',
      title: 'Task 2',
      level: 'full',
      worktree: true,
      bot: { botId: 'bot-1', role: 'work', requestId: 'req-d2', sourceKind: 'main' },
    })
    await ended(movedSess.sessionId)
    expect(await h.sessions.removeBotWorktree(movedSess.sessionId, 'discarded')).toBe('gone')
    expect(h.sessions.worktreeState(movedSess.sessionId)).toBe('removed')

    // 3. Worktree deleted externally between inspect and remove -> conflict triggers re-inspect -> 'gone'.
    inspectMode = 'race'
    inspectCount = 0
    removeCount = 0
    const raceSess = await h.sessions.createBotWorkSession({
      projectPath: h.repoDir,
      agentId: 'codex',
      model: null,
      prompt: 'Task 3',
      title: 'Task 3',
      level: 'full',
      worktree: true,
      bot: { botId: 'bot-1', role: 'work', requestId: 'req-d3', sourceKind: 'main' },
    })
    await ended(raceSess.sessionId)
    expect(await h.sessions.removeBotWorktree(raceSess.sessionId, 'discarded')).toBe('gone')
    expect(removeCount).toBe(1)
    expect(inspectCount).toBe(2)
    expect(h.sessions.worktreeState(raceSess.sessionId)).toBe('removed')
  })

  it('attaches sessions.create({ worktree: { path } }) to verified linked worktrees of the same project and rejects others', async () => {
    const baseOid = 'b'.repeat(40)
    let linkedPath = ''
    let otherProjectWt = ''
    const h = await createWorktreeAndBotRoleHarness({
      resolveLinkedWorktree: async (target) => {
        if (target === linkedPath) {
          return {
            kind: 'linked_worktree',
            mainRepoPath: h.repoDir,
            worktreePath: linkedPath,
            requestedPath: linkedPath,
            branch: 'fix/money',
            headOid: baseOid,
            base: 'main',
            baseOid,
            bareMain: false,
          }
        }
        if (target === otherProjectWt) {
          return {
            kind: 'linked_worktree',
            mainRepoPath: path.join(path.dirname(h.repoDir), 'other-repo'),
            worktreePath: otherProjectWt,
            requestedPath: otherProjectWt,
            branch: 'fix/other',
            headOid: baseOid,
            base: 'main',
            baseOid,
            bareMain: false,
          }
        }
        return { kind: 'not_linked_worktree' }
      },
    })

    linkedPath = path.join(h.wtRoot, 'atlas-money')
    otherProjectWt = path.join(h.wtRoot, 'other-wt')
    const plainDir = path.join(h.wtRoot, 'not-a-wt')
    await mkdir(linkedPath, { recursive: true })
    await mkdir(otherProjectWt, { recursive: true })
    await mkdir(plainDir, { recursive: true })

    // Verified linked worktree owned by the project succeeds cleanly.
    const created = await h.sessions.create({
      agentId: 'codex',
      projectPath: h.repoDir,
      worktree: { path: linkedPath },
    })
    expect(created.worktree?.path).toBe(linkedPath)
    expect(created.worktree?.branch).toBe('fix/money')

    // Linked worktree belonging to another repository is rejected with invalid_params.
    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.repoDir,
        worktree: { path: otherProjectWt },
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    // Plain folder that is not a linked worktree is rejected with not_found.
    await expect(
      h.sessions.create({
        agentId: 'codex',
        projectPath: h.repoDir,
        worktree: { path: plainDir },
      }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })
})
