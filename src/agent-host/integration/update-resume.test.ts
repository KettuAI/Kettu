import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  agent,
  methods,
  type AgentContext,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { ThreadEntry } from '@shared/thread'
import { UPDATE_RESUME_FILE, UPDATE_RESUME_MAX_AGE_MS } from '@shared/update-resume'
import { saveUpdateResume } from '../../main/update-resume'
import { inProcessTransport } from '../acp/connection'
import type { ExitInfo } from '../agent-process'
import type { AgentLauncher } from '../agents'
import { consumeUpdateResume } from '../update-resume'
import { startTestHost, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await tempFolder(prefix)
  tempDirs.push(dir)
  return dir
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

function makeHostSettings(overrides: Partial<HostSettings> = {}): HostSettings {
  return {
    locale: 'en',
    agents: { 'fake-agent': { enabled: true } },
    addedAgents: DEFAULT_SETTINGS.addedAgents,
    disabledAgents: DEFAULT_SETTINGS.disabledAgents,
    proxy: DEFAULT_SETTINGS.proxy,
    git: DEFAULT_SETTINGS.git,
    mcp: DEFAULT_SETTINGS.mcp,
    marketplace: DEFAULT_SETTINGS.marketplace,
    startModes: DEFAULT_SETTINGS.startModes,
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    initialSetupDone: true,
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
    ...overrides,
  }
}

function userEntriesOf(entries: readonly ThreadEntry[]): Extract<ThreadEntry, { kind: 'user' }>[] {
  return entries.filter((entry): entry is Extract<ThreadEntry, { kind: 'user' }> => {
    return entry.kind === 'user'
  })
}

function runningSessionsPath(userDataPath: string): string {
  return path.join(userDataPath, 'state', 'running-sessions.json')
}

describe('consumeUpdateResume one-shot semantics', () => {
  it('atomically consumes a valid file once and deletes it before returning', async () => {
    const dir = await makeTempDir('kettu-consume-')
    const now = Date.UTC(2026, 10, 27, 15, 0, 0)
    await saveUpdateResume(dir, {
      fromVersion: '0.1.28',
      now,
      sessions: [
        { sessionId: 's1', waitingForUser: false },
        { sessionId: 's2', waitingForUser: true },
        { sessionId: 's3', waitingForUser: false, waitingBackground: true },
      ],
    })

    const first = await consumeUpdateResume(dir, { now: now + 5_000 })
    expect(first).toEqual({
      version: 1,
      createdAt: now,
      fromVersion: '0.1.28',
      sessions: [
        { sessionId: 's1', waitingForUser: false },
        { sessionId: 's2', waitingForUser: true },
        { sessionId: 's3', waitingForUser: false, waitingBackground: true },
      ],
    })
    expect(await fileExists(path.join(dir, UPDATE_RESUME_FILE))).toBe(false)

    // Second launch sees nothing and never triggers again.
    const second = await consumeUpdateResume(dir, { now: now + 6_000 })
    expect(second).toBeNull()
  })

  it('drops stale, far-future, or malformed records and removes the file', async () => {
    const dir = await makeTempDir('kettu-stale-')
    const now = Date.UTC(2026, 10, 27, 15, 0, 0)

    await saveUpdateResume(dir, {
      fromVersion: '0.1.28',
      now: now - UPDATE_RESUME_MAX_AGE_MS - 1_000,
      sessions: [{ sessionId: 's-stale', waitingForUser: false }],
    })
    expect(await consumeUpdateResume(dir, { now })).toBeNull()
    expect(await fileExists(path.join(dir, UPDATE_RESUME_FILE))).toBe(false)

    await writeFile(path.join(dir, UPDATE_RESUME_FILE), '{not-valid-json', 'utf8')
    expect(await consumeUpdateResume(dir, { now })).toBeNull()
    expect(await fileExists(path.join(dir, UPDATE_RESUME_FILE))).toBe(false)

    await writeFile(
      path.join(dir, UPDATE_RESUME_FILE),
      JSON.stringify({ version: 2, createdAt: now, fromVersion: '0.1.28', sessions: [] }),
      'utf8',
    )
    expect(await consumeUpdateResume(dir, { now })).toBeNull()
    expect(await fileExists(path.join(dir, UPDATE_RESUME_FILE))).toBe(false)
  })
})

describe('AgentHost interrupted session detection and explicit recovery (#3452)', () => {
  it('flags update-interrupted sessions without auto-rerunning and supports explicit resume, dismiss, and follow-up clearing', async () => {
    const dir = await makeTempDir('kettu-resume-e2e-')
    const project = path.join(dir, 'project')
    await mkdir(project, { recursive: true })

    const host1 = await startTestHost({ userDataPath: dir, projectDir: project })
    hosts.push(host1)
    const win1 = host1.connect()

    const createReady = async () => {
      const { id } = await win1.request('sessions.create', {
        agentId: 'fake-agent',
        projectPath: host1.project,
      })
      await win1.open(id)
      await win1.untilStatus(id, 'ready')
      return id
    }

    const runningA = await createReady()
    const runningB = await createReady()
    const idleDone = await createReady()
    const backgroundIdle = await createReady()
    const waitingApproval = await createReady()

    // idleDone finishes normally before restart.
    await win1.request('sessions.prompt', {
      sessionId: idleDone,
      content: [{ type: 'text', text: 'Quick hello' }],
    })
    await win1.untilEntry(idleDone, (entry) => entry.kind === 'turn_end')
    await win1.untilStatus(idleDone, 'ready')

    // backgroundIdle starts a background command and returns to idle ready state.
    await win1.request('sessions.prompt', {
      sessionId: backgroundIdle,
      content: [{ type: 'text', text: '/background' }],
    })
    await win1.untilEntry(backgroundIdle, (entry) => entry.kind === 'turn_end')
    await win1.untilStatus(backgroundIdle, 'ready')

    // runningA and runningB stay actively running.
    await win1.request('sessions.prompt', {
      sessionId: runningA,
      content: [{ type: 'text', text: '/cancel' }],
    })
    await win1.request('sessions.prompt', {
      sessionId: runningB,
      content: [{ type: 'text', text: '/cancel' }],
    })
    await win1.untilStatus(runningA, 'running')
    await win1.untilStatus(runningB, 'running')

    // waitingApproval blocks waiting on user permission.
    await win1.request('sessions.prompt', {
      sessionId: waitingApproval,
      content: [{ type: 'text', text: '/permission' }],
    })
    await win1.untilStatus(waitingApproval, 'awaiting_permission')

    // Verify exact pre-update capture snapshot.
    const captured = host1.host.sessions.interruptedByUpdate()
    expect(captured).toHaveLength(3)
    expect(captured).toEqual(
      expect.arrayContaining([
        { sessionId: runningA, waitingForUser: false },
        { sessionId: runningB, waitingForUser: false },
        { sessionId: waitingApproval, waitingForUser: true },
      ]),
    )
    expect(captured.some((item) => item.sessionId === idleDone)).toBe(false)
    expect(captured.some((item) => item.sessionId === backgroundIdle)).toBe(false)

    // Persist manifest as main does right before shutting down for an immediate update.
    await saveUpdateResume(dir, { fromVersion: '0.1.38', sessions: captured })
    await host1.stop()

    // Launch 2: after update restart.
    const host2 = await startTestHost({ userDataPath: dir, projectDir: project })
    hosts.push(host2)
    expect(await fileExists(path.join(dir, UPDATE_RESUME_FILE))).toBe(false)
    await host2.host.updateResumeReady()

    const win2 = host2.connect()
    const summaries = await win2.request('sessions.list', {})
    const byId = new Map(summaries.map((item) => [item.id, item]))

    // Affected user sessions are marked with reason='update' and NEVER auto-run.
    expect(byId.get(runningA)?.interrupted).toMatchObject({
      reason: 'update',
      fromVersion: '0.1.38',
    })
    expect(byId.get(runningA)?.interrupted?.waitingForUser).toBeUndefined()
    expect(byId.get(runningB)?.interrupted).toMatchObject({
      reason: 'update',
      fromVersion: '0.1.38',
    })
    expect(byId.get(waitingApproval)?.interrupted).toMatchObject({
      reason: 'update',
      fromVersion: '0.1.38',
      waitingForUser: true,
    })
    expect(byId.get(idleDone)?.interrupted).toBeUndefined()
    expect(byId.get(backgroundIdle)?.interrupted).toBeUndefined()

    // Verify no automatic prompt was sent on startup.
    await win2.open(runningA)
    expect(userEntriesOf(win2.entries(runningA))).toHaveLength(1)

    // Forking an interrupted session does not inherit the interrupted marker.
    const forked = await win2.request('sessions.fork', { sessionId: runningA })
    expect(forked.interrupted).toBeUndefined()

    // Explicit one-click resume on runningA sends a side-effect-safe continuation prompt and clears the marker.
    const resumed = await win2.request('sessions.resumeInterrupted', { sessionId: runningA })
    expect(resumed).toEqual({ resumed: true })
    await win2.untilEntry(
      runningA,
      (entry) => entry.kind === 'turn_end' && entry.stopReason === 'end_turn',
    )
    await win2.untilStatus(runningA, 'ready')

    const promptsA = userEntriesOf(win2.entries(runningA))
    expect(promptsA).toHaveLength(2)
    expect(promptsA[1]).toMatchObject({
      kettu: true,
      from: {
        sessionId: '',
        title: '',
        report: false,
        event: { kind: 'resumed', reason: 'update', version: '0.0.0-test' },
      },
    })
    const resumeContent = promptsA[1]!.content[0]
    expect(resumeContent?.type).toBe('text')
    if (resumeContent?.type === 'text') {
      expect(resumeContent.text).toContain('install an update')
      expect(resumeContent.text).toContain('avoid repeating any already-completed side effects')
    }
    expect(win2.summary(runningA)?.interrupted).toBeUndefined()

    // Calling resumeInterrupted again after it was cleared is a safe no-op.
    expect(await win2.request('sessions.resumeInterrupted', { sessionId: runningA })).toEqual({
      resumed: false,
    })

    // Dismissing an unopened (non-live) session clears its marker without sending any prompt.
    await win2.request('sessions.dismissInterrupted', { sessionId: runningB })
    expect(win2.summary(runningB)?.interrupted).toBeUndefined()
    await win2.open(runningB)
    expect(userEntriesOf(win2.entries(runningB))).toHaveLength(1)

    // Sending a manual follow-up prompt on waitingApproval also clears its interrupted marker.
    await win2.open(waitingApproval)
    await win2.request('sessions.prompt', {
      sessionId: waitingApproval,
      content: [{ type: 'text', text: 'Proceed with step 2' }],
    })
    await win2.untilStatus(waitingApproval, 'ready')
    expect(win2.summary(waitingApproval)?.interrupted).toBeUndefined()

    await host2.stop()

    // Launch 3: ordinary restart never re-marks cleared sessions.
    const host3 = await startTestHost({ userDataPath: dir, projectDir: project })
    hosts.push(host3)
    const win3 = host3.connect()
    const summaries3 = await win3.request('sessions.list', {})
    const byId3 = new Map(summaries3.map((item) => [item.id, item]))
    expect(byId3.get(runningA)?.interrupted).toBeUndefined()
    expect(byId3.get(runningB)?.interrupted).toBeUndefined()
    expect(byId3.get(waitingApproval)?.interrupted).toBeUndefined()
  })

  it('distinguishes graceful restart from unexpected crash and excludes cancelled turns', async () => {
    const dir = await makeTempDir('kettu-restart-vs-crash-')
    const project = path.join(dir, 'project')
    await mkdir(project, { recursive: true })

    // 1. Graceful shutdown while a turn is running -> reason='restart'.
    const host1 = await startTestHost({ userDataPath: dir, projectDir: project })
    hosts.push(host1)
    const win1 = host1.connect()

    const { id: activeId } = await win1.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host1.project,
    })
    const { id: cancelledId } = await win1.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host1.project,
    })
    await win1.open(activeId)
    await win1.open(cancelledId)
    await win1.untilStatus(activeId, 'ready')
    await win1.untilStatus(cancelledId, 'ready')

    await win1.request('sessions.prompt', {
      sessionId: activeId,
      content: [{ type: 'text', text: '/cancel' }],
    })
    await win1.request('sessions.prompt', {
      sessionId: cancelledId,
      content: [{ type: 'text', text: '/cancel' }],
    })
    await win1.untilStatus(activeId, 'running')
    await win1.untilStatus(cancelledId, 'running')

    // Explicitly cancel one turn before shutdown so it is excluded from recovery.
    await win1.request('sessions.cancel', { sessionId: cancelledId })
    await win1.untilStatus(cancelledId, 'ready')

    await host1.stop()

    // Confirm shutdown wrote gracefulShutdown: true with only activeId.
    const snapshotAfterStop = JSON.parse(await readFile(runningSessionsPath(dir), 'utf8')) as {
      gracefulShutdown: boolean
      sessions: { sessionId: string; waitingForUser: boolean }[]
    }
    expect(snapshotAfterStop.gracefulShutdown).toBe(true)
    expect(snapshotAfterStop.sessions.map((s) => s.sessionId)).toEqual([activeId])

    const host2 = await startTestHost({ userDataPath: dir, projectDir: project })
    hosts.push(host2)
    const win2 = host2.connect()
    const list2 = new Map((await win2.request('sessions.list', {})).map((s) => [s.id, s]))
    expect(list2.get(activeId)?.interrupted).toMatchObject({ reason: 'restart' })
    expect(list2.get(cancelledId)?.interrupted).toBeUndefined()

    // Archiving an interrupted session clears its interrupted marker.
    await win2.request('sessions.archive', { sessionId: activeId })
    const listAfterArchive = new Map(
      (await win2.request('sessions.list', {})).map((s) => [s.id, s]),
    )
    expect(listAfterArchive.get(activeId)?.archivedAt).not.toBeNull()
    expect(listAfterArchive.get(activeId)?.interrupted).toBeUndefined()
    await host2.stop()

    // 2. Simulate an unexpected crash (running-sessions.json left with gracefulShutdown: false).
    await writeFile(
      runningSessionsPath(dir),
      JSON.stringify({
        version: 1,
        updatedAt: Date.now() - 5_000,
        gracefulShutdown: false,
        sessions: [
          { sessionId: cancelledId, startedAt: Date.now() - 10_000, waitingForUser: false },
        ],
      }),
      'utf8',
    )

    const host3 = await startTestHost({ userDataPath: dir, projectDir: project })
    hosts.push(host3)
    const win3 = host3.connect()
    const list3 = new Map((await win3.request('sessions.list', {})).map((s) => [s.id, s]))
    expect(list3.get(cancelledId)?.interrupted).toMatchObject({ reason: 'crash' })

    // Queueing a follow-up prompt also clears the interrupted marker.
    await win3.open(cancelledId)
    await win3.request('sessions.queue', {
      sessionId: cancelledId,
      content: [{ type: 'text', text: 'Queued next task' }],
    })
    expect(win3.summary(cancelledId)?.interrupted).toBeUndefined()

    // Startup reconciliation cleared running-sessions.json so a clean restart won't re-flag.
    const cleaned = JSON.parse(await readFile(runningSessionsPath(dir), 'utf8')) as {
      gracefulShutdown: boolean
      sessions: unknown[]
    }
    expect(cleaned.sessions).toEqual([])
  })

  it('skips archived sessions on startup and rejects resumeInterrupted for gone worktree, disabled agent, or uninstalled agent', async () => {
    const dir = await makeTempDir('kettu-resume-guards-')
    const project = path.join(dir, 'project')
    await mkdir(project, { recursive: true })

    const host1 = await startTestHost({ userDataPath: dir, projectDir: project })
    hosts.push(host1)
    const win1 = host1.connect()

    const makeSession = async () => {
      const { id } = await win1.request('sessions.create', {
        agentId: 'fake-agent',
        projectPath: host1.project,
      })
      await win1.open(id)
      await win1.untilStatus(id, 'ready')
      await win1.request('sessions.prompt', {
        sessionId: id,
        content: [{ type: 'text', text: 'Initial prompt' }],
      })
      await win1.untilEntry(id, (entry) => entry.kind === 'turn_end')
      await win1.untilStatus(id, 'ready')
      return id
    }

    const archivedId = await makeSession()
    const goneWtId = await makeSession()
    const disabledAgentId = await makeSession()

    await win1.request('sessions.archive', { sessionId: archivedId })

    // Attach a removed-branch worktree to goneWtId to verify resume refusal.
    const goneRecord = (
      host1.host.sessions as unknown as {
        records: Map<
          string,
          {
            worktree?: {
              path: string
              branch: string
              base: string
              baseOid: string
              removed?: 'branch' | 'worktree'
            }
          }
        >
        saveIndex(): void
      }
    ).records.get(goneWtId)
    expect(goneRecord).toBeDefined()
    goneRecord!.worktree = {
      path: path.join(dir, 'gone-wt'),
      branch: 'feat/gone',
      base: 'main',
      baseOid: 'a'.repeat(40),
      removed: 'branch',
    }
    ;(host1.host.sessions as unknown as { saveIndex(): void }).saveIndex()

    await host1.stop()

    await saveUpdateResume(dir, {
      fromVersion: '0.1.38',
      sessions: [
        { sessionId: archivedId, waitingForUser: false },
        { sessionId: goneWtId, waitingForUser: false },
        { sessionId: disabledAgentId, waitingForUser: false },
      ],
    })

    // Launch with fake-agent enabled first: archived is skipped, gone worktree rejects resume.
    const host2 = await startTestHost({ userDataPath: dir, projectDir: project })
    hosts.push(host2)
    const win2 = host2.connect()
    const all2 = new Map((await win2.request('sessions.list', {})).map((s) => [s.id, s]))
    expect(all2.get(archivedId)?.archivedAt).not.toBeNull()
    expect(all2.get(archivedId)?.interrupted).toBeUndefined()
    expect(all2.get(goneWtId)?.interrupted).toMatchObject({ reason: 'update' })
    expect(all2.get(disabledAgentId)?.interrupted).toMatchObject({ reason: 'update' })

    await expect(
      win2.request('sessions.resumeInterrupted', { sessionId: goneWtId }),
    ).rejects.toMatchObject({ code: 'restricted' })
    // Marker remains persisted so the user can still explicitly dismiss it.
    const afterRefused = new Map((await win2.request('sessions.list', {})).map((s) => [s.id, s]))
    expect(afterRefused.get(goneWtId)?.interrupted).toMatchObject({ reason: 'update' })
    await win2.request('sessions.dismissInterrupted', { sessionId: goneWtId })
    const afterDismissed = new Map((await win2.request('sessions.list', {})).map((s) => [s.id, s]))
    expect(afterDismissed.get(goneWtId)?.interrupted).toBeUndefined()
    await host2.stop()

    // Launch with fake-agent disabled: disabledAgentId keeps its persisted interrupted marker and rejects resume.
    const host3 = await startTestHost({
      userDataPath: dir,
      projectDir: project,
      settings: makeHostSettings({ disabledAgents: ['fake-agent'] }),
    })
    hosts.push(host3)
    const win3 = host3.connect()
    await expect(
      win3.request('sessions.resumeInterrupted', { sessionId: disabledAgentId }),
    ).rejects.toMatchObject({ code: 'agent_unavailable' })
    await host3.stop()

    // Uninstalled agent on relaunch rejects resumeInterrupted with agent_unavailable.
    const dirUninstalled = await makeTempDir('kettu-resume-uninstalled-')
    const projectUninstalled = path.join(dirUninstalled, 'project')
    await mkdir(projectUninstalled, { recursive: true })
    const hostA = await startTestHost({
      userDataPath: dirUninstalled,
      projectDir: projectUninstalled,
      fakeAs: ['claude-code'],
    })
    hosts.push(hostA)
    const winA = hostA.connect()
    const { id: claudeSessionId } = await winA.request('sessions.create', {
      agentId: 'claude-code',
      projectPath: hostA.project,
    })
    await winA.open(claudeSessionId)
    await winA.untilStatus(claudeSessionId, 'ready')
    await winA.request('sessions.prompt', {
      sessionId: claudeSessionId,
      content: [{ type: 'text', text: '/cancel' }],
    })
    await winA.untilStatus(claudeSessionId, 'running')
    await hostA.stop()

    const hostB = await startTestHost({
      userDataPath: dirUninstalled,
      projectDir: projectUninstalled,
    })
    hosts.push(hostB)
    const winB = hostB.connect()
    const listB = new Map((await winB.request('sessions.list', {})).map((s) => [s.id, s]))
    expect(listB.get(claudeSessionId)?.interrupted).toMatchObject({ reason: 'restart' })
    await expect(
      winB.request('sessions.resumeInterrupted', { sessionId: claudeSessionId }),
    ).rejects.toMatchObject({ code: 'agent_unavailable' })
  })
})

