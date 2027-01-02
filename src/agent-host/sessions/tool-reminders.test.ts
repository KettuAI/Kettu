import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { replyCardsPrompt, type ReplyCardMode } from '@shared/reply-cards'
import type { HostSettings } from '@shared/settings'
import type { StopReason, ThreadEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptBlock, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { titleWithoutAhead, withoutAhead } from '../session-updates'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile, type SessionRecord } from '../storage'
import type { SessionEvents, SessionMcp, SessionTimings } from './deps'
import type { Live } from './live'
import { ToolReminders, type GivenTools } from './tool-reminders'

let dir = ''
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-tool-reminders-'))
})

afterEach(async () => {
  const created = managers.splice(0)
  for (const manager of created) manager.shutdown()
  await Promise.all(created.map((manager) => manager.flush()))
  await rm(dir, { recursive: true, force: true })
})

const text = (blocks: readonly PromptBlock[]) =>
  blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')

/** A host on `dir`; another on the same folder resumes what the first one had. */
async function host(tools: {
  given: GivenTools | null
  guide?: string | (() => string)
  replyCards?: ReplyCardMode
  systemPromptAppend?: boolean
  timings?: Partial<SessionTimings>
  gateNewSession?: () => Promise<void>
}) {
  let replyCards: ReplyCardMode = tools.replyCards ?? 'auto'
  const baseSettings = {
    startModes: {},
    startedSessions: { working: null, reports: null, unarchived: null },
  }
  const currentSettings = () => ({ ...baseSettings, replyCards }) as unknown as HostSettings
  const targets = new Map<string, SessionTarget>()
  const prompts: { text: string; end: (reason?: StopReason) => void }[] = []
  const steers: string[] = []
  let nextNewId = 0
  const connection = {
    ownInstructions: tools.guide === undefined && !tools.systemPromptAppend,
    systemPromptAppend: tools.systemPromptAppend === true,
    register: (id: string, target: SessionTarget) => void targets.set(id, target),
    unregister: (id: string) => void targets.delete(id),
    newSession: async () => {
      await tools.gateNewSession?.()
      return { sessionId: `acp-${++nextNewId}`, config: [] }
    },
    resumeSession: async () => ({ config: [] }),
    closeSession: async () => {},
    prompt: (_id: string, blocks: readonly PromptBlock[]) =>
      new Promise((resolve) => {
        const end = (stopReason: StopReason = 'end_turn') => resolve({ stopReason })
        prompts.push({ text: text(blocks), end })
      }),
    steer: async (_id: string, blocks: readonly PromptBlock[]) => {
      steers.push(text(blocks))
      return 'injected'
    },
    cancel: async () => {},
  } as unknown as AgentConnection
  const capabilities = { steering: true, resumeSession: true, closeSession: true, mcpHttp: true }
  const runtime = { agentId: 'codex', kettu: true, init: { capabilities }, connection }
  const agents = {
    has: () => true,
    isDisabled: () => false,
    assertEnabled: () => {},
    name: () => 'Codex',
    runningConfig: () => null,
    sessionsChanged: () => {},
    restoreConfig: (_agentId: string, config: unknown[]) => config,
    status: () => ({ id: 'codex', name: 'Codex', capabilities, limits: [] }),
    whileOpening: (_agentId: string, start: Promise<unknown>) => start,
    runtime: () => runtime,
    ensureReady: async () => runtime,
    signedIn: () => {},
    authRequired: () => {},
    offersFullAccess: () => true,
    hasContext: () => false,
    refreshLimits: async () => {},
  } as unknown as AgentManager
  const mcp = {
    servers: () => [{ type: 'http', name: 'kettu', url: 'http://127.0.0.1:1/mcp', headers: [] }],
    library: () => [],
    guide: () =>
      typeof tools.guide === 'function'
        ? tools.guide()
        : (tools.guide ??
          (tools.systemPromptAppend ? `Guide\n\n${replyCardsPrompt(replyCards)}`.trim() : '')),
    given: () => tools.given,
    detached: () => {},
    turnEnded: () => {},
  } as unknown as SessionMcp
  const diagnostics = new Diagnostics()
  const logged = vi.spyOn(diagnostics, 'log')
  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    mcp,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => false,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics,
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: currentSettings,
    ...(tools.timings ? { timings: tools.timings } : {}),
  })
  managers.push(sessions)
  await sessions.load()
  const send = async (id: string, message: string) => {
    const before = prompts.length
    await sessions.prompt(id, [{ type: 'text', text: message }])
    await vi.waitFor(() => expect(prompts).toHaveLength(before + 1))
    return prompts.at(-1)!.text
  }
  const end = async (id: string) => {
    prompts.at(-1)!.end()
    await vi.waitFor(async () => expect((await sessions.open(id)).session.status).toBe('ready'))
  }
  let compactions = 0
  const compact = (acpId = 'acp-1') => {
    const entry = {
      kind: 'compaction',
      id: `c:${++compactions}`,
      status: 'completed',
      summary: '',
    } as ThreadEntry
    targets.get(acpId)!.apply({ patches: [{ op: 'entry.add', entry }], effects: [] })
  }
  const setReplyCards = (mode: ReplyCardMode) => {
    const prev = currentSettings()
    replyCards = mode
    sessions.settingsChanged(prev, currentSettings())
  }
  const turns = () =>
    logged.mock.calls.map(([, message]) => message).filter((line) => line.includes('a turn starts'))
  return { sessions, prompts, steers, send, end, compact, turns, setReplyCards }
}

