import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, PermissionOption, StopReason, ToolEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type {
  AgentConnection,
  PermissionRequest,
  PromptBlock,
  PromptResult,
  SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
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

function blocksText(blocks: readonly PromptBlock[]): string {
  return blocks
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
    .trim()
}

const ALLOW_WITHOUT_NOTE: PermissionOption[] = [
  { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { id: 'reject-once', name: 'Deny', kind: 'reject_once', note: true },
]

function permissionRequest(id: string): PermissionRequest {
  const entry: ToolEntry = {
    kind: 'tool',
    id,
    title: 'Run tests',
    toolKind: 'execute',
    status: 'pending',
    content: [],
    locations: [],
    rawInput: JSON.stringify({ command: 'npm test' }),
    permission: null,
    permissionResult: null,
  }
  return {
    toolCallId: `call-${id}`,
    toolEntryId: id,
    options: ALLOW_WITHOUT_NOTE,
    output: { patches: [{ op: 'entry.add', entry }], effects: [] },
  }
}

const tempDirs: string[] = []
const managers: SessionManager[] = []

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createHarness(steering: boolean) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-approval-note-'))
  tempDirs.push(dir)
  const repoDir = path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })

  let seq = 0
  const targets = new Map<string, SessionTarget>()
  const prompts: { acpSessionId: string; text: string; done: Deferred<PromptResult> }[] = []
  const steers: { acpSessionId: string; text: string }[] = []

  const makeConfig = (): ConfigOption[] => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [{ value: 'default', name: 'Default' }],
    },
  ]

  const connection: Partial<AgentConnection> = {
    isClosed: false,
    newSession: async () => ({ sessionId: `acp-${++seq}`, config: makeConfig() }),
    resumeSession: async (acpSessionId) => ({ sessionId: acpSessionId, config: makeConfig() }),
    setConfigOption: async () => makeConfig(),
    prompt: async (acpSessionId, blocks: readonly PromptBlock[]) => {
      const done = deferred<PromptResult>()
      prompts.push({ acpSessionId, text: blocksText(blocks), done })
      return done.promise
    },
    ...(steering
      ? {
          steer: async (acpSessionId: string, blocks: readonly PromptBlock[]) => {
            steers.push({ acpSessionId, text: blocksText(blocks) })
            return 'injected' as const
          },
        }
      : {}),
    cancel: async () => {},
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
    init: { capabilities: { steering, resumeSession: true, closeSession: true } },
    connection,
  }

  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: (id: AgentId) => id === 'pi',
      name: () => 'Pi',
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities: { steering }, signIn: 'signed-in' }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      authRequired: () => {},
      signedIn: () => {},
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
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
  })
  managers.push(sessions)
  await sessions.load()

  const created = await sessions.create(
    {
      agentId: 'pi',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Run checks and report back' }],
    },
    'win-1',
  )
  await vi.waitFor(() => expect(prompts).toHaveLength(1))

  return {
    sessions,
    sessionId: created.id,
    target: targets.get(prompts[0]!.acpSessionId)!,
    prompts,
    steers,
    finishTurn(index = 0, stopReason: StopReason = 'end_turn') {
      prompts[index]!.done.resolve({ stopReason, tokens: null, models: [] })
    },
  }
}

describe('Follow-up note after permission approval on real SessionManager (#12188)', () => {
  it('steers the follow-up note into the running turn after answering a permission, while sessions.prompt rejects as busy', async () => {
    const h = await createHarness(true)
    const permPromise = h.target.requestPermission(
      permissionRequest('tool-1'),
      new AbortController().signal,
    )

    const before = await h.sessions.snapshot(h.sessionId)
    expect(before.session.status).toBe('awaiting_permission')
    const tool = before.entries.find((e) => e.id === 'tool-1')
    expect(tool?.kind).toBe('tool')
    const requestId = tool?.kind === 'tool' ? tool.permission?.requestId : undefined
    expect(requestId).toBeTruthy()

    await h.sessions.respond(h.sessionId, requestId!, { optionId: 'allow-once' })
    await expect(permPromise).resolves.toEqual({ optionId: 'allow-once' })

    const afterAllow = await h.sessions.snapshot(h.sessionId)
    expect(afterAllow.session.status).toBe('running')

    // Old path (`sessions.prompt`) is always rejected as busy while the turn resumes running.
    await expect(
      h.sessions.prompt(h.sessionId, [{ type: 'text', text: 'do not touch config' }]),
    ).rejects.toMatchObject({ code: 'busy' })

    // Queue + steer path delivers the note directly into the running turn.
    const queued = await h.sessions.queue(h.sessionId, [
      { type: 'text', text: 'do not touch config' },
    ])
    expect(queued.itemId).toBeTruthy()
    await h.sessions.steer(h.sessionId, queued.itemId!)

    expect(h.steers).toHaveLength(1)
    expect(h.steers[0]!.text).toBe('do not touch config')

    const afterSteer = await h.sessions.snapshot(h.sessionId)
    expect(afterSteer.session.queue).toHaveLength(0)
    expect(
      afterSteer.entries.some(
        (e) =>
          e.kind === 'user' &&
          e.steered === true &&
          e.content.some((c) => c.type === 'text' && c.text === 'do not touch config'),
      ),
    ).toBe(true)

    h.finishTurn(0)
  })

  it('keeps the follow-up note visibly queued and delivers it next when the agent cannot steer', async () => {
    const h = await createHarness(false)
    const permPromise = h.target.requestPermission(
      permissionRequest('tool-2'),
      new AbortController().signal,
    )

    const before = await h.sessions.snapshot(h.sessionId)
    const tool = before.entries.find((e) => e.id === 'tool-2')
    const requestId = tool?.kind === 'tool' ? tool.permission?.requestId : undefined
    expect(requestId).toBeTruthy()

    await h.sessions.respond(h.sessionId, requestId!, { optionId: 'allow-once' })
    await expect(permPromise).resolves.toEqual({ optionId: 'allow-once' })

    const queued = await h.sessions.queue(h.sessionId, [
      { type: 'text', text: 'also check dark mode' },
    ])
    expect(queued.itemId).toBeTruthy()

    // Steering is unsupported: steer rejects with restricted, leaving the note queued visibly.
    await expect(h.sessions.steer(h.sessionId, queued.itemId!)).rejects.toMatchObject({
      code: 'restricted',
    })

    const whileRunning = await h.sessions.snapshot(h.sessionId)
    expect(whileRunning.session.queue).toHaveLength(1)
    expect(whileRunning.session.queue[0]!.content).toEqual([
      { type: 'text', text: 'also check dark mode' },
    ])

    // When the running turn finishes, the queued note drains automatically into the next turn.
    h.finishTurn(0)
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    expect(h.prompts[1]!.text).toBe('also check dark mode')
    h.finishTurn(1)
  })
})