function createScriptedWaitingBgOmp() {
  interface ActivePrompt {
    sessionId: string
    client: AgentContext
    text: string
    resolve: (reason: 'end_turn' | 'cancelled') => void
  }

  let active: ActivePrompt | null = null
  const receivedPrompts: string[] = []
  let seq = 0
  let used = 1_000

  const notify = (sessionId: string, client: AgentContext, value: object) =>
    client.notify(methods.client.session.update, {
      sessionId,
      update: value as SessionUpdate,
    })

  const app = agent({ name: 'omp-bg-restart-test' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
      agentInfo: { name: 'omp', title: 'OMP', version: '19.4.0' },
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, () => ({ sessionId: `omp-s-${++seq}` }))
    .onRequest(methods.agent.session.load, () => ({}))
    .onRequest(methods.agent.session.resume, () => ({}))
    .onRequest(methods.agent.session.close, () => ({}))
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      const text = ctx.params.prompt
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n')
      receivedPrompts.push(text)
      if (text.includes('waiting on background tasks')) {
        await notify(ctx.params.sessionId, ctx.client, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Checked background state and continued.' },
          messageId: `omp-resume-${++seq}`,
        })
        return {
          stopReason: 'end_turn' as const,
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        }
      }
      const stopReason = await new Promise<'end_turn' | 'cancelled'>((resolve) => {
        active = { sessionId: ctx.params.sessionId, client: ctx.client, text, resolve }
      })
      return {
        stopReason,
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      }
    })
    .onNotification(methods.agent.session.cancel, () => {
      active?.resolve('cancelled')
      active = null
    })

  const launcher: AgentLauncher = {
    launch: () => {
      const transport = inProcessTransport(app)
      let resolveExit!: (info: ExitInfo) => void
      const exited = new Promise<ExitInfo>((resolve) => (resolveExit = resolve))
      let done = false
      const finish = (info: ExitInfo) => {
        if (done) return
        done = true
        transport.close()
        resolveExit(info)
      }
      return {
        pid: null,
        startedAt: Date.now(),
        transport,
        exited,
        get hasExited() {
          return done
        },
        stop: async () => {
          finish({ code: 0, signal: null })
          return exited
        },
        kill: async () => finish({ code: null, signal: 'SIGKILL' }),
      }
    },
  }

  return {
    launcher,
    receivedPrompts,
    async enterWaitingBackground() {
      await vi.waitFor(() => {
        expect(active).not.toBeNull()
      })
      const cur = active!
      await notify(cur.sessionId, cur.client, {
        sessionUpdate: 'tool_call',
        toolCallId: 'bg-bash-1',
        name: 'bash',
        title: 'Run long build',
        kind: 'execute',
        status: 'pending',
        rawInput: { command: 'sleep 60', async: true },
      })
      await notify(cur.sessionId, cur.client, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'bg-bash-1',
        status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: 'Job bg_1: running' } }],
        rawOutput: {
          content: [{ type: 'text', text: 'Job bg_1: running' }],
          details: { async: { state: 'running', jobId: 'bg_1', type: 'bash' } },
        },
      })
      await notify(cur.sessionId, cur.client, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Started the build in the background; waiting for it.' },
        messageId: `omp-msg-${++seq}`,
      })
      await notify(cur.sessionId, cur.client, {
        sessionUpdate: 'usage_update',
        used: (used += 500),
        size: 200_000,
      })
      await notify(cur.sessionId, cur.client, {
        sessionUpdate: 'session_info_update',
        title: 'OMP background build',
        updatedAt: new Date().toISOString(),
      })
    },
  }
}