const create = async (h: Awaited<ReturnType<typeof host>>) =>
  (await h.sessions.create({ agentId: 'codex', projectPath: '/repo' })).id

const withServers: GivenTools = { groups: ['browser', 'ssh'], servers: true }

it('reminds the agent once after a compaction, unseen in the thread', async () => {
  const h = await host({ given: withServers })
  const id = await create(h)
  expect(await h.send(id, 'Check the server')).toBe('Check the server')
  h.compact()
  h.compact()
  await h.end(id)
  const sent = await h.send(id, 'Go on')
  expect(sent).toContain('ssh_list_servers')
  expect(withoutAhead(sent)).toBe('Go on')
  expect(titleWithoutAhead(sent)).toBe('Go on')
  const users = (await h.sessions.open(id)).entries.filter((entry) => entry.kind === 'user')
  expect(users.at(-1)).toMatchObject({ content: [{ type: 'text', text: 'Go on' }] })
  await h.end(id)
  expect(await h.send(id, 'And now')).toBe('And now')
  expect(h.turns().map((line) => line.split('tools ')[1])).toEqual([
    'browser, ssh; no reminder of them',
    'browser, ssh; reminded of them after a compaction',
    'browser, ssh; no reminder of them',
  ])
})

it('reminds the agent after its session is resumed', async () => {
  const first = await host({ given: withServers })
  const id = await create(first)
  await first.send(id, 'Check the server')
  await first.end(id)
  await first.sessions.flush()
  first.sessions.shutdown()
  await first.sessions.flush()
  const next = await host({ given: withServers })
  expect(await next.send(id, 'Go on')).toContain('ssh_list_servers')
  await next.end(id)
  expect(await next.send(id, 'And now')).toBe('And now')
})

it('says nothing where the agent reaches no server, and logs the tools it has', async () => {
  const h = await host({ given: { groups: ['browser'], servers: false } })
  const id = await create(h)
  await h.send(id, 'Check the server')
  h.compact()
  await h.end(id)
  expect(await h.send(id, 'Go on')).toBe('Go on')
  expect(h.turns().at(-1)).toContain('browser; no reminder of them')
})

it('leaves a command alone and reminds with the message after it', async () => {
  const h = await host({ given: withServers })
  const id = await create(h)
  await h.send(id, 'Check the server')
  h.compact()
  await h.end(id)
  expect(await h.send(id, '/status')).toBe('/status')
  await h.end(id)
  expect(await h.send(id, 'Go on')).toContain('<kettu-tools>')
})

