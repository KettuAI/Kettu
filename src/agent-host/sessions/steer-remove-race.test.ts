import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptBlock, PromptResult, SessionTarget } from '../connection'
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

const tempDirs: string[] = []
const managers: SessionManager[] = []

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createRaceHarness(options?: { deferSteer?: boolean }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-steer-remove-race-'))
  tempDirs.push(dir)
  const repoDir = path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })

  let seq = 0
  const targets = new Map<string, SessionTarget>()
  const prompts: { acpSessionId: string; text: string; done: Deferred<PromptResult> }[] = []
  const steers: {
    acpSessionId: string
    text: string
    done?: Deferred<'injected' | 'promptRequired'>
  }[] = []
  const cancels: string[] = []
  const releasedAttachments: string[][] = []
  const bytesGates = new Map<string, Deferred<Buffer>>()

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
    steer: async (acpSessionId, blocks: readonly PromptBlock[]) => {
      if (options?.deferSteer) {
        const done = deferred<'injected' | 'promptRequired'>()
        steers.push({ acpSessionId, text: blocksText(blocks), done })
        return done.promise
      }
      steers.push({ acpSessionId, text: blocksText(blocks) })
      return 'injected' as const
    },
    cancel: async (acpSessionId) => {
      cancels.push(acpSessionId)
    },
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
    init: {
      capabilities: {
        steering: true,
        resumeSession: true,
        closeSession: true,
        prompt: { image: false, audio: false, embeddedContext: false },
      },
    },
    connection,
  }

  const attachmentRecord = (id: string) => ({
    id,
    name: `${id}.txt`,
    mimeType: 'text/plain',
    size: 12,
    type: 'text' as const,
    hash: `hash-${id}`,
    uri: null,
    sent: null,
    thumb: null,
    blob: null,
  })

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
      status: () => ({
        capabilities: {
          steering: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        signIn: 'signed-in',
      }),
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
    attachments: {
      sent: { use: () => {}, sessionsRemoved: async () => {} },
      get: (id: string) => attachmentRecord(id),
      view: (id: string) => attachmentRecord(id),
      bytes: async (record: { id: string }) => {
        const gate = bytesGates.get(record.id)
        if (gate) return gate.promise
        return Buffer.from('attached text', 'utf8')
      },
      release: async (ids: readonly string[]) => {
        releasedAttachments.push([...ids])
      },
    } as never,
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
      prompt: [{ type: 'text', text: 'Opening turn' }],
    },
    'win-1',
  )
  await vi.waitFor(() => expect(prompts).toHaveLength(1))

  return {
    sessions,
    sessionId: created.id,
    prompts,
    steers,
    cancels,
    releasedAttachments,
    pauseAttachment(id: string) {
      const gate = deferred<Buffer>()
      bytesGates.set(id, gate)
      return gate
    },
    finishOpening(stopReason: StopReason = 'end_turn') {
      prompts[0]!.done.resolve({ stopReason, tokens: null, models: [] })
    },
  }
}

describe('SessionManager queued steer vs removal commit point (#5963)', () => {
  it('aborts steering when the queued item is removed with holdForUndo while attachments are resolving', async () => {
    const h = await createRaceHarness()
    const gate = h.pauseAttachment('att-1')

    const queued = await h.sessions.queue(
      h.sessionId,
      [
        { type: 'text', text: 'withdraw me' },
        {
          type: 'ref',
          ref: {
            kind: 'attachment',
            attachment: {
              id: 'att-1',
              name: 'att-1.txt',
              mimeType: 'text/plain',
              size: 12,
              type: 'text',
              uri: null,
              sent: null,
              thumb: null,
              blob: null,
            },
          },
        },
      ],
      'win-1',
    )
    expect(queued.itemId).not.toBeNull()

    // Start Send now; preparation suspends on attachment bytes resolution.
    const sending = h.sessions.sendNow(h.sessionId, queued.itemId!)
    await Promise.resolve()

    // Remove the queued item with hold-for-undo before preparation completes.
    await h.sessions.unqueue(h.sessionId, queued.itemId!, true)
    expect((await h.sessions.snapshot(h.sessionId)).session.queue).toHaveLength(0)

    // Let attachment resolution finish: the withdrawn prompt must never reach the agent or cancel the turn.
    gate.resolve(Buffer.from('attachment payload', 'utf8'))
    await sending

    expect(h.steers).toHaveLength(0)
    expect(h.cancels).toHaveLength(0)
    expect(h.releasedAttachments).toHaveLength(0)
  })

  it('does not steer or cancel an item removed and restored while an earlier steer preparation was suspended', async () => {
    const h = await createRaceHarness()
    const gate = h.pauseAttachment('att-restore')

    const queued = await h.sessions.queue(
      h.sessionId,
      [
        { type: 'text', text: 'removed then undone' },
        {
          type: 'ref',
          ref: {
            kind: 'attachment',
            attachment: {
              id: 'att-restore',
              name: 'att-restore.txt',
              mimeType: 'text/plain',
              size: 12,
              type: 'text',
              uri: null,
              sent: null,
              thumb: null,
              blob: null,
            },
          },
        },
      ],
      'win-1',
    )

    const sending = h.sessions.sendNow(h.sessionId, queued.itemId!)
    await Promise.resolve()

    await h.sessions.unqueue(h.sessionId, queued.itemId!, true)
    const restored = await h.sessions.restoreUnqueued(h.sessionId, queued.itemId!)
    expect(restored.restored).toBe(true)

    // Resolving the stale pre-removal steer must not steer or interrupt the turn.
    gate.resolve(Buffer.from('payload', 'utf8'))
    await sending

    expect(h.steers).toHaveLength(0)
    expect(h.cancels).toHaveLength(0)
    expect((await h.sessions.snapshot(h.sessionId)).session.queue).toHaveLength(1)
  })

  it('rejects unqueue once steering has crossed the delivery commit point and deduplicates concurrent steers', async () => {
    const h = await createRaceHarness({ deferSteer: true })
    const queued = await h.sessions.queue(
      h.sessionId,
      [{ type: 'text', text: 'already committed' }],
      'win-1',
    )

    const first = h.sessions.steer(h.sessionId, queued.itemId!)
    const duplicate = h.sessions.steer(h.sessionId, queued.itemId!)
    await vi.waitFor(() => expect(h.steers).toHaveLength(1))

    // Once connection.steer is in flight, unqueue must reject rather than reporting removal success.
    await expect(h.sessions.unqueue(h.sessionId, queued.itemId!, true)).rejects.toMatchObject({
      code: 'not_found',
    })

    h.steers[0]!.done!.resolve('injected')
    await Promise.all([first, duplicate])

    expect(h.steers).toHaveLength(1)
    expect((await h.sessions.snapshot(h.sessionId)).session.queue).toHaveLength(0)
  })
})
