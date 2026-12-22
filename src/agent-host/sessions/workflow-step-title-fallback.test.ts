import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'

const WORKFLOW_SYSTEM_PROMPT =
  'You are doing one step of a task that Kettu runs through the workflow "Bug Fix". ' +
  'Kettu moves the task along the workflow; call report_step when done.\n\n## The task\nFix login timeout.'
const POLLUTED_SLICE = 'You are doing one step of a task that Kettu runs through the'

describe('workflow step title fallback (#6823)', () => {
  let tmpDir: string
  let projectDir: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-step-title-fallback-'))
    projectDir = path.join(tmpDir, 'project')
    await mkdir(projectDir, { recursive: true })
  })

  afterEach(async () => {
    for (const manager of managers.splice(0)) {
      manager.shutdown()
      await manager.flush()
    }
    await rm(tmpDir, { recursive: true, force: true })
  })

  function createHarness(options: { lightReplies?: string[]; sessionTitles?: boolean } = {}) {
    const replies = [...(options.lightReplies ?? [])]
    let seq = 0
    const logged: string[] = []
    const diagnostics = new Diagnostics()
    const origLog = diagnostics.log.bind(diagnostics)
    diagnostics.log = (level, message) => {
      logged.push(message)
      origLog(level, message)
    }
    const configState: ConfigOption[] = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'default',
        choices: [
          { value: 'default', name: 'Default' },
          { value: 'acceptEdits', name: 'Accept edits' },
        ],
      },
    ]
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      hiddenSessions: true,
      register: () => {},
      unregister: () => {},
      newSession: async () => ({
        sessionId: `acp-step-${++seq}`,
        config: configState.map((option) => ({ ...option })),
        commands: [],
      }),
      setConfigOption: async (_sid: string, optionId: string, value: string | boolean) =>
        configState.map((option) =>
          option.id === optionId ? { ...option, value: String(value) } : { ...option },
        ),
      loadSession: async () => ({ config: [], commands: [] }),
      prompt: async () => ({
        stopReason: 'end_turn' as StopReason,
        tokens: null,
        models: [],
      }),
      collect: async () => [replies.shift() ?? 'Sorry, I cannot return JSON.'],
      cancel: async () => {},
      closeSession: async () => {},
      removeHidden: async () => {},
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
    const file = sessionsFile(tmpDir, () => {})
    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        ids: () => ['claude-code'],
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({
          installed: true,
          enabled: true,
          capabilities: runtime.init.capabilities,
          limits: [],
        }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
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
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file,
      returned: returnedFile(tmpDir, () => {}),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(tmpDir, 'reports'),
      diagnostics,
      git: () => null,
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () =>
        ({
          defaultAgent: 'claude-code',
          sessionTitles: options.sessionTitles ?? true,
          lightModel: { mode: 'auto' },
          locale: 'en',
          startModes: {},
        }) as never,
    })
    managers.push(sessions)
    return { sessions, file, logged }
  }

  it('never slices raw workflow system prompt when createStep gets title: null and titleStep fails with non-JSON output', async () => {
    const { sessions, logged } = createHarness({
      lightReplies: [
        'Plain text without any JSON object at all',
        JSON.stringify({ 0: POLLUTED_SLICE }),
        JSON.stringify({ 0: '[01 Investigate] Audit auth timeout' }),
      ],
    })
    await sessions.load()

    const created = await sessions.createStep({
      agentId: 'claude-code',
      projectPath: projectDir,
      worktree: null,
      prepare: false,
      options: {},
      prompt: WORKFLOW_SYSTEM_PROMPT,
      title: null,
      task: {
        taskId: 't-1',
        stepId: 'investigate',
        roundId: 'r-1',
        stepIndex: 1,
        stepName: 'Investigate',
        stepPrefix: '01 Investigate',
        round: 1,
        workflowShortName: 'Bug Fix',
        taskTitle: 'Fix login timeout',
        stepMode: 'auto',
        generatedTitle: null,
      },
    })

    // Step creation immediately uses task + step fallback instead of slicing the workflow prompt.
    expect(created.title).toBe('Fix login timeout · Investigate')
    expect(created.title).not.toContain('You are doing one step')
    expect(sessions.title(created.id)).toBe('Fix login timeout · Investigate')

    // 1. Lightweight model returns non-JSON: titleStep logs and falls back without polluting title.
    const failedTitle = await sessions.titleStep({
      sessionId: created.id,
      agentId: 'claude-code',
      stepName: 'Investigate',
      summary: 'Checked auth logs and timeout configuration.',
    })
    expect(failedTitle).toBeNull()
    expect(sessions.title(created.id)).toBe('Fix login timeout · Investigate')
    expect(sessions.summary(created.id).title).toBe('Fix login timeout · Investigate')
    expect(
      logged.some((message) =>
        message.includes(
          'Could not title a workflow step: its reply holds no JSON object of titles',
        ),
      ),
    ).toBe(true)

    // 2. Model echoing the raw workflow prompt inside JSON is also rejected.
    const echoedPrompt = await sessions.titleStep({
      sessionId: created.id,
      agentId: 'claude-code',
      stepName: 'Investigate',
      summary: 'Checked auth logs and timeout configuration.',
    })
    expect(echoedPrompt).toBeNull()
    expect(sessions.title(created.id)).toBe('Fix login timeout · Investigate')

    // 3. Updating taskTitle refreshes the fallback title while no generatedTitle is set.
    sessions.updateTaskMeta(created.id, { taskTitle: 'Auth timeout bug' })
    expect(sessions.title(created.id)).toBe('Auth timeout bug · Investigate')

    // 4. Valid JSON reply applies the dynamic suffix, and clearing it restores task + step fallback.
    const okTitle = await sessions.titleStep({
      sessionId: created.id,
      agentId: 'claude-code',
      stepName: 'Investigate',
      summary: 'Found stale socket keep-alive causing login timeout.',
    })
    expect(okTitle).toBe('Audit auth timeout')
    sessions.updateTaskMeta(created.id, { generatedTitle: okTitle })
    expect(sessions.title(created.id)).toBe('Audit auth timeout')

    sessions.rename(created.id, null)
    expect(sessions.title(created.id)).toBe('Auth timeout bug · Investigate')
  })

  it('falls back to workflowShortName and step name when taskTitle is absent, and heals polluted persisted titles on load', async () => {
    const { sessions: first } = createHarness()
    await first.load()

    const wfFallback = await first.createStep({
      agentId: 'claude-code',
      projectPath: projectDir,
      worktree: null,
      prepare: false,
      options: {},
      prompt: WORKFLOW_SYSTEM_PROMPT,
      title: null,
      task: {
        taskId: 't-2',
        stepId: 'verify',
        roundId: 'r-1',
        stepIndex: 2,
        stepPrefix: '02 Verify',
        round: 1,
        workflowShortName: 'Release',
        generatedTitle: null,
      },
    })
    expect(wfFallback.title).toBe('Release · Verify')
    first.shutdown()
    await first.flush()

    // Simulate a persisted step session written by an older version with a raw system prompt title.
    const now = Date.now()
    const seededFile = sessionsFile(tmpDir, () => {})
    seededFile.save({
      version: 1,
      sessions: [
        {
          id: 'legacy-polluted-step',
          agentId: 'claude-code',
          acpSessionId: 'acp-legacy-1',
          projectPath: projectDir,
          title: POLLUTED_SLICE,
          titleSource: 'given',
          createdAt: now,
          updatedAt: now,
          lastViewedAt: now,
          parentId: null,
          origin: 'task',
          task: {
            taskId: 't-legacy',
            stepId: 'design',
            roundId: 'r-1',
            stepIndex: 1,
            stepPrefix: '01 Design',
            round: 1,
            workflowShortName: 'Feature',
            taskTitle: 'Redesign sidebar',
            generatedTitle: null,
          },
          description: null,
          branch: null,
        },
      ],
    })
    await seededFile.flush()

    const { sessions: reloaded, file: reloadedFile } = createHarness()
    await reloaded.load()
    expect(reloaded.title('legacy-polluted-step')).toBe('Redesign sidebar · Design')
    expect(reloaded.summary('legacy-polluted-step').title).toBe('Redesign sidebar · Design')

    await reloaded.flush()
    const saved = await reloadedFile.load()
    expect(saved.sessions.find((s) => s.id === 'legacy-polluted-step')?.title).toBe(
      'Redesign sidebar · Design',
    )
  })
})