it('sends no reminder beside the guide that goes again after a compaction', async () => {
  const guide = '<kettu-guide>\nManaged SSH: ssh_list_servers\n</kettu-guide>'
  const h = await host({ given: withServers, guide })
  const id = await create(h)
  await h.send(id, 'Check the server')
  h.compact()
  await h.end(id)
  const sent = await h.send(id, 'Go on')
  expect(sent).toContain('<kettu-guide>')
  expect(sent).not.toContain('<kettu-tools>')
  await h.end(id)
  expect(await h.send(id, 'And now')).toBe('And now')
})

it('notifies hot user and Bot main sessions once when replyCards switches off and handles round-trip toggles', async () => {
  const h = await host({ given: { groups: ['browser'], servers: false } })
  const userId = await create(h)
  const botDir = path.join(dir, 'bot-workspace')
  const { sessionId: botId } = await h.sessions.createBotMainSession({
    title: 'Ops Bot',
    workspaceDir: botDir,
    workspaceScoped: false,
    bot: {
      id: 'bot-ops',
      name: 'Ops',
      handle: 'ops',
      description: '',
      avatar: { kind: 'monogram', text: 'O', palette: 'indigo' },
      agentId: 'codex',
      model: null,
      effort: null,
      grants: [],
      limits: {
        maxConcurrent: 4,
        maxDaily: null,
        timeLimitMinutes: null,
        inactivityLimitMinutes: null,
        maxUnattendedRounds: 10,
      },
      paused: false,
      mainSessionId: null,
      chats: [],
      createdAt: 1,
      updatedAt: 1,
    },
  })

  expect(await h.send(userId, 'Summarize metrics')).toBe('Summarize metrics')
  await h.end(userId)
  expect(await h.send(botId, 'Check status')).toBe('Check status')
  await h.end(botId)

  // Flip-flop auto -> off -> auto before sending cancels the pending reminder.
  h.setReplyCards('off')
  h.setReplyCards('auto')
  expect(await h.send(userId, 'No toggle noise')).toBe('No toggle noise')
  await h.end(userId)

  // Switching to off defers past slash commands, delivers once unseen in the thread, and stops repeating.
  h.setReplyCards('off')
  expect(await h.send(userId, '/status')).toBe('/status')
  await h.end(userId)

  const userOffSent = await h.send(userId, 'Compare options')
  expect(userOffSent).toContain('<kettu-cards>')
  expect(userOffSent).toContain('reply cards are turned off')
  expect(withoutAhead(userOffSent)).toBe('Compare options')
  expect(titleWithoutAhead(userOffSent)).toBe('Compare options')
  const userEntries = (await h.sessions.open(userId)).entries.filter((e) => e.kind === 'user')
  expect(userEntries.at(-1)).toMatchObject({ content: [{ type: 'text', text: 'Compare options' }] })
  await h.end(userId)
  expect(await h.send(userId, 'Next turn plain')).toBe('Next turn plain')
  await h.end(userId)

  const botOffSent = await h.send(botId, 'Daily digest')
  expect(botOffSent).toContain('<kettu-cards>')
  expect(withoutAhead(botOffSent)).toBe('Daily digest')
  await h.end(botId)
  expect(await h.send(botId, 'Follow up')).toBe('Follow up')
  await h.end(botId)

  // Re-enabling after an off note was already sent tells the agent once; cancelling back to off before send sends nothing.
  h.setReplyCards('ask')
  h.setReplyCards('off')
  expect(await h.send(userId, 'Still off')).toBe('Still off')
  await h.end(userId)

  h.setReplyCards('ask')
  const reenabled = await h.send(userId, 'Draw a chart if asked')
  expect(reenabled).toContain('<kettu-cards>')
  expect(reenabled).toContain('on-request')
  await h.end(userId)

  // Moving from ask -> auto after re-enabling also informs the agent once that automatic mode is back.
  h.setReplyCards('auto')
  const backToAuto = await h.send(userId, 'Summarize numbers')
  expect(backToAuto).toContain('<kettu-cards>')
  expect(backToAuto).toContain('automatic')
  await h.end(userId)
  expect(await h.send(userId, 'After re-enable')).toBe('After re-enable')
  await h.end(userId)
})

