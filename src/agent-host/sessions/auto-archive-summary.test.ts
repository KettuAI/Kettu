// Core lifecycle tests for PR 3:
// - Auto-archive conditions (policy on/off, clean end vs mid-turn user interrupt)
// - Write-summary-before-archive ordering and failure rollback (archive error keeps sessionArchived off)
// - Host restart between summary write and archive (no duplicate summary, no half-archived state)
// - Atomic restore + send (`sendWithOptionalUnarchive`, `agentInbox.answer`) with full rollback on send failure

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { attentionNotice, attentionNoticeCommand, attentionTarget } from '@shared/attention'
import type { BotRequest } from '@shared/bots'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import { buildBotWorkAutoArchiveSummary } from '../bots/work-auto-archive-summary'
import type { AgentConnection, PromptBlock, PromptResult, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import { HostInboxController } from '../host/inbox-controller'
import { agentInboxFile, AgentInboxStore, reconcileOpenAgentInbox } from '../inbox/store'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionTools } from '../session-tools'
import type { SessionToolsDeps } from '../session-tools/types'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const tempDirs: string[] = []
const managers: SessionManager[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function createAutoArchiveHarness(options?: {
  dir?: string
  autoArchiveFinishedSessions?: boolean
  onPrompt?: (
    acpId: string,
    text: string,
    target: SessionTarget | undefined,
  ) => Promise<PromptResult>
}) {
  const dir = options?.dir ?? (await makeTempDir('kettu-auto-archive-'))
  const repoDir = path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })

  let acpSeq = 0
  let msgSeq = 0
  let finishedSessions = options?.autoArchiveFinishedSessions ?? true
  let clock = 1_770_000_000_000
  const targets = new Map<string, SessionTarget>()
  const promptCalls: { acpId: string; text: string }[] = []
  const attentionEvents: Array<{
    sessionId: string
    kind: string
    title: string
    body: string
    meta?: { inboxItemId?: string; [k: string]: unknown }
  }> = []

  const emitReply = (target: SessionTarget | undefined, markdown: string) => {
    target?.apply({
      patches: [
        {
          op: 'entry.add',
          entry: {
            kind: 'agent',
            id: `m:reply-${++msgSeq}`,
            markdown,
            attachments: [],
            streaming: false,
          },
        },
      ],
      effects: [],
    })
  }

  const config: ConfigOption[] = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'claude-opus-5-5',
      choices: [{ value: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
    },
  ]

  const connection: Partial<AgentConnection> = {
    isClosed: false,
    newSession: async () => ({ sessionId: `acp-${++acpSeq}`, config }),
    resumeSession: async (acpSessionId) => ({ sessionId: acpSessionId, config }),
    setConfigOption: async () => config,
    prompt: async (acpId, blocks: readonly PromptBlock[]) => {
      const text = blocks
        .flatMap((b) => (b.type === 'text' ? [b.text] : []))
        .join('\n')
        .trim()
      promptCalls.push({ acpId, text })
      if (options?.onPrompt) return options.onPrompt(acpId, text, targets.get(acpId))
      emitReply(targets.get(acpId), 'Done.')
      return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
    },
    cancel: async () => {},
    steer: async () => 'injected',
    register: (acpId, target) => {
      targets.set(acpId, target)
    },
    unregister: (acpId) => {
      targets.delete(acpId)
    },
    reopen: () => {},
    closeSession: async () => {},
  }

  const runtime = {
    init: { capabilities: { resumeSession: true, closeSession: true } },
    connection,
  }

  const inboxStore = new AgentInboxStore({
    file: agentInboxFile(dir, () => {}),
    onChanged: (event, meta) => inboxController.onStoreChanged(event, meta),
    now: () => clock,
  })
  await inboxStore.load()

  const holder: { sessions?: SessionManager } = {}
  const inboxController = new HostInboxController({
    store: inboxStore,
    hub: () => ({ broadcast: () => {}, send: () => {} }),
    sessions: () => ({
      has: (id) => holder.sessions!.has(id),
      inboxSessionMeta: (id) => holder.sessions!.inboxSessionMeta(id),
      buildAutoArchiveFinished: (id, fallbackMs) =>
        holder.sessions!.buildAutoArchiveFinished(id, fallbackMs),
      noteTurnPostedFailedInbox: (id) => holder.sessions!.noteTurnPostedFailedInbox(id),
      storeSessionBlobs: (id, blobs) => holder.sessions!.storeSessionBlobs(id, blobs),
      deliverInboxAnswer: (id, prompt, event, portId, device, opts) =>
        holder.sessions!.deliverInboxAnswer(id, prompt, event, portId, device, opts),
      isMarkedUnread: (id) => holder.sessions!.isMarkedUnread(id),
      markUnread: (id, unread, byUser) => holder.sessions!.markUnread(id, unread, byUser),
      senderOf: (id) => holder.sessions!.decisions.senderOf(id),
      touchSenderSessions: (sender) => holder.sessions!.decisions.touchSenderSessions(sender),
    }),
    bots: () => ({ clearUnread: () => {} }),
    routines: () => ({ markSeen: async () => {} }),
  })

  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: (id: AgentId) => id === 'claude-code',
      name: () => 'Claude Code',
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, cfg: unknown[]) => cfg,
      status: () => ({ capabilities: { steering: true }, signIn: 'signed-in' }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      authRequired: vi.fn(),
      signedIn: vi.fn(),
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      find: () => null,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false, create: async () => dir } as unknown as ScratchFolders,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy(
      {
        attention: (
          sessionId: string,
          kind: string,
          title: string,
          body: string,
          _request?: unknown,
          _facts?: unknown,
          meta?: { inboxItemId?: string; [k: string]: unknown },
        ) => {
          attentionEvents.push({ sessionId, kind, title, body, meta })
        },
      },
      {
        get: (target, prop) => (prop in target ? target[prop as keyof typeof target] : () => {}),
      },
    ) as unknown as SessionEvents,
    agentInbox: {
      get: (id) => inboxStore.get(id),
      hasTurnItem: (sessionId, turnId, kinds) => inboxStore.hasTurnItem(sessionId, turnId, kinds),
      add: (input) => {
        inboxStore.add(input)
      },
      blobHashesForSession: (sessionId) => inboxStore.blobHashesForSession(sessionId),
      resolveOpenForSessions: (sessionIds, opts) => {
        inboxStore.resolveOpenForSessions(sessionIds, opts)
      },
      updateAutoArchiveSummaryMeta: (id, meta) => {
        inboxStore.updateAutoArchiveSummaryMeta(id, meta)
      },
      setSessionArchived: (sessionIds, archived) => {
        inboxStore.setSessionArchived(sessionIds, archived)
      },
      resolveOpenFailuresForScope: (scope, opts) => {
        inboxStore.resolveOpenFailuresForScope(scope, opts)
      },
      removeForSessions: (sessionIds) => {
        inboxStore.removeForSessions(sessionIds)
      },
    },
    timings: { decisionUndoGraceMs: 0 },
    settings: () =>
      ({
        startModes: {},
        autoArchiveFinishedSessions: finishedSessions,
        autoArchiveFinishedBotWork: false,
      }) as never,
  })
  holder.sessions = sessions
  managers.push(sessions)
  await sessions.load()

  const toolDeps: Partial<SessionToolsDeps> = {
    info: (id) => sessions.sessionInfo(id),
    agentName: (id) => sessions.agentName(id),
    work: (id) => sessions.runningWork([id]),
    archiveAfterTurn: (id, agentName, opts) => sessions.archiveWhenIdle(id, agentName, opts),
    archiveNow: (id, agentName) => sessions.archiveStarted(id, agentName),
    postAutoArchiveSummary: (id, summary) => inboxController.postAutoArchiveSummary(id, summary),
    autoArchiveSettings: () => ({ finishedSessions, finishedBotWork: false }),
  }
  const tools = new SessionTools(toolDeps as SessionToolsDeps)

  return {
    dir,
    repoDir,
    sessions,
    inboxStore,
    inboxController,
    tools,
    promptCalls,
    attentionEvents,
    emitReply,
    advanceClock: (ms: number) => {
      clock += ms
    },
    setFinishedSessions: (value: boolean) => {
      finishedSessions = value
    },
  }
}

