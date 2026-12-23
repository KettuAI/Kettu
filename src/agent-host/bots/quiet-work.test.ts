// Work a Bot hands out with `report: false`: its chat sleeps through a normal end, and hears of
// everything else (#10189).

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BotRequest } from '@shared/bots'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { BotManager } from './manager'
import type { BotManagerDeps, BotSessionBridge } from './manager-deps'

const APP = '/Users/dev/app'
let dir: string
const managers: BotManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-bot-quiet-'))
})

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.dispose()
  await rm(dir, { recursive: true, force: true })
})

async function setup() {
  let seq = 0
  let clock = 1_700_000_000_000
  const sent: { sessionId: string; text: string }[] = []
  const reports: { sessionId: string; text: string }[] = []
  const bridge = {
    createMainSession: async () => ({ sessionId: `main-${++seq}` }),
    createWorkSession: async () => ({ sessionId: `work-${++seq}`, branch: null }),
    sendMessage: async (sessionId: string, content: { text?: string }[]) => {
      sent.push({ sessionId, text: content.map((block) => block.text ?? '').join('\n') })
    },
    deliverReport: async (sessionId: string, text: string) => {
      reports.push({ sessionId, text })
      return true
    },
    addNotice: () => {},
    readLatestReply: async () => 'All tidy.',
    archiveSession: async () => {},
    deleteSession: async () => {},
    renameSession: () => {},
    countBotWorkSessions: () => 0,
    isBotMainNonEmpty: () => true,
    hasActiveMainSession: () => true,
    chatSessionState: () => 'active',
    isSessionRunning: () => false,
    upsertReceiptJob: () => {},
    addHandoffEntry: () => null,
    updateHandoffEntry: () => {},
  } as unknown as BotSessionBridge
  const make = async () => {
    const manager = new BotManager({
      userDataPath: dir,
      platform: 'darwin',
      homeDir: dir,
      hostName: () => 'Mac',
      settings: () => ({ ...DEFAULT_SETTINGS, locale: 'en', startModes: {} }),
      projects: () => [{ path: APP, name: 'app', missing: false, lastOpenedAt: 1 }],
      agents: () => [],
      sessions: bridge,
      emit: () => {},
      log: () => {},
      now: () => clock,
      reportDebounceMs: 5,
    } as unknown as BotManagerDeps)
    managers.push(manager)
    await manager.load()
    return manager
  }
  const manager = await make()
  const bot = await manager.create({
    name: 'Tidy',
    handle: 'tidy',
    agentId: 'claude-code',
    grants: [{ kind: 'project', hostId: null, path: APP, level: 'commands' }],
  })
  const chat = await manager.ensureMainSession(bot.id)
  const start = (title: string, report?: false, over: object = {}) =>
    manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: APP,
      title,
      prompt: title,
      source: { kind: 'main', sessionId: chat, hostId: null },
      ...(report === false ? { report } : {}),
      ...over,
    })
  const end = (request: BotRequest, error?: string) =>
    manager.onLocalSessionUpdate({
      sessionId: request.sessionId!,
      status: error ? 'failed' : 'ready',
      permissionCount: 0,
      ...(error ? { error } : {}),
      lastTurnEndedAt: (clock += 1000),
      lastTurnReason: error ? null : 'end_turn',
    })
  const find = async (id: string, from = manager) =>
    (await from.workOf(bot.id)).find((item) => item.id === id)!
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60))
  const heard = (text: string) =>
    vi.waitFor(() => expect(sent.some((item) => item.text.includes(text))).toBe(true))
  sent.length = 0
  return { manager, make, bot, chat, sent, reports, start, end, find, settle, heard }
}

it('ends without waking the chat, and keeps its result, across a restart too', async () => {
  const h = await setup()
  const quiet = await h.start('Quiet job', false)
  await h.end(quiet)
  await h.settle()
  expect(h.sent).toEqual([])
  expect(await h.find(quiet.id)).toMatchObject({ status: 'delivered', summary: 'All tidy.' })

  const loud = await h.start('Loud job')
  await h.end(loud)
  await h.heard('Loud job')
  expect(h.sent.some((item) => item.text.includes('Quiet job'))).toBe(false)

  await h.manager.dispose()
  const again = await h.make()
  expect((await h.find(quiet.id, again)).source).toMatchObject({
    kind: 'main',
    reportPolicy: 'on_error',
  })
})

it('wakes the chat when it fails', async () => {
  const h = await setup()
  await h.end(await h.start('Broken job', false), 'Disk full')
  await h.heard('Disk full')
})

it('asks the chat what it needs answered', async () => {
  const h = await setup()
  const request = await h.start('Asking job', false)
  await h.manager.onWorkPermissionRequested({
    workSessionId: request.sessionId!,
    botId: h.bot.id,
    requestId: 'perm-1',
    toolEntryId: 'tool-1',
    toolTitle: 'Write notes.md',
    toolKind: 'edit',
    agentId: 'claude-code',
    hostId: null,
    hostName: 'Mac',
    projectPath: APP,
    locations: [],
    permission: {
      requestId: 'perm-1',
      options: [{ id: 'allow', name: 'Allow once', kind: 'allow_once' }],
    },
    reason: 'outside_scope',
    requiresUser: true,
  })
  expect(h.reports).toHaveLength(1)
  expect(h.reports[0]!.sessionId).toBe(h.chat)
})

it('reports a follow-up that wants it, and silences only work it reopened', async () => {
  const h = await setup()
  const follow = async (request: BotRequest, report: boolean) => {
    const rearmed = await h.manager.rearmForRework(null, request.sessionId!)
    h.manager.keepFollowUpReport(null, request.sessionId!, { report, rearmed: rearmed !== null })
    return rearmed
  }
  const quiet = await h.start('Quiet job', false)
  await h.end(quiet)
  await follow(quiet, true)
  await h.end(quiet)
  await h.heard('Quiet job')

  // Still running, so its first report is owed whatever the follow-up says.
  const owed = await h.start('Owed job')
  expect(await follow(owed, false)).toBeNull()
  await h.end(owed)
  await h.heard('Owed job')

  h.sent.length = 0
  await follow(owed, false)
  await h.end(owed)
  await h.settle()
  expect(h.sent).toEqual([])

  // A follow-up that never went out leaves the choice as it was.
  const undone = await follow(owed, true)
  await undone!.rollback()
  expect((await h.find(owed.id)).source.reportPolicy).toBe('on_error')
})

it("lets work in the Bot's own folder finish without a report it did not want", async () => {
  const h = await setup()
  const folder = await h.start('Folder job', undefined, { workspace: true, projectPath: '' })
  const child = await h.start('Child job', false, {
    source: undefined,
    parentSessionId: folder.sessionId!,
  })
  expect(child.parentRequestId).toBe(folder.id)
  await h.end(folder)
  expect((await h.find(folder.id)).status).toBe('running')
  await h.end(child)
  await vi.waitFor(async () => expect((await h.find(folder.id)).status).toBe('delivered'))
  expect(h.reports).toEqual([])
  await h.heard('Folder job')
})