it('does not send spurious card reminders to sessions started while replyCards is off, and drops prepared drafts on toggle', async () => {
  const h = await host({ given: null, replyCards: 'off' })
  const startedOffId = await create(h)
  expect(await h.send(startedOffId, 'First')).toBe('First')
  await h.end(startedOffId)

  const prepared = await h.sessions.prepare({ agentId: 'codex', projectPath: '/repo' }, 'port-1')
  h.setReplyCards('auto')
  await vi.waitFor(() => expect(h.sessions.has(prepared.id)).toBe(false))

  expect(await h.send(startedOffId, 'After auto')).toBe('After auto')
  await h.end(startedOffId)
  h.setReplyCards('off')
  expect(await h.send(startedOffId, 'Back to off')).toBe('Back to off')
  await h.end(startedOffId)
})

it('reminds a cold-reloaded systemPromptAppend session once when its frozen prefix had reply cards and replyCards is now off', async () => {
  const first = await host({ given: null, replyCards: 'auto', systemPromptAppend: true })
  const id = await create(first)
  expect(await first.send(id, 'Turn 1')).toBe('Turn 1')
  await first.end(id)
  await first.sessions.flush()
  first.sessions.shutdown()
  await first.sessions.flush()

  // Restart with replyCards: 'off': stale frozen prefix is refreshed and one <kettu-cards> off-note is sent.
  const second = await host({ given: null, replyCards: 'off', systemPromptAppend: true })
  const firstAfterRestart = await second.send(id, 'Turn 2 after restart')
  expect(firstAfterRestart).toContain('<kettu-cards>')
  expect(firstAfterRestart).toContain('reply cards are turned off')
  expect(withoutAhead(firstAfterRestart)).toBe('Turn 2 after restart')
  await second.end(id)
  expect(await second.send(id, 'Turn 3')).toBe('Turn 3')
  await second.end(id)
  await second.sessions.flush()
  second.sessions.shutdown()
  await second.sessions.flush()

  // A subsequent restart hits the already-refreshed clean prefix and sends no reminder again.
  const third = await host({ given: null, replyCards: 'off', systemPromptAppend: true })
  expect(await third.send(id, 'Turn 4 after second restart')).toBe('Turn 4 after second restart')
  await third.end(id)
})

it('skips <kettu-cards> when a post-compaction guide already goes ahead of the prompt', async () => {
  let mode: ReplyCardMode = 'auto'
  const h = await host({
    given: null,
    guide: () => `Tools guide.\n\n${replyCardsPrompt(mode)}`.trim(),
  })
  const id = await create(h)
  expect(await h.send(id, 'Start')).toContain('<kettu-guide>')
  h.compact()
  await h.end(id)
  mode = 'off'
  h.setReplyCards('off')
  const afterCompact = await h.send(id, 'Continue')
  expect(afterCompact).toContain('<kettu-guide>')
  expect(afterCompact).not.toContain('<kettu-cards>')
  await h.end(id)
})