const SAMPLE_SUMMARY = {
  title: 'Login flicker fixed and merged',
  done: 'Loaded the theme before first paint and checked light and dark modes.',
  outputs: [{ label: 'Changed 3 files', value: '+24 -9' }],
  not_done: 'Hero image jitter is out of scope.',
  suggestions: ['Fix hero image jitter too'],
}

describe('auto-archive summary and reply-to-restore lifecycle', () => {
  it('writes summary first, archives only after turn ends cleanly, and restores atomically on Inbox reply', async () => {
    const turnGate = deferred<PromptResult>()
    let turnCount = 0
    const fx = await createAutoArchiveHarness({
      onPrompt: async (_acpId, text, target) => {
        turnCount += 1
        if (turnCount === 1) {
          fx.emitReply(target, 'Fixed the login flicker.')
          return turnGate.promise
        }
        fx.emitReply(target, `Got follow-up: ${text}`)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    const created = await fx.sessions.create(
      { agentId: 'claude-code', projectPath: fx.repoDir },
      'win-1',
    )
    const sessionId = created.id
    const promptRun = fx.sessions.prompt(
      sessionId,
      [{ type: 'text', text: 'Fix login flicker and archive when done.' }],
      'win-1',
    )
    await flushMicrotasks()

    // Agent calls archive_session with 3-part summary while turn is still running.
    const toolRes = await fx.tools.call({ sessionId, project: fx.repoDir }, 'archive_session', {
      summary: SAMPLE_SUMMARY,
    })
    expect(toolRes.isError).toBeUndefined()
    const itemId = (toolRes.structuredContent as { inboxItemId: string }).inboxItemId
    expect(itemId).toBeTruthy()

    // Before turn ends: summary exists in Inbox, session is NOT archived yet, sessionArchived is not true.
    expect(fx.sessions.summary(sessionId).archivedAt).toBeNull()
    expect(fx.inboxStore.get(itemId)?.autoArchiveSummary).toBe(true)
    expect(fx.inboxStore.get(itemId)?.sessionArchived).not.toBe(true)

    // Turn ends cleanly -> session archives, autoArchived is set, Inbox item stays open with sessionArchived=true.
    turnGate.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await promptRun
    await flushMicrotasks()

    const afterArchive = fx.sessions.summary(sessionId)
    expect(afterArchive.archivedAt).not.toBeNull()
    expect(afterArchive.autoArchived).toMatchObject({
      at: afterArchive.archivedAt,
      inboxItemId: itemId,
    })
    const inboxItem = fx.inboxStore.get(itemId)!
    expect(inboxItem.status).toBe('open')
    expect(inboxItem.autoArchiveSummary).toBe(true)
    expect(inboxItem.notDone).toBe('Hero image jitter is out of scope.')
    expect(inboxItem.sessionArchived).toBe(true)
    expect(inboxItem.finished?.steps).toBeGreaterThanOrEqual(1)

    // Reply from Inbox -> atomically unarchives, clears autoArchived & sessionArchived, and delivers follow-up.
    const answered = await fx.inboxController.answer(
      { id: itemId, answer: { text: 'Fix hero image jitter too' } },
      'win-1',
    )
    await flushMicrotasks()

    expect(answered.item.sessionArchived).toBeUndefined()
    expect(fx.sessions.summary(sessionId).archivedAt).toBeNull()
    expect(fx.sessions.summary(sessionId).autoArchived).toBeNull()
    expect(fx.promptCalls).toHaveLength(2)
    expect(fx.promptCalls[1]?.text).toContain('Fix hero image jitter too')
  })

  it('aborts archive when user sends a follow-up mid-turn, keeping summary without sessionArchived', async () => {
    const turnGate = deferred<PromptResult>()
    let turnCount = 0
    const fx = await createAutoArchiveHarness({
      onPrompt: async (_acpId, text, target) => {
        turnCount += 1
        if (turnCount === 1) return turnGate.promise
        fx.emitReply(target, `Handled interruption: ${text}`)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    const created = await fx.sessions.create(
      { agentId: 'claude-code', projectPath: fx.repoDir },
      'win-1',
    )
    const promptRun = fx.sessions.prompt(
      created.id,
      [{ type: 'text', text: 'Do task and archive when done.' }],
      'win-1',
    )
    await flushMicrotasks()

    const toolRes = await fx.tools.call(
      { sessionId: created.id, project: fx.repoDir },
      'archive_session',
      { summary: SAMPLE_SUMMARY },
    )
    const itemId = (toolRes.structuredContent as { inboxItemId: string }).inboxItemId

    // User interrupts mid-turn with a queued message.
    await fx.sessions.queue(
      created.id,
      [{ type: 'text', text: 'Wait, also fix the hero image!' }],
      'win-1',
    )

    // Turn 1 ends -> MUST NOT archive; queued follow-up runs; summary stays without sessionArchived.
    turnGate.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await promptRun
    await flushMicrotasks()

    expect(fx.sessions.summary(created.id).archivedAt).toBeNull()
    expect(fx.sessions.summary(created.id).autoArchived).toBeNull()
    const item = fx.inboxStore.get(itemId)!
    expect(item.status).toBe('open')
    expect(item.sessionArchived).toBeUndefined()
    expect(fx.promptCalls.some((c) => c.text.includes('Wait, also fix the hero image!'))).toBe(true)
  })

  it('aborts archive when the user answers the summary in the Inbox before the turn ends (#13671)', async () => {
    const turnGate = deferred<PromptResult>()
    let turnCount = 0
    const fx = await createAutoArchiveHarness({
      onPrompt: async (_acpId, text, target) => {
        turnCount += 1
        if (turnCount === 1) return turnGate.promise
        fx.emitReply(target, `Went on: ${text}`)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    const created = await fx.sessions.create(
      { agentId: 'claude-code', projectPath: fx.repoDir },
      'win-1',
    )
    const promptRun = fx.sessions.prompt(
      created.id,
      [{ type: 'text', text: 'Do task and archive when done.' }],
      'win-1',
    )
    await flushMicrotasks()
    const toolRes = await fx.tools.call(
      { sessionId: created.id, project: fx.repoDir },
      'archive_session',
      { summary: SAMPLE_SUMMARY },
    )
    const itemId = (toolRes.structuredContent as { inboxItemId: string }).inboxItemId

    const answered = await fx.inboxController.answer(
      { id: itemId, answer: { text: 'Fix hero image jitter too' } },
      'win-1',
    )
    expect(answered.item.status).toBe('done')

    turnGate.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await promptRun
    await flushMicrotasks()

    expect(fx.sessions.summary(created.id).archivedAt).toBeNull()
    expect(fx.promptCalls).toHaveLength(2)
    expect(fx.promptCalls[1]?.text).toContain('Fix hero image jitter too')
  })

  it('aborts archive on dispatched decision undo and committed answer (#13724)', async () => {
    const end: PromptResult = { stopReason: 'end_turn', tokens: null, models: [] }
    for (const mode of ['undo', 'blocking'] as const) {
      const gate = deferred<PromptResult>()
      let n = 0
      const fx = await createAutoArchiveHarness({
        onPrompt: async (_id, text, t) => (++n === 1 ? gate.promise : (fx.emitReply(t, text), end)),
      })
      const s = await fx.sessions.create({ agentId: 'claude-code', projectPath: fx.repoDir }, 'w')
      const run = fx.sessions.prompt(s.id, [{ type: 'text', text: 'Work.' }], 'w')
      await flushMicrotasks()
      const d = fx.sessions.decisions
      const c = d.decisionCreated(s.id, {
        title: 'Pick',
        context: 'Choose.',
        compare: 'side',
        blocking: true,
        options: [{ id: 'a', label: 'A', summary: 'A', then: 'Go', preview: { kind: 'image' } }],
        fallbackMarkdown: '',
        fallbackImages: [],
        blobs: [],
      })!
      const ans = { sessionId: s.id, entryId: c.entryId, kind: 'pick' as const, optionId: 'a' }
      if (mode === 'undo') {
        await d.answerDecision(ans, 'w')
        await flushMicrotasks()
      }
      const tool = { sessionId: s.id, project: fx.repoDir }
      await fx.tools.call(tool, 'archive_session', { summary: SAMPLE_SUMMARY })
      if (mode === 'undo')
        expect((await d.undoDecision(s.id, c.entryId, 'w')).dispatched).toBe(true)
      else {
        await d.answerDecision(ans, 'w')
        await flushMicrotasks()
      }
      gate.resolve(end)
      await run
      await flushMicrotasks()
      expect(fx.sessions.summary(s.id).archivedAt).toBeNull()
      if (mode === 'undo') expect(fx.promptCalls[1]?.text).toContain('Hold on')
    }
  })

  it('keeps session unarchived and leaves sessionArchived off when archive fails, and avoids duplicates after restart', async () => {
    const dir = await makeTempDir('kettu-auto-archive-restart-')
    const turnGate = deferred<PromptResult>()
    const fx1 = await createAutoArchiveHarness({
      dir,
      onPrompt: async () => turnGate.promise,
    })

    const created = await fx1.sessions.create(
      { agentId: 'claude-code', projectPath: fx1.repoDir },
      'win-1',
    )
    void fx1.sessions
      .prompt(created.id, [{ type: 'text', text: 'Work and archive.' }], 'win-1')
      .catch(() => {})
    await flushMicrotasks()

    const toolRes = await fx1.tools.call(
      { sessionId: created.id, project: fx1.repoDir },
      'archive_session',
      { summary: SAMPLE_SUMMARY },
    )
    const itemId = (toolRes.structuredContent as { inboxItemId: string }).inboxItemId

    // Simulate host crash/restart BEFORE turn ends and BEFORE archive runs.
    fx1.sessions.shutdown()
    await fx1.sessions.flush()
    await fx1.inboxStore.flush()

    const fx2 = await createAutoArchiveHarness({ dir })
    reconcileOpenAgentInbox(fx2.inboxStore, {
      hasSession: (id) => fx2.sessions.has(id),
      sessionSummary: (id) => {
        const s = fx2.sessions.summary(id)
        return { archivedAt: s.archivedAt, task: s.task, lastTurn: s.lastTurn }
      },
      tasksById: null,
    })

    // No half-archived state, summary exists exactly once, and sessionArchived is unset.
    expect(fx2.sessions.summary(created.id).archivedAt).toBeNull()
    expect(fx2.sessions.summary(created.id).autoArchived).toBeNull()
    expect(fx2.inboxStore.list()).toHaveLength(1)
    expect(fx2.inboxStore.get(itemId)?.sessionArchived).toBeUndefined()

    // Also verify archive() throwing leaves session unarchived and summary without sessionArchived.
    const spy = vi.spyOn(fx2.sessions, 'archive').mockRejectedValueOnce(new Error('archive boom'))
    await expect(
      fx2.sessions.archiveByAgent(created.id, 'Claude Code', { autoArchiveInboxItemId: itemId }),
    ).rejects.toThrow('archive boom')
    spy.mockRestore()
    expect(fx2.sessions.summary(created.id).archivedAt).toBeNull()
    expect(fx2.inboxStore.get(itemId)?.sessionArchived).toBeUndefined()
  })

  it('rolls back archive state atomically if sending fails after unarchiving (no half-restored state)', async () => {
    const fx = await createAutoArchiveHarness()
    const created = await fx.sessions.create(
      { agentId: 'claude-code', projectPath: fx.repoDir },
      'win-1',
    )
    const item = await fx.inboxController.postAutoArchiveSummary(created.id, {
      title: SAMPLE_SUMMARY.title,
      context: SAMPLE_SUMMARY.done,
      notDone: SAMPLE_SUMMARY.not_done,
    })
    await fx.sessions.archive(created.id, true, { autoArchive: { inboxItemId: item.id } })

    const beforeArchiveAt = fx.sessions.summary(created.id).archivedAt
    expect(beforeArchiveAt).not.toBeNull()
    expect(fx.inboxStore.get(item.id)?.sessionArchived).toBe(true)

    // Delivery throws after unarchive -> session MUST roll back to archived with autoArchived + sessionArchived intact.
    await expect(
      fx.sessions.sendWithOptionalUnarchive(created.id, true, async () => {
        throw new Error('delivery exploded')
      }),
    ).rejects.toThrow('delivery exploded')

    expect(fx.sessions.summary(created.id).archivedAt).toBe(beforeArchiveAt)
    expect(fx.sessions.summary(created.id).autoArchived).toMatchObject({
      at: beforeArchiveAt,
      inboxItemId: item.id,
    })
    expect(fx.inboxStore.get(item.id)?.sessionArchived).toBe(true)

    // Same rollback guarantee through agentInbox.answer when queue() rejects.
    const queueSpy = vi.spyOn(fx.sessions, 'queue').mockRejectedValueOnce(new Error('agent busy'))
    await expect(
      fx.inboxController.answer({ id: item.id, answer: { text: 'Please check' } }, 'win-1'),
    ).rejects.toThrow('agent busy')
    queueSpy.mockRestore()

    expect(fx.sessions.summary(created.id).archivedAt).toBe(beforeArchiveAt)
    expect(fx.inboxStore.get(item.id)?.status).toBe('open')
    expect(fx.inboxStore.get(item.id)?.sessionArchived).toBe(true)

    // Succeeding sendWithOptionalUnarchive restores and delivers cleanly.
    await fx.sessions.sendWithOptionalUnarchive(created.id, true, () =>
      fx.sessions.queue(created.id, [{ type: 'text', text: 'Continue work' }], 'win-1'),
    )
    await flushMicrotasks()
    expect(fx.sessions.summary(created.id).archivedAt).toBeNull()
    expect(fx.sessions.summary(created.id).autoArchived).toBeNull()
    expect(fx.inboxStore.get(item.id)?.sessionArchived).toBeUndefined()
    expect(fx.promptCalls.some((c) => c.text === 'Continue work')).toBe(true)
  })

  it('archives cleanly when user steered earlier before archive_session, and emits one Inbox-targeted completion notification', async () => {
    const turnGate = deferred<PromptResult>()
    const fx = await createAutoArchiveHarness({
      onPrompt: async (_acpId, _text, target) => {
        fx.emitReply(target, 'Will archive when finished.')
        return turnGate.promise
      },
    })

    const created = await fx.sessions.create(
      { agentId: 'claude-code', projectPath: fx.repoDir },
      'win-1',
    )
    const promptRun = fx.sessions.prompt(
      created.id,
      [{ type: 'text', text: 'Fix login flicker.' }],
      'win-1',
    )
    await flushMicrotasks()

    // User queues and steers mid-turn ("archive when done") BEFORE agent calls archive_session.
    const queued = await fx.sessions.queue(
      created.id,
      [{ type: 'text', text: 'Archive when done.' }],
      'win-1',
    )
    expect(queued.itemId).toBeTruthy()
    await fx.sessions.steer(created.id, queued.itemId!)

    // Agent calls archive_session after receiving the steer -> clears prior userInterrupted.
    const toolRes = await fx.tools.call(
      { sessionId: created.id, project: fx.repoDir },
      'archive_session',
      { summary: SAMPLE_SUMMARY },
    )
    const itemId = (toolRes.structuredContent as { inboxItemId: string }).inboxItemId

    turnGate.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await promptRun
    await flushMicrotasks()

    expect(fx.sessions.summary(created.id).archivedAt).not.toBeNull()
    expect(fx.inboxStore.get(itemId)?.sessionArchived).toBe(true)

    // Exactly ONE turn-ended notification with summary title, done + notDone body, and inboxItemId.
    const turnEnded = fx.attentionEvents.filter(
      (e) => e.sessionId === created.id && e.kind === 'turn-ended',
    )
    expect(turnEnded).toHaveLength(1)
    expect(turnEnded[0]?.title).toBe(SAMPLE_SUMMARY.title)
    expect(turnEnded[0]?.body).toContain(SAMPLE_SUMMARY.done)
    expect(turnEnded[0]?.body).toContain(SAMPLE_SUMMARY.not_done)
    expect(turnEnded[0]?.meta?.inboxItemId).toBe(itemId)

    // Clicking the notification routes to the Inbox summary item, not the archived session.
    const msg = {
      kind: 'turn-ended' as const,
      sessionId: created.id,
      inboxItemId: itemId,
      title: turnEnded[0]!.title,
      body: turnEnded[0]!.body,
    }
    expect(attentionTarget(msg)?.command).toEqual({
      kind: 'open-inbox-item',
      itemId,
      sessionId: created.id,
    })
    const notice = attentionNotice(msg)
    expect(notice && attentionNoticeCommand(notice)).toEqual({
      kind: 'open-inbox-item',
      itemId,
      sessionId: created.id,
    })
  })

  it('still blocks archive when a user message was already queued before archive_session, and emits one normal completion notice', async () => {
    const turnGate = deferred<PromptResult>()
    let turnCount = 0
    const fx = await createAutoArchiveHarness({
      onPrompt: async (_acpId, _text, target) => {
        turnCount += 1
        if (turnCount === 1) {
          fx.emitReply(target, 'Working on first pass.')
          return turnGate.promise
        }
        fx.emitReply(target, 'Handled queued message.')
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    const created = await fx.sessions.create(
      { agentId: 'claude-code', projectPath: fx.repoDir },
      'win-1',
    )
    const promptRun = fx.sessions.prompt(
      created.id,
      [{ type: 'text', text: 'Initial task.' }],
      'win-1',
    )
    await flushMicrotasks()

    // User queues a follow-up BEFORE agent calls archive_session -> remains in queue!
    await fx.sessions.queue(
      created.id,
      [{ type: 'text', text: 'Also check dark mode contrast.' }],
      'win-1',
    )
    const toolRes = await fx.tools.call(
      { sessionId: created.id, project: fx.repoDir },
      'archive_session',
      { summary: SAMPLE_SUMMARY },
    )
    const itemId = (toolRes.structuredContent as { inboxItemId: string }).inboxItemId

    turnGate.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await promptRun
    await flushMicrotasks()

    // Queued message prevented archiving; first turn emitted a normal turn-ended notice without inboxItemId.
    expect(fx.sessions.summary(created.id).archivedAt).toBeNull()
    expect(fx.inboxStore.get(itemId)?.sessionArchived).toBeUndefined()
    const noticesForTurn1 = fx.attentionEvents.filter(
      (e) => e.sessionId === created.id && e.kind === 'turn-ended',
    )
    expect(noticesForTurn1.some((e) => e.meta?.inboxItemId !== undefined)).toBe(false)
    expect(noticesForTurn1.length).toBeGreaterThanOrEqual(1)
  })

  it('emits one normal completion notification when auto-archive fails at turn end', async () => {
    const turnGate = deferred<PromptResult>()
    const fx = await createAutoArchiveHarness({
      onPrompt: async (_acpId, _text, target) => {
        fx.emitReply(target, 'Finished edits.')
        return turnGate.promise
      },
    })

    const created = await fx.sessions.create(
      { agentId: 'claude-code', projectPath: fx.repoDir },
      'win-1',
    )
    const promptRun = fx.sessions.prompt(
      created.id,
      [{ type: 'text', text: 'Do task and archive.' }],
      'win-1',
    )
    await flushMicrotasks()

    await fx.tools.call({ sessionId: created.id, project: fx.repoDir }, 'archive_session', {
      summary: SAMPLE_SUMMARY,
    })
    const spy = vi.spyOn(fx.sessions, 'archive').mockRejectedValueOnce(new Error('disk full'))

    turnGate.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await promptRun
    await flushMicrotasks()
    spy.mockRestore()

    expect(fx.sessions.summary(created.id).archivedAt).toBeNull()
    const turnEnded = fx.attentionEvents.filter(
      (e) => e.sessionId === created.id && e.kind === 'turn-ended',
    )
    expect(turnEnded).toHaveLength(1)
    expect(turnEnded[0]?.meta?.inboxItemId).toBeUndefined()
  })

  it('updates an unarchived summary in place on the next attempt, and creates a new item only after archive or user reply', async () => {
    const fx = await createAutoArchiveHarness()
    const created = await fx.sessions.create(
      { agentId: 'claude-code', projectPath: fx.repoDir },
      'win-1',
    )

    // 1. First summary written, archive cancelled; user even reads it.
    const first = await fx.inboxController.postAutoArchiveSummary(created.id, {
      title: 'Pass 1 summary',
      context: 'First pass work.',
      notDone: 'Leftover from pass 1',
    })
    fx.inboxStore.markRead(first.id, false)
    expect(fx.inboxStore.get(first.id)?.unread).toBe(false)

    // 2. Second attempt updates the SAME item (refreshes unread + timestamps, replaces content).
    fx.advanceClock(60_000)
    const second = await fx.inboxController.postAutoArchiveSummary(created.id, {
      title: 'Pass 2 summary',
      context: 'Finished everything after follow-up.',
    })
    expect(second.id).toBe(first.id)
    expect(second.unread).toBe(true)
    expect(second.createdAt).toBeGreaterThan(first.createdAt)
    expect(second.notDone).toBeUndefined()
    expect(fx.inboxStore.list()).toHaveLength(1)

    // 3. Archive succeeds -> marks sessionArchived & wasArchived; restore then archive again creates a NEW item.
    await fx.sessions.archive(created.id, true, { autoArchive: { inboxItemId: second.id } })
    expect(fx.inboxStore.get(second.id)?.sessionArchived).toBe(true)
    expect(fx.inboxStore.get(second.id)?.wasArchived).toBe(true)
    await fx.sessions.unarchive(created.id)
    expect(fx.inboxStore.get(second.id)?.sessionArchived).toBeUndefined()
    expect(fx.inboxStore.get(second.id)?.wasArchived).toBe(true)

    fx.advanceClock(60_000)
    const third = await fx.inboxController.postAutoArchiveSummary(created.id, {
      title: 'Second archive run',
      context: 'New cycle completed.',
    })
    expect(third.id).not.toBe(second.id)
    expect(fx.inboxStore.list()).toHaveLength(2)

    // 4. If user replies to an unarchived summary (status becomes done), the next summary is also NEW.
    fx.inboxStore.markAnswered(third.id, { text: 'One more tweak' })
    fx.advanceClock(60_000)
    const fourth = await fx.inboxController.postAutoArchiveSummary(created.id, {
      title: 'After user reply',
      context: 'Applied tweak.',
    })
    expect(fourth.id).not.toBe(third.id)
    expect(fx.inboxStore.list()).toHaveLength(3)
  })

  it('writes Bot work autoArchiveSummary before archiving, reuses existing open item, and skips archive on write failure', async () => {
    const fx = await createAutoArchiveHarness()
    const created = await fx.sessions.create(
      {
        agentId: 'claude-code',
        projectPath: fx.repoDir,
        title: '补退款文档',
        bot: { botId: 'bot-ju', botName: '小橘', role: 'work' },
      },
      'win-1',
    )

    const request = {
      id: 'req-doc-1',
      botId: 'bot-ju',
      title: '补退款文档',
      summary:
        '退款文档补齐了，加了两个例子\n补充了退款回调参数和两个完整示例。\n没做的：英文版文档尚未更新。',
      workedMs: 3 * 60_000,
      delivery: {
        summary: '退款文档补齐了，加了两个例子',
        files: 2,
        added: 42,
        removed: 5,
        checks: [],
        checksMs: null,
        rule: null,
        steps: [],
        base: 'main',
        reportedAt: Date.now(),
      },
    } as unknown as BotRequest

    const payload = buildBotWorkAutoArchiveSummary(request)
    expect(payload.title).toBe('退款文档补齐了，加了两个例子')
    expect(payload.context).toContain('补充了退款回调参数')
    expect(payload.notDone).toBe('英文版文档尚未更新。')
    expect(payload.facts?.[0]?.value).toBe('+42 -5')

    // Bold markdown title line and colon-inside-bold "**没做的：** ..." strip delimiters cleanly.
    const boldTitlePayload = buildBotWorkAutoArchiveSummary({
      ...request,
      delivery: null,
      summary:
        '**退款文档补齐了，加了两个例子**\n\n补充了满减券部分退款示例。\n\n**没做的：** 首屏图片还有一点抖。',
    } as unknown as BotRequest)
    expect(boldTitlePayload.title).toBe('退款文档补齐了，加了两个例子')
    expect(boldTitlePayload.context).toBe('补充了满减券部分退款示例。')
    expect(boldTitlePayload.notDone).toBe('首屏图片还有一点抖。')

    // Sentinel "no remaining work" phrases ("无", "没有", "None", "N/A") are treated as omitted.
    for (const emptyPhrase of [
      '**没做的：** 无',
      '没做的：没有。',
      '**Not done:** None.',
      'Not done: N/A',
    ]) {
      const noLeftover = buildBotWorkAutoArchiveSummary({
        ...request,
        delivery: null,
        summary: `**退款文档补齐了**\n\n已补全全部章节。\n\n${emptyPhrase}`,
      } as unknown as BotRequest)
      expect(noLeftover.notDone).toBeUndefined()
      expect(noLeftover.context).toBe('已补全全部章节。')
    }

    // Existing open Inbox message posted by the Bot work session gets updated in place (no duplicate).
    const existing = fx.inboxController.postFromTool(created.id, {
      kind: 'report',
      renderKind: 'report',
      title: '草稿已写好',
      context: '初版完成。',
      blobs: [],
    })!

    const archiveCalls: string[] = []
    await fx.inboxController.archiveWithBotWorkSummary(created.id, payload, async (inboxItemId) => {
      archiveCalls.push(inboxItemId)
      await fx.sessions.archive(created.id, true, { autoArchive: { inboxItemId } })
    })

    expect(archiveCalls).toEqual([existing.id])
    expect(fx.inboxStore.list()).toHaveLength(1)
    const updated = fx.inboxStore.get(existing.id)!
    expect(updated.autoArchiveSummary).toBe(true)
    expect(updated.botId).toBe('bot-ju')
    expect(updated.sender).toEqual({ kind: 'session', id: created.id })
    expect(updated.title).toBe('退款文档补齐了，加了两个例子')
    expect(updated.notDone).toBe('英文版文档尚未更新。')
    expect(updated.sessionArchived).toBe(true)
    expect(fx.sessions.summary(created.id).archivedAt).not.toBeNull()

    // Write failure must prevent archiving.
    const created2 = await fx.sessions.create(
      {
        agentId: 'claude-code',
        projectPath: fx.repoDir,
        title: '整理上周反馈',
        bot: { botId: 'bot-ju', botName: '小橘', role: 'work' },
      },
      'win-1',
    )
    const failSpy = vi
      .spyOn(fx.inboxStore, 'upsertAutoArchiveSummary')
      .mockRejectedValueOnce(new Error('disk full'))
    const doArchive2 = vi.fn(async () => {})
    await expect(
      fx.inboxController.archiveWithBotWorkSummary(created2.id, payload, doArchive2),
    ).rejects.toThrow('disk full')
    failSpy.mockRestore()
    expect(doArchive2).not.toHaveBeenCalled()
    expect(fx.sessions.summary(created2.id).archivedAt).toBeNull()
  })
})
