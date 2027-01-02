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
import { returnedFile, sessionsFile } from '../storage'
import type { SessionEvents, SessionMcp } from './deps'
import type { GivenTools } from './tool-reminders'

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
    newSession: async () => ({ sessionId: `acp-${++nextNewId}`, config: [] }),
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