it('preserves enabled state across auto <-> ask -> off and cancels obsolete off notes after idle release', async () => {
  const h = await host({
    given: null,
    timings: { releaseHiddenMs: 15, releaseShownMs: 15, releaseUnusedMs: 15 },
  })
  const askThenOffId = await create(h)
  const autoThenOffId = await create(h)
  const releasedId = await create(h)
  expect(await h.send(askThenOffId, 'Turn 1')).toBe('Turn 1')
  await h.end(askThenOffId)
  expect(await h.send(autoThenOffId, 'Turn 1')).toBe('Turn 1')
  await h.end(autoThenOffId)
  expect(await h.send(releasedId, 'Turn 1')).toBe('Turn 1')
  await h.end(releasedId)

  // Neither auto -> ask nor ask -> auto marks the session 'never', so subsequent -> off emits the off note.
  h.setReplyCards('ask')
  h.setReplyCards('off')
  expect(await h.send(askThenOffId, 'After ask -> off')).toContain('<kettu-cards>')
  await h.end(askThenOffId)

  h.setReplyCards('ask')
  h.setReplyCards('auto')
  h.setReplyCards('off')
  expect(await h.send(autoThenOffId, 'After ask -> auto -> off')).toContain('<kettu-cards>')
  await h.end(autoThenOffId)

  // Wait for releasedId to idle-release out of live memory while off, then switch back to auto:
  // resuming releasedId must not deliver a stale off note.
  await vi.waitFor(() => expect(h.sessions.summary(releasedId).status).toBe('closed'))
  h.setReplyCards('auto')
  expect(await h.send(releasedId, 'Resumed after returning to auto')).toBe(
    'Resumed after returning to auto',
  )
  await h.end(releasedId)
})

it('delivers off notes to unloaded or legacy non-systemPromptAppend sessions and survives double restart after prefix clear', async () => {
  // Seed a legacy pre-replyCardsState prompt-ahead session (memorySentTo already set) and a Bot main session.
  const seed = sessionsFile(dir, () => {})
  seed.save({
    version: 1,
    sessions: [
      {
        id: 'legacy-ahead-user',
        agentId: 'codex',
        acpSessionId: 'acp-legacy-user',
        memorySentTo: 'acp-legacy-user',
        projectPath: '/repo',
        title: 'Legacy User',
        createdAt: 1,
        updatedAt: 2,
        lastViewedAt: null,
        parentId: null,
        origin: 'user',
        description: null,
        branch: null,
      },
      {
        id: 'legacy-ahead-bot',
        agentId: 'codex',
        acpSessionId: 'acp-legacy-bot',
        memorySentTo: 'acp-legacy-bot',
        projectPath: '/repo',
        title: 'Legacy Bot',
        createdAt: 1,
        updatedAt: 2,
        lastViewedAt: null,
        parentId: null,
        origin: 'bot_main',
        bot: { botId: 'bot-ops', role: 'main', botName: 'Ops', botHandle: 'ops' },
        description: null,
        branch: null,
      },
    ],
  })
  await seed.flush()

  // Also create a systemPromptAppend session under auto so its frozen prefix has reply cards.
  const first = await host({ given: null, replyCards: 'auto', systemPromptAppend: true })
  const agyId = await create(first)
  expect(await first.send(agyId, 'Initial turn')).toBe('Initial turn')
  await first.end(agyId)
  await first.sessions.flush()
  first.sessions.shutdown()
  await first.sessions.flush()

  // Restart #1 with replyCards: 'off': open agyId without sending a message (clearing & re-freezing
  // its promptPrefixRef), then shut down again before any turn runs.
  const second = await host({ given: null, replyCards: 'off', systemPromptAppend: true })
  await second.sessions.open(agyId)
  await second.sessions.flush()
  second.sessions.shutdown()
  await second.sessions.flush()

  // Restart #2 still with replyCards: 'off': agyId and both legacy unloaded sessions all get one off note.
  const third = await host({
    given: null,
    replyCards: 'off',
    guide: () => 'Tools guide.',
  })
  expect(await third.send('legacy-ahead-user', 'Hello user')).toContain('<kettu-cards>')
  await third.end('legacy-ahead-user')
  expect(await third.send('legacy-ahead-user', 'Second user')).toBe('Second user')
  await third.end('legacy-ahead-user')

  expect(await third.send('legacy-ahead-bot', 'Hello bot')).toContain('<kettu-cards>')
  await third.end('legacy-ahead-bot')
  expect(await third.send('legacy-ahead-bot', 'Second bot')).toBe('Second bot')
  await third.end('legacy-ahead-bot')

  expect(await third.send(agyId, 'After double restart')).toContain('<kettu-cards>')
  await third.end(agyId)
  expect(await third.send(agyId, 'Next turn')).toBe('Next turn')
  await third.end(agyId)
})

