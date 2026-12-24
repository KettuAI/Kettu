import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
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
async function host(tools: { given: GivenTools | null; guide?: string }) {
  const targets = new Map<string, SessionTarget>()
  const prompts: { text: string; end: (reason?: StopReason) => void }[] = []
  const steers: string[] = []
  const connection = {
    ownInstructions: tools.guide === undefined,
    register: (id: string, target: SessionTarget) => void targets.set(id, target),
    unregister: (id: string) => void targets.delete(id),
    newSession: async () => ({ sessionId: 'acp-1', config: [] }),
    resumeSession: async () => ({ config: [] }),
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
  const capabilities = { steering: true, resumeSession: true, mcpHttp: true }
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
    guide: () => tools.guide ?? '',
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
    settings: () =>
      ({
        startModes: {},
        startedSessions: { working: null, reports: null, unarchived: null },
      }) as never,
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
  const compact = () => {
    const entry = {
      kind: 'compaction',
      id: `c:${++compactions}`,
      status: 'completed',
      summary: '',
    } as ThreadEntry
    targets.get('acp-1')!.apply({ patches: [{ op: 'entry.add', entry }], effects: [] })
  }
  const turns = () =>
    logged.mock.calls.map(([, message]) => message).filter((line) => line.includes('a turn starts'))
  return { sessions, prompts, steers, send, end, compact, turns }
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
