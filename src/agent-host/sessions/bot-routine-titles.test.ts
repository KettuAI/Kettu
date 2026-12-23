import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { Routine } from '@shared/routines'
import type { StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { RoutineSessionHooksRef } from '../routines/hooks'
import { RoutinesManager } from '../routines/manager'
import type { ScratchFolders } from '../scratch'
import { titleMessageText } from '../session-titles'
import { titleWithoutAhead } from '../session-updates'
import { SessionManager } from '../sessions'
import { fallbackTitle } from './titles'
import type { SessionEvents } from './deps'
import { returnedFile, routinesFile, sessionsFile, type SessionRecord } from '../storage'

const header = (routine: string): string =>
  [
    `<kettu-bot-routine bot="Dev Manager" handle="@dev" routine="${routine}">`,
    'Role instructions:\nLead the team.',
    'Note: This run was triggered automatically by a scheduled Routine.',
    '</kettu-bot-routine>',
  ].join('\n')

/** The title earlier versions kept: the prompt's first line cut to 60 characters. */
const oldTitle = (routine: string): string =>
  Array.from(header(routine).split('\n')[0]!).slice(0, 60).join('').trimEnd()

const BOT = {
  botId: 'bot-1',
  role: 'work' as const,
  requestId: 'req-1',
  homeHostId: null,
  botName: 'Dev Manager',
  botHandle: 'dev',
  sourceKind: 'routine' as const,
}

describe('titles of Bot routine sessions (#9266)', () => {
  let tmpDir: string
  let projectDir: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-routine-titles-'))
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

  function createHarness() {
    let seq = 0
    const summaries: SessionSummary[] = []
    const runtime = {
      agentId: 'claude-code' as const,
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection: {
        isClosed: false,
        closed: new Promise<void>(() => {}),
        hiddenSessions: true,
        register: () => {},
        unregister: () => {},
        newSession: async () => ({ sessionId: `acp-${++seq}`, config: [], commands: [] }),
        loadSession: async () => ({ config: [], commands: [] }),
        prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
        cancel: async () => {},
        closeSession: async () => {},
        removeHidden: async () => {},
      },
    }
    const hooks: RoutineSessionHooksRef = { current: null }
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
      routine: hooks,
      reportsDir: path.join(tmpDir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, {
        get: (_target, prop) =>
          prop === 'summary' ? (summary: SessionSummary) => summaries.push(summary) : () => {},
      }),
      settings: () =>
        ({ defaultAgent: 'claude-code', sessionTitles: false, startModes: {} }) as never,
    })
    managers.push(sessions)
    const routines = new RoutinesManager({
      userDataPath: tmpDir,
      file: routinesFile(tmpDir, () => {}),
      threads: null,
      sessions: {
        createRun: (params) => sessions.createRun(params),
        cancel: (id) => sessions.cancel(id),
        delete: (id) => sessions.delete(id),
        has: (id) => sessions.has(id),
        runHold: () => null,
        settledRunHold: async () => null,
        summary: (id) => (sessions.has(id) ? sessions.summary(id) : null),
      },
      agents: {
        limits: () => [],
        modelOption: () => undefined,
        readLimits: async () => {},
        name: () => 'Claude Code',
      },
      bots: {
        resolveAgent: () => ({ agentId: 'claude-code', options: [] }),
        prepareRun: async (_botId: string, routine: Routine) => ({
          ok: true,
          scope: routine.scope,
          level: 'read',
          prompt: `${header(routine.name)}\n\n${routine.prompt}`,
          worktree: false,
          bot: BOT,
        }),
        recordRun: async () => {},
        notifyRunEnded: async () => {},
      } as never,
      log: () => {},
      events: {
        changed: (routine) => sessions.refreshRoutineTitles(routine.id),
        removed: (routineId) => sessions.refreshRoutineTitles(routineId),
        run: () => {},
        working: () => {},
        attention: () => {},
        paused: () => {},
      },
      resolveProject: async (folder) => folder,
      timeZone: () => 'UTC',
    })
    hooks.current = routines.hooks
    const createRoutine = (name: string) =>
      routines.create({
        name,
        prompt: 'Summarize the open issues',
        agentId: 'claude-code',
        projectPath: projectDir,
        botId: 'bot-1',
        options: [],
        trigger: {
          kind: 'schedule',
          schedule: { kind: 'weekly', days: [1], time: '09:00' },
        },
        scope: { level: 'read', web: false },
        timeLimitMinutes: 60,
      } as never)
    return { sessions, routines, file, summaries, createRoutine }
  }

  const record = (id: string, routineId: string, patch: Partial<SessionRecord>): SessionRecord => ({
    id,
    agentId: 'claude-code',
    acpSessionId: `acp-${id}`,
    projectPath: projectDir,
    title: null,
    parentId: null,
    origin: 'routine',
    routine: { routineId, runId: `run-${id}`, trigger: 'schedule', scheduledFor: 1 },
    bot: BOT,
    lastViewedAt: null,
    description: null,
    branch: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...patch,
  })

  it('titles a new run with the name of its routine', async () => {
    const { sessions, routines, summaries, createRoutine } = createHarness()
    await sessions.load()
    await routines.load()
    const names = ['Nightly triage', `"A" <b> & ${'long '.repeat(20)}end`]
    for (const name of names) {
      const routine = await createRoutine(name)
      const run = await routines.runNow(routine.id)
      const id = await vi.waitFor(() => {
        const found = summaries.findLast((item) => item.routine?.runId === run.id)
        expect(found).toBeDefined()
        return found!.id
      })
      expect(sessions.title(id)).toBe(name)
    }
  })

  it('reads the titles earlier versions cut from the prompt as the name of the routine', async () => {
    const first = createHarness()
    await first.routines.load()
    const routine = await first.createRoutine('Nightly triage')
    const records = [
      record('old', routine.id, { title: oldTitle('Nightly triage') }),
      record('gone', 'r-deleted', { title: oldTitle('Removed') }),
      record('gone-text', 'r-deleted', { title: `${header('Removed')}\n\nCheck the build` }),
      record('renamed', routine.id, { title: oldTitle('Nightly triage'), customTitle: 'Mine' }),
      record('renamed-tag', routine.id, { customTitle: '<kettu-bot-routine bot="x"> notes' }),
      record('by-agent', routine.id, { title: 'Three issues need you', titleSource: 'agent' }),
    ]
    first.file.save({ version: 1, sessions: records })
    await first.file.flush()

    const { sessions, routines, file, summaries } = first
    await sessions.load()
    const titles = () =>
      Object.fromEntries(records.map(({ id }) => [id, sessions.summary(id).title]))
    expect(titles()).toEqual({
      old: 'Nightly triage',
      gone: null,
      'gone-text': 'Check the build',
      renamed: 'Mine',
      'renamed-tag': '<kettu-bot-routine bot="x"> notes',
      'by-agent': 'Three issues need you',
    })
    expect(sessions.inboxSessionMeta('old')?.taskTitle).toBe('Nightly triage')
    expect((await sessions.snapshot('old')).session.title).toBe('Nightly triage')

    summaries.length = 0
    await routines.update(routine.id, { name: 'Morning triage' })
    expect(titles()).toMatchObject({ old: 'Morning triage', renamed: 'Mine' })
    expect(summaries).toContainEqual(
      expect.objectContaining({ id: 'old', title: 'Morning triage' }),
    )

    // Only reading changes: what is stored stays as it was.
    await sessions.flush()
    const stored = (await file.load()).sessions.find((item) => item.id === 'old')
    expect(stored?.title).toBe(oldTitle('Nightly triage'))
  })

  it("keeps the blocks Kettu heads a session's first message with out of its title", () => {
    const blocks = [
      header('Say "hi" > now'),
      '<kettu-external-trigger channel="Slack" sender="Li">\nRole\n</kettu-external-trigger>',
      '<kettu-webhook bot="Dev" handle="@dev" entry="CI" level="read">\nRole\n</kettu-webhook>',
      '<kettu-webhook-request delivery="1" method="POST">\n{}\n</kettu-webhook-request>',
      '<kettu-bot-work>\nYou work for a Bot.\n</kettu-bot-work>',
    ]
    for (const block of blocks) {
      const content = [{ type: 'text' as const, text: `${block}\n\nCheck the build\nand more` }]
      expect(fallbackTitle(content)).toBe('Check the build')
      expect(titleMessageText(content)).toBe('Check the build\nand more')
      expect(titleWithoutAhead(`${block} Check the build`)).toBe('Check the build')
      expect(titleWithoutAhead(block.slice(0, 40))).toBe('')
    }
    expect(titleWithoutAhead('<kettu-webhook> parsing fails')).toBe('<kettu-webhook> parsing fails')
    expect(titleWithoutAhead('Fix <kettu-bot-routine bot="x"> leak')).toBe(
      'Fix <kettu-bot-routine bot="x"> leak',
    )
  })
})