it('retains a switch to off made while session/new is awaiting completion', async () => {
  let enteredNew!: () => void
  const entered = new Promise<void>((resolve) => {
    enteredNew = resolve
  })
  let releaseNew!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseNew = resolve
  })
  const h = await host({
    given: null,
    replyCards: 'auto',
    systemPromptAppend: true,
    gateNewSession: () => {
      enteredNew()
      return gate
    },
  })
  const creating = h.sessions.create({
    agentId: 'codex',
    projectPath: '/repo',
    prompt: [{ type: 'text', text: 'First prompt' }],
  })
  await entered
  // Turn replyCards off while newSession is in flight (record.acpSessionId is still '').
  h.setReplyCards('off')
  releaseNew()
  const created = await creating
  await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
  expect(h.prompts[0]!.text).toContain('<kettu-cards>')
  expect(withoutAhead(h.prompts[0]!.text)).toBe('First prompt')
  await h.end(created.id)
})

it('records the mode actually delivered when replyCards changes during the dispatch wait, rolls back unsent attempts, skips subagents, and strips co-occurring <kettu-tools> + <kettu-cards>', () => {
  let mode: ReplyCardMode = 'off'
  const reminders = new ToolReminders({
    given: () => withServers,
    log: () => {},
    replyCards: () => mode,
  })
  const record = {
    id: 's1',
    agentId: 'codex',
    acpSessionId: 'acp-1',
    origin: 'user',
    replyCardsState: { acpSessionId: 'acp-1', state: 'on' },
  } as unknown as SessionRecord
  const live = { id: 's1', record } as unknown as Live

  // 1. Subagent exemption: never receives <kettu-cards>.
  const subLive = {
    id: 'sub-1',
    record: { ...record, id: 'sub-1', origin: 'subagent' },
  } as unknown as Live
  expect(text(reminders.with(subLive, [{ type: 'text', text: 'Sub work' }]))).toBe('Sub work')

  // 2. Unsent / failed prompt rollback: neither a normal reminder nor a post-compaction ahead guide
  //    mutates replyCardsState before sent() runs.
  reminders.with(live, [{ type: 'text', text: 'Aborted turn' }])
  expect(record.replyCardsState).toEqual({ acpSessionId: 'acp-1', state: 'on' })
  reminders.with(
    live,
    [{ type: 'text', text: 'Aborted compact turn' }],
    false,
    '<kettu-guide>\nPlain guide.\n</kettu-guide>',
  )
  expect(record.replyCardsState).toEqual({ acpSessionId: 'acp-1', state: 'on' })

  // 3. Co-occurrence of <kettu-tools> and <kettu-cards> on the same turn + clean ahead stripping.
  reminders.mark(live, 'resume')
  const firstWire = reminders.with(live, [{ type: 'text', text: 'Turn 1' }])
  const combined = text(firstWire)
  expect(combined).toContain('<kettu-tools>')
  expect(combined).toContain('<kettu-cards>')
  expect(combined).toContain('reply cards are turned off')
  expect(withoutAhead(combined)).toBe('Turn 1')
  expect(titleWithoutAhead(combined)).toBe('Turn 1')

  // 4. Flip setting back to 'auto' while the prompt is waiting to dispatch, then finish dispatch.
  mode = 'auto'
  reminders.sent(live)
  expect(record.replyCardsState).toEqual({ acpSessionId: 'acp-1', state: 'off' })

  // 5. Next turn sees tracked state 'off' vs current 'auto' and emits the recovery note.
  const secondWire = reminders.with(live, [{ type: 'text', text: 'Turn 2' }])
  expect(text(secondWire)).toContain('reply cards are back on')
  reminders.sent(live)
  expect(record.replyCardsState).toEqual({ acpSessionId: 'acp-1', state: 'auto' })
})
