import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { ThreadEntry } from '@shared/thread'
import { UPDATE_RESUME_FILE, UPDATE_RESUME_MAX_AGE_MS } from '@shared/update-resume'
import { saveUpdateResume } from '../main/update-resume'
import { consumeUpdateResume } from './update-resume'
import { startTestHost, type TestHost } from './testing/harness'
import { tempFolder } from './testing/temp'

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