describe('AgentHost waitingBackground, subagent, and Bot session restart recovery (#3851)', () => {
  it('captures waitingBackground sessions across restart, crash, and update without auto-resuming, and resumes with background prompt', async () => {
    const dir = await makeTempDir('kettu-waiting-bg-')
    const project = path.join(dir, 'project')
    await mkdir(project, { recursive: true })

    const omp1 = createScriptedWaitingBgOmp()
    const host1 = await startTestHost({
      userDataPath: dir,
      projectDir: project,
      fakeAs: ['omp'],
      launcher: omp1.launcher,
    })
    hosts.push(host1)
    const win1 = host1.connect()

    const { id: sessionId } = await win1.request('sessions.create', {
      agentId: 'omp',
      projectPath: host1.project,
    })
    await win1.open(sessionId)
    await win1.untilStatus(sessionId, 'ready')

    await win1.request('sessions.prompt', {
      sessionId,
      content: [{ type: 'text', text: 'Run the long build asynchronously' }],
    })
    await win1.untilStatus(sessionId, 'running')
    await omp1.enterWaitingBackground()
    await win1.until(() => win1.thread(sessionId).session.waitingBackground === true)

    // Snapshot & update manifest capture waitingBackground: true even with no subagents.
    expect(host1.host.sessions.activeRunningSnapshots()).toEqual([
      expect.objectContaining({
        sessionId,
        waitingForUser: false,
        waitingBackground: true,
      }),
    ])
    const captured = host1.host.sessions.interruptedByUpdate()
    expect(captured).toEqual([{ sessionId, waitingForUser: false, waitingBackground: true }])

    // Persisted running-sessions.json updated immediately on transition into waitingBackground.
    await vi.waitFor(async () => {
      const saved = JSON.parse(await readFile(runningSessionsPath(dir), 'utf8')) as {
        sessions: { sessionId: string; waitingForUser: boolean; waitingBackground?: boolean }[]
      }
      expect(saved.sessions).toEqual([
        expect.objectContaining({
          sessionId,
          waitingForUser: false,
          waitingBackground: true,
        }),
      ])
    })

    await host1.stop()

    // Graceful restart marks interrupted with waitingBackground: true and never auto-resumes.
    const omp2 = createScriptedWaitingBgOmp()
    const host2 = await startTestHost({
      userDataPath: dir,
      projectDir: project,
      fakeAs: ['omp'],
      launcher: omp2.launcher,
    })
    hosts.push(host2)
    const win2 = host2.connect()
    const summary2 = (await win2.request('sessions.list', {})).find((s) => s.id === sessionId)
    expect(summary2?.interrupted).toMatchObject({
      reason: 'restart',
      waitingBackground: true,
    })
    expect(summary2?.interrupted?.waitingForUser).toBeUndefined()
    expect(omp2.receivedPrompts).toHaveLength(0)

    // Explicit resume sends a side-effect-safe background-task continuation prompt and clears marker.
    const resumed = await win2.request('sessions.resumeInterrupted', { sessionId })
    expect(resumed).toEqual({ resumed: true })
    await win2.untilStatus(sessionId, 'ready')
    expect(omp2.receivedPrompts).toHaveLength(1)
    expect(omp2.receivedPrompts[0]).toContain('waiting on background tasks or subagents')
    expect(omp2.receivedPrompts[0]).toContain('avoid repeating any already-completed side effects')
    expect(win2.summary(sessionId)?.interrupted).toBeUndefined()
    await host2.stop()

    // Simulate update restart with waitingBackground: true in update-resume.json.
    await saveUpdateResume(dir, {
      fromVersion: '0.1.46',
      sessions: [{ sessionId, waitingForUser: false, waitingBackground: true }],
    })
    const omp3 = createScriptedWaitingBgOmp()
    const host3 = await startTestHost({
      userDataPath: dir,
      projectDir: project,
      fakeAs: ['omp'],
      launcher: omp3.launcher,
    })
    hosts.push(host3)
    const win3 = host3.connect()
    const summary3 = (await win3.request('sessions.list', {})).find((s) => s.id === sessionId)
    expect(summary3?.interrupted).toMatchObject({
      reason: 'update',
      fromVersion: '0.1.46',
      waitingBackground: true,
    })
    expect(omp3.receivedPrompts).toHaveLength(0)
    await host3.stop()

    // Simulate unexpected crash with waitingBackground: true in running-sessions.json.
    await writeFile(
      runningSessionsPath(dir),
      JSON.stringify({
        version: 1,
        updatedAt: Date.now() - 2_000,
        gracefulShutdown: false,
        sessions: [
          {
            sessionId,
            startedAt: Date.now() - 5_000,
            waitingForUser: false,
            waitingBackground: true,
          },
        ],
      }),
      'utf8',
    )
    const omp4 = createScriptedWaitingBgOmp()
    const host4 = await startTestHost({
      userDataPath: dir,
      projectDir: project,
      fakeAs: ['omp'],
      launcher: omp4.launcher,
    })
    hosts.push(host4)
    const win4 = host4.connect()
    const summary4 = (await win4.request('sessions.list', {})).find((s) => s.id === sessionId)
    expect(summary4?.interrupted).toMatchObject({
      reason: 'crash',
      waitingBackground: true,
    })
    expect(omp4.receivedPrompts).toHaveLength(0)
  })

  it('captures the owning recoverable session with waitingBackground when a background subagent runs after turn end, and rejects subagent resume', async () => {
    const dir = await makeTempDir('kettu-subagent-bg-')
    const project = path.join(dir, 'project')
    await mkdir(project, { recursive: true })

    const host1 = await startTestHost({ userDataPath: dir, projectDir: project })
    hosts.push(host1)
    const win1 = host1.connect()

    const { id: parentId } = await win1.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host1.project,
    })
    await win1.open(parentId)
    await win1.untilStatus(parentId, 'ready')

    // Parent turn completes to `ready` while its background subagent keeps running.
    await win1.request('sessions.prompt', {
      sessionId: parentId,
      content: [{ type: 'text', text: '/subagent --then 20000' }],
    })
    await win1.untilEntry(parentId, (entry) => entry.kind === 'turn_end')
    await win1.untilStatus(parentId, 'ready')

    const subagent = (await win1.request('sessions.list', {})).find(
      (s) => s.parentId === parentId && s.origin === 'subagent',
    )
    expect(subagent).toBeDefined()

    // Parent is captured with waitingBackground: true; the subagent itself is never captured.
    const captured = host1.host.sessions.interruptedByUpdate()
    expect(captured).toEqual([
      { sessionId: parentId, waitingForUser: false, waitingBackground: true },
    ])
    expect(captured.some((item) => item.sessionId === subagent!.id)).toBe(false)

    await host1.stop()

    const host2 = await startTestHost({ userDataPath: dir, projectDir: project })
    hosts.push(host2)
    const win2 = host2.connect()
    const list2 = new Map((await win2.request('sessions.list', {})).map((s) => [s.id, s]))

    expect(list2.get(parentId)?.interrupted).toMatchObject({
      reason: 'restart',
      waitingBackground: true,
    })
    expect(list2.get(subagent!.id)?.interrupted).toBeUndefined()

    // Subagents can never be prompted directly via resumeInterrupted.
    await expect(
      win2.request('sessions.resumeInterrupted', { sessionId: subagent!.id }),
    ).rejects.toMatchObject({ code: 'restricted' })
  })

  it('recovers bot_work and bot_main sessions on host restart without auto-running and excludes routine/task origins', async () => {
    const dir = await makeTempDir('kettu-bot-restart-')
    const project = path.join(dir, 'project')
    const botWorkspace = path.join(dir, 'bot-workspace')
    await mkdir(project, { recursive: true })
    await mkdir(botWorkspace, { recursive: true })

    const host1 = await startTestHost({ userDataPath: dir, projectDir: project })
    hosts.push(host1)
    const win1 = host1.connect()

    // 1. Standalone/remote-style bot_work session actively running at restart.
    const { id: botWorkRunning } = await win1.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host1.project,
      bot: {
        botId: 'bot-remote',
        role: 'work',
        homeHostId: 'home-host-1',
        botName: 'Ops Bot',
        botHandle: 'ops',
      },
    })
    await win1.open(botWorkRunning)
    await win1.untilStatus(botWorkRunning, 'ready')

    // 2. Standalone/remote-style bot_work session awaiting permission at restart.
    const { id: botWorkWaiting } = await win1.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host1.project,
      bot: {
        botId: 'bot-remote',
        role: 'work',
        homeHostId: 'home-host-1',
        botName: 'Ops Bot',
        botHandle: 'ops',
      },
    })
    await win1.open(botWorkWaiting)
    await win1.untilStatus(botWorkWaiting, 'ready')

    // 3. Local bot_main session actively running at restart.
    const { sessionId: botMainRunning } = await host1.host.sessions.createBotMainSession({
      bot: {
        id: 'bot-local',
        name: 'Ops Bot',
        handle: 'ops',
        description: '',
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        agentId: 'fake-agent',
        model: null,
        effort: null,
        grants: [],
        limits: {
          maxConcurrent: 3,
          maxDaily: 50,
          timeLimitMinutes: 60,
          maxUnattendedRounds: 10,
        },
        paused: false,
        mainSessionId: null,
        createdAt: 1_000,
        updatedAt: 1_000,
      },
      workspaceDir: botWorkspace,
      workspaceScoped: true,
      title: 'Ops Bot',
    })
    await win1.open(botMainRunning)
    await win1.untilStatus(botMainRunning, 'ready')

    // 4. Non-recoverable routine/task records (created as sessions, then stamped with origin)
    // to verify startup reconciliation and resumeInterrupted still reject non-recoverable origins.
    const { id: routineId } = await win1.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host1.project,
    })
    await win1.open(routineId)
    await win1.untilStatus(routineId, 'ready')
    await win1.request('sessions.prompt', {
      sessionId: routineId,
      content: [{ type: 'text', text: 'Routine turn' }],
    })
    await win1.untilEntry(routineId, (e) => e.kind === 'turn_end')
    await win1.untilStatus(routineId, 'ready')
    const routineRecord = (
      host1.host.sessions as unknown as {
        records: Map<string, { origin: string }>
        saveIndex(): void
      }
    ).records.get(routineId)
    expect(routineRecord).toBeDefined()
    routineRecord!.origin = 'routine'
    ;(host1.host.sessions as unknown as { saveIndex(): void }).saveIndex()

    await win1.request('sessions.toolSend', {
      sessionId: botWorkRunning,
      text: '/cancel',
    })
    await win1.request('sessions.toolSend', {
      sessionId: botWorkWaiting,
      text: '/permission',
    })
    await win1.request('sessions.prompt', {
      sessionId: botMainRunning,
      content: [{ type: 'text', text: '/cancel' }],
    })
    await win1.untilStatus(botWorkRunning, 'running')
    await win1.untilStatus(botWorkWaiting, 'awaiting_permission')
    await win1.untilStatus(botMainRunning, 'running')

    const captured = host1.host.sessions.interruptedByUpdate()
    expect(captured).toHaveLength(3)
    expect(captured).toEqual(
      expect.arrayContaining([
        { sessionId: botWorkRunning, waitingForUser: false },
        { sessionId: botWorkWaiting, waitingForUser: true },
        { sessionId: botMainRunning, waitingForUser: false },
      ]),
    )

    // Stage an update-resume manifest that also includes the non-recoverable routineId.
    await saveUpdateResume(dir, {
      fromVersion: '0.1.46',
      sessions: [...captured, { sessionId: routineId, waitingForUser: false }],
    })
    await host1.stop()

    // Restart host: bot_work & bot_main are flagged interrupted without auto-running; routine is skipped.
    const host2 = await startTestHost({ userDataPath: dir, projectDir: project })
    hosts.push(host2)
    const win2 = host2.connect()
    const list2 = new Map((await win2.request('sessions.list', {})).map((s) => [s.id, s]))

    expect(list2.get(botWorkRunning)?.origin).toBe('bot_work')
    expect(list2.get(botWorkRunning)?.interrupted).toMatchObject({
      reason: 'update',
      fromVersion: '0.1.46',
    })
    expect(list2.get(botWorkWaiting)?.origin).toBe('bot_work')
    expect(list2.get(botWorkWaiting)?.interrupted).toMatchObject({
      reason: 'update',
      fromVersion: '0.1.46',
      waitingForUser: true,
    })
    expect(list2.get(botMainRunning)?.origin).toBe('bot_main')
    expect(list2.get(botMainRunning)?.interrupted).toMatchObject({
      reason: 'update',
      fromVersion: '0.1.46',
    })
    expect(list2.get(routineId)?.interrupted).toBeUndefined()

    // None of the recovered Bot sessions auto-ran on startup.
    await win2.open(botWorkRunning)
    await win2.open(botMainRunning)
    expect(userEntriesOf(win2.entries(botWorkRunning))).toHaveLength(1)
    expect(userEntriesOf(win2.entries(botMainRunning))).toHaveLength(1)

    // Direct user resume/dismiss RPCs are restricted on read-only bot_work sessions.
    await expect(
      win2.request('sessions.resumeInterrupted', { sessionId: botWorkRunning }),
    ).rejects.toMatchObject({ code: 'restricted' })
    await expect(
      win2.request('sessions.dismissInterrupted', { sessionId: botWorkWaiting }),
    ).rejects.toMatchObject({ code: 'restricted' })

    // Host/Bot-side recovery still resumes bot_work and clears interrupted; user RPC works on bot_main.
    expect(await host2.host.sessions.resumeInterrupted(botWorkRunning)).toEqual({
      resumed: true,
    })
    await win2.untilEntry(
      botWorkRunning,
      (entry) => entry.kind === 'turn_end' && entry.stopReason === 'end_turn',
    )
    await win2.untilStatus(botWorkRunning, 'ready')
    expect(win2.summary(botWorkRunning)?.interrupted).toBeUndefined()
    expect(userEntriesOf(win2.entries(botWorkRunning))).toHaveLength(2)

    expect(await win2.request('sessions.resumeInterrupted', { sessionId: botMainRunning })).toEqual(
      { resumed: true },
    )
    await win2.untilEntry(
      botMainRunning,
      (entry) => entry.kind === 'turn_end' && entry.stopReason === 'end_turn',
    )
    await win2.untilStatus(botMainRunning, 'ready')
    expect(win2.summary(botMainRunning)?.interrupted).toBeUndefined()
    expect(userEntriesOf(win2.entries(botMainRunning))).toHaveLength(2)

    // Host/Bot-side dismissal on an interrupted bot_work session clears its marker cleanly.
    host2.host.sessions.dismissInterrupted(botWorkWaiting)
    expect(win2.summary(botWorkWaiting)?.interrupted).toBeUndefined()

    // Non-recoverable origins still reject resumeInterrupted.
    await expect(
      win2.request('sessions.resumeInterrupted', { sessionId: routineId }),
    ).rejects.toMatchObject({ code: 'restricted' })
  })
})
