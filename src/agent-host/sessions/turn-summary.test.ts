import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { Patch, PatchBatch, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { SessionEvents } from './deps'

const FOX = '\ud83e\udd8a'

let dir: string
let sessions: SessionManager
let reply: (target: SessionTarget) => Promise<void>
const batches: PatchBatch[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-turn-summary-'))
  await mkdir(path.join(dir, 'project'))
  batches.length = 0
  let target: SessionTarget
  const capabilities = {
    loadSession: true,
    closeSession: true,
    prompt: { image: false, audio: false, embeddedContext: false },
  }
  const runtime = {
    agentId: 'claude-code' as const,
    init: { capabilities },
    connection: {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_id: string, to: SessionTarget) => {
        target = to
      },
      unregister: () => {},
      newSession: async () => ({ sessionId: 'acp-1', config: [], commands: [] }),
      loadSession: async () => ({ config: [], commands: [] }),
      prompt: async () => {
        await reply(target)
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      cancel: async () => {},
      closeSession: async () => {},
    },
  }
  sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: () => true,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities, limits: [] }),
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
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({} as SessionEvents, {
      get: (_target, name) =>
        name === 'patches' ? (batch: PatchBatch) => batches.push(batch) : () => {},
    }),
    settings: () => ({ startModes: {} }) as never,
  })
  await sessions.load()
})

afterEach(async () => {
  sessions.shutdown()
  await sessions.flush()
  await rm(dir, { recursive: true, force: true })
})

async function turn(patches: Patch[]): Promise<string> {
  reply = async (target) => {
    for (const patch of patches) {
      const sent = batches.length
      target.apply({ patches: [patch], effects: [] })
      // Each piece leaves in a batch of its own, as from an agent that is slow.
      await expect.poll(() => batches.length).toBeGreaterThan(sent)
    }
  }
  const { id } = await sessions.create({
    agentId: 'claude-code',
    projectPath: path.join(dir, 'project'),
  })
  sessions.watch(id, 'phone')
  await sessions.prompt(id, [{ type: 'text', text: 'go' }])
  await expect.poll(() => sessions.summary(id).lastTurn?.summary).toBeDefined()
  return id
}

const said = (markdown: string): Patch => ({
  op: 'entry.add',
  entry: { kind: 'agent', id: 'reply', markdown, attachments: [], streaming: true },
})

it.each([
  [138, `${'a'.repeat(138)}${FOX}`],
  [139, 'a'.repeat(139)],
  [140, 'a'.repeat(140)],
])('sums up a reply with an emoji after %i characters without half of it', async (length, want) => {
  const id = await turn([said(`${'a'.repeat(length)}${FOX} and more`)])
  expect(sessions.summary(id).lastTurn?.summary).toBe(want)
  await sessions.flush()
  expect(await readFile(path.join(dir, 'state', 'sessions.json'), 'utf8')).not.toContain('\\ud')
})

it('keeps an emoji whole that the agent streams in two pieces', async () => {
  const id = await turn([
    said('hi \ud83e'),
    { op: 'entry.appendText', id: 'reply', text: '\udd8a and \ud83e' },
    { op: 'entry.appendText', id: 'reply', text: '\udd8a' },
  ])
  const { entries } = await sessions.snapshot(id)
  expect(entries.find((entry) => entry.id === 'reply')).toMatchObject({
    markdown: `hi ${FOX} and ${FOX}`,
  })
  expect(JSON.stringify(batches)).not.toContain('\\ud')
})
