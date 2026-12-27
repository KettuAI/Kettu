import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type {
  AgentConnection,
  PromptBlock,
  PromptOptions,
  PromptResult,
  SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'
import { settled } from '../threads/model'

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

async function createHarness(quickReplySupported: boolean) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-quick-reply-'))
  tempDirs.push(dir)
  const repoDir = path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })

  let seq = 0
  let steerSeq = 0
  const targets = new Map<string, SessionTarget>()
  const prompts: { acpSessionId: string; text: string; done: Deferred<PromptResult> }[] = []
  const steers: {
    acpSessionId: string
    text: string
    options?: PromptOptions
    ref: string | null
    read: Deferred<boolean> | null
  }[] = []
  const promoted: { acpSessionId: string; ref: string }[] = []
  let promoteResult: { interrupted: boolean; ref?: string } = {
    interrupted: true,
    ref: 'promoted-ref-1',
  }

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
    steer: async (
      acpSessionId: string,
      blocks: readonly PromptBlock[],
      options?: PromptOptions,
    ) => {
      let ref: string | null = null
      let read: Deferred<boolean> | null = null
      if (options?.quickReply && quickReplySupported) {
        ref = `qr-ref-${++steerSeq}`
        read = deferred<boolean>()
        options.onQuickReplySent?.(ref)
        options.read?.(read.promise)
      }
      steers.push({ acpSessionId, text: blocksText(blocks), options, ref, read })
      return 'injected' as const
    },
    promoteSteer: async (acpSessionId: string, ref: string) => {
      promoted.push({ acpSessionId, ref })
      return promoteResult
    },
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
    init: {
      capabilities: {
        steering: true,
        quickReply: quickReplySupported,
        resumeSession: true,
        closeSession: true,
      },
    },
    connection,
  }

  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: (id: AgentId) => id === 'claude-code',
      name: () => 'Claude Code',
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({
        capabilities: { steering: true, quickReply: quickReplySupported },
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
      agentId: 'claude-code',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Run build' }],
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
    promoted,
    setPromoteResult(next: { interrupted: boolean; ref?: string }) {
      promoteResult = next
    },
    finishTurn(index = 0, stopReason: StopReason = 'end_turn') {
      prompts[index]!.done.resolve({ stopReason, tokens: null, models: [] })
    },
  }
}

describe('Quick-reply steering and Interrupt now on SessionManager (#13004)', () => {
  it('marks steered user entry pending, keeps arrived quick reply, and clears pending flags once read', async () => {
    const h = await createHarness(true)
    const queued = await h.sessions.queue(h.sessionId, [{ type: 'text', text: 'Also check tests' }])
    await h.sessions.steer(h.sessionId, queued.itemId!, { quickReply: true })

    expect(h.steers).toHaveLength(1)
    expect(h.steers[0]!.options?.quickReply).toBe(true)

    const afterSteer = await h.sessions.snapshot(h.sessionId)
    const steered = afterSteer.entries.find((e) => e.kind === 'user' && e.steered)
    expect(steered).toMatchObject({
      kind: 'user',
      steered: true,
      agentRef: 'qr-ref-1',
      quickReply: { pendingRead: true, pendingReply: true },
    })

    // Simulate system/quick_reply patch arriving from the mapper.
    h.target.apply({
      patches: [
        {
          op: 'entry.update',
          id: steered!.id,
          changes: {
            quickReply: { pendingRead: true, text: 'Sure — will check tests next.' },
          },
        },
      ],
      effects: [],
    })

    // Main turn starts reading the steered message -> pendingRead clears, text stays.
    h.steers[0]!.read!.resolve(true)
    await vi.waitFor(async () => {
      const snap = await h.sessions.snapshot(h.sessionId)
      const entry = snap.entries.find((e) => e.id === steered!.id)
      expect(entry).toMatchObject({
        quickReply: { text: 'Sure — will check tests next.' },
      })
      if (entry?.kind === 'user') {
        expect(entry.quickReply?.pendingRead).toBeUndefined()
        expect(entry.quickReply?.pendingReply).toBeUndefined()
      }
    })

    h.finishTurn(0)
  })

  it('escalates an unread quick-reply steer via interruptSteer and updates agentRef', async () => {
    const h = await createHarness(true)
    const queued = await h.sessions.queue(h.sessionId, [
      { type: 'text', text: 'Stop and fix lint' },
    ])
    await h.sessions.steer(h.sessionId, queued.itemId!, { quickReply: true })

    const before = await h.sessions.snapshot(h.sessionId)
    const steered = before.entries.find((e) => e.kind === 'user' && e.steered)!

    const res = await h.sessions.interruptSteer(h.sessionId, steered.id)
    expect(res).toEqual({ interrupted: true })
    expect(h.promoted).toEqual([{ acpSessionId: h.prompts[0]!.acpSessionId, ref: 'qr-ref-1' }])

    const after = await h.sessions.snapshot(h.sessionId)
    const updated = after.entries.find((e) => e.id === steered.id)
    expect(updated).toMatchObject({
      kind: 'user',
      agentRef: 'promoted-ref-1',
      quickReply: null,
    })

    h.finishTurn(0)
  })

  it('omits quickReply state when the session falls back to an ordinary steer', async () => {
    const h = await createHarness(false)
    const queued = await h.sessions.queue(h.sessionId, [{ type: 'text', text: 'Check lint' }])
    await h.sessions.steer(h.sessionId, queued.itemId!, { quickReply: true })

    const snap = await h.sessions.snapshot(h.sessionId)
    const steered = snap.entries.find((e) => e.kind === 'user' && e.steered)
    expect(steered?.kind).toBe('user')
    if (steered?.kind === 'user') {
      expect(steered.quickReply).toBeUndefined()
      expect(steered.agentRef).toBeUndefined()
    }

    h.finishTurn(0)
  })

  it('settles pending quickReply flags when persisting/reloading a thread entry', () => {
    const withText = settled({
      kind: 'user',
      id: 'e:1',
      content: [{ type: 'text', text: 'hi' }],
      steered: true,
      quickReply: { text: 'On it.', pendingRead: true },
    })
    expect(withText).toMatchObject({ quickReply: { text: 'On it.' } })

    const withoutText = settled({
      kind: 'user',
      id: 'e:2',
      content: [{ type: 'text', text: 'hi' }],
      steered: true,
      quickReply: { pendingRead: true, pendingReply: true },
    })
    expect(withoutText).toMatchObject({ quickReply: null })
  })
})
