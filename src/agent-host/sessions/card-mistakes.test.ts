import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InstalledCard } from '@shared/market-cards'
import type { ReplyCardMode } from '@shared/reply-cards'
import type { StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptBlock, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { titleWithoutAhead, withoutAhead } from '../session-updates'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import { CardMistakes } from './card-mistakes'
import type { SessionEvents } from './deps'
import type { Live } from './live'

let dir = ''
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-card-mistakes-'))
})

afterEach(async () => {
  const created = managers.splice(0)
  for (const manager of created) manager.shutdown()
  await Promise.all(created.map((manager) => manager.flush()))
  await rm(dir, { recursive: true, force: true })
})

const textOf = (blocks: readonly PromptBlock[]) =>
  blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')

async function setup(mode: ReplyCardMode = 'auto', cards: readonly InstalledCard[] = []) {
  const targets = new Map<string, SessionTarget>()
  const prompts: { text: string; end: (reason?: StopReason) => void }[] = []
  let rejectNextPrompt = false
  const connection = {
    ownInstructions: true,
    register: (id: string, target: SessionTarget) => void targets.set(id, target),
    unregister: (id: string) => void targets.delete(id),
    newSession: async () => ({ sessionId: 'acp-1', config: [] }),
    resumeSession: async () => ({ config: [] }),
    prompt: (_id: string, blocks: readonly PromptBlock[]) => {
      if (rejectNextPrompt) {
        rejectNextPrompt = false
        return Promise.reject(new Error('dispatch failed'))
      }
      return new Promise((resolve) => {
        const end = (stopReason: StopReason = 'end_turn') => resolve({ stopReason })
        prompts.push({ text: textOf(blocks), end })
      })
    },
    steer: async () => 'injected',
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
  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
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
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    replyCards: () => ({ mode, cards }),
    settings: () =>
      ({
        startModes: {},
        startedSessions: { working: null, reports: null, unarchived: null },
      }) as never,
  })
  managers.push(sessions)
  await sessions.load()
  const created = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
  const id = created.id
  let replyCount = 0
  const reply = (markdown: string) => {
    targets.get('acp-1')!.apply({
      patches: [
        {
          op: 'entry.add',
          entry: {
            kind: 'agent',
            id: `a:${++replyCount}`,
            markdown,
            attachments: [],
            streaming: false,
          },
        },
      ],
      effects: [],
    })
  }
  const send = async (message: string) => {
    const before = prompts.length
    await sessions.prompt(id, [{ type: 'text', text: message }])
    await vi.waitFor(() => expect(prompts).toHaveLength(before + 1))
    return prompts.at(-1)!.text
  }
  const end = async () => {
    prompts.at(-1)!.end()
    await vi.waitFor(async () => expect((await sessions.open(id)).session.status).toBe('ready'))
  }
  const failNext = () => {
    rejectNextPrompt = true
  }
  return { sessions, id, reply, send, end, failNext }
}

describe('card mistakes wire feedback (#11955)', () => {
  it('tells the agent once on the next message and hides the note from the user thread', async () => {
    const h = await setup('auto')
    expect(await h.send('Show latencies')).toBe('Show latencies')
    h.reply('Here:\n\n```ui chart\n| Page | Note |\n|---|---|\n| Search | fast |\n```')
    await h.end()

    // Slash commands are untouched; the note waits for the next normal message.
    expect(await h.send('/status')).toBe('/status')
    await h.end()

    const sent = await h.send('What about checkout?')
    expect(sent).toContain('<kettu-reply-cards>')
    expect(sent).toContain('`ui chart` had no numeric values after the first column')
    expect(withoutAhead(sent)).toBe('What about checkout?')
    expect(titleWithoutAhead(sent)).toBe('What about checkout?')

    // User entry in thread stays clean.
    const users = (await h.sessions.open(h.id)).entries.filter((e) => e.kind === 'user')
    expect(users.at(-1)).toMatchObject({
      content: [{ type: 'text', text: 'What about checkout?' }],
    })

    h.reply('Plain follow-up reply without mistakes.')
    await h.end()

    // Never repeated on subsequent messages.
    expect(await h.send('Thanks')).toBe('Thanks')
  })

  it('stays silent when reply cards are off or when the card is valid', async () => {
    const off = await setup('off')
    await off.send('Show data')
    off.reply('```ui kanban\n| A | B |\n|---|---|\n| 1 | 2 |\n```')
    await off.end()
    expect(await off.send('Next')).toBe('Next')

    const valid = await setup('auto')
    await valid.send('Show data')
    valid.reply('```ui chart\n| Page | Latency |\n|---|---|\n| Search | 180 ms |\n```')
    await valid.end()
    expect(await valid.send('Next')).toBe('Next')
  })

  it('keeps the mistake note pending when prompt dispatch fails so the next retry still carries it', async () => {
    const h = await setup('auto')
    await h.send('First')
    h.reply('```ui chart\n| Page | Note |\n|---|---|\n| Search | fast |\n```')
    await h.end()

    h.failNext()
    await h.sessions.prompt(h.id, [{ type: 'text', text: 'Retry me' }])
    await vi.waitFor(async () => expect((await h.sessions.open(h.id)).session.status).toBe('ready'))

    const retried = await h.send('Retry me again')
    expect(retried).toContain('<kettu-reply-cards>')
    expect(retried).toContain('`ui chart` had no numeric values after the first column')
  })

  it('suppresses duplicate notes while in flight and acknowledges only the captured entries', () => {
    const tracker = new CardMistakes({
      replyCards: () => ({ mode: 'auto', cards: [] }),
    })
    const live = {
      id: 's1',
      record: { origin: 'user' },
      thread: {
        order: ['u1', 'a1'],
        byId: {
          u1: { kind: 'user', id: 'u1', content: [{ type: 'text', text: 'Hi' }], at: 1 },
          a1: {
            kind: 'agent',
            id: 'a1',
            markdown: '```ui chart\n| Page | Note |\n|---|---|\n| Search | fast |\n```',
            attachments: [],
            streaming: false,
          },
        },
      },
    } as unknown as Live

    const first = tracker.with(live, [{ type: 'text', text: 'One' }])
    const concurrentSteer = tracker.with(live, [{ type: 'text', text: 'Two' }])
    expect(textOf(first.wire)).toContain('<kettu-reply-cards>')
    expect(textOf(concurrentSteer.wire)).toBe('Two')

    // Append a later malformed reply before acknowledging the first delivery: acknowledging `first`
    // must settle only `a1`, leaving `a2` pending for the next delivery.
    live.thread.order.push('a2')
    live.thread.byId.a2 = {
      kind: 'agent',
      id: 'a2',
      markdown: '```ui kanban\n| A | B |\n|---|---|\n| 1 | 2 |\n```',
      attachments: [],
      streaming: false,
    }
    first.acknowledge()

    const third = tracker.with(live, [{ type: 'text', text: 'Three' }])
    expect(textOf(third.wire)).not.toContain('`ui chart`')
    expect(textOf(third.wire)).toContain('`ui kanban`')
    third.acknowledge()

    const fourth = tracker.with(live, [{ type: 'text', text: 'Four' }])
    expect(textOf(fourth.wire)).toBe('Four')
  })

  it('treats leading Unix file paths and non-leading / blocks as normal user boundaries rather than slash commands', () => {
    const tracker = new CardMistakes({
      replyCards: () => ({ mode: 'auto', cards: [] }),
    })
    const live = {
      id: 's-paths',
      record: { origin: 'user' },
      thread: {
        order: ['u0', 'a0', 'u_path', 'a1'],
        byId: {
          u0: { kind: 'user', id: 'u0', content: [{ type: 'text', text: 'Start' }], at: 1 },
          a0: {
            kind: 'agent',
            id: 'a0',
            markdown: '```ui chart\n| Page | Note |\n|---|---|\n| Search | fast |\n```',
            attachments: [],
            streaming: false,
          },
          u_path: {
            kind: 'user',
            id: 'u_path',
            content: [{ type: 'text', text: '/src/app.ts throws on startup' }],
            at: 2,
          },
          a1: {
            kind: 'agent',
            id: 'a1',
            markdown: 'Fixed startup handler.',
            attachments: [],
            streaming: false,
          },
        },
      },
    } as unknown as Live

    // `u_path` is a normal message starting with a file path, so scanning from `a1` stops at `u_path`
    // and never leaks `a0` across turn boundaries.
    expect(
      textOf(tracker.with(live, [{ type: 'text', text: '/src/main.ts next' }], false).wire),
    ).toBe('/src/main.ts next')

    // Non-leading text part starting with `/status` is also a normal message boundary.
    const multiPartLive = {
      id: 's-multipart',
      record: { origin: 'user' },
      thread: {
        order: ['a_bad', 'u_multi', 'a_clean'],
        byId: {
          a_bad: {
            kind: 'agent',
            id: 'a_bad',
            markdown: '```ui kanban\n| A | B |\n|---|---|\n| 1 | 2 |\n```',
            attachments: [],
            streaming: false,
          },
          u_multi: {
            kind: 'user',
            id: 'u_multi',
            content: [
              { type: 'text', text: 'Check output:' },
              { type: 'text', text: '/status ok' },
            ],
            at: 2,
          },
          a_clean: {
            kind: 'agent',
            id: 'a_clean',
            markdown: 'Checked.',
            attachments: [],
            streaming: false,
          },
        },
      },
    } as unknown as Live
    expect(textOf(tracker.with(multiPartLive, [{ type: 'text', text: 'Continue' }]).wire)).toBe(
      'Continue',
    )
  })

  it('never resurrects older mistakes across settled replies, empty turns, or off -> auto toggles', () => {
    let mode: ReplyCardMode = 'off'
    const tracker = new CardMistakes({
      replyCards: () => ({ mode, cards: [] }),
    })
    const live = {
      id: 's2',
      record: { origin: 'user' },
      thread: {
        order: ['u0', 'a0'],
        byId: {
          u0: { kind: 'user', id: 'u0', content: [{ type: 'text', text: 'Old' }], at: 1 },
          a0: {
            kind: 'agent',
            id: 'a0',
            markdown: '```ui chart\n| Page | Note |\n|---|---|\n| Search | fast |\n```',
            attachments: [],
            streaming: false,
          },
        },
      },
    } as unknown as Live

    // Turn sent while replyCards is off settles `a0` as historical.
    expect(textOf(tracker.with(live, [{ type: 'text', text: 'While off' }]).wire)).toBe('While off')

    // User switches replyCards to auto and runs an empty/cancelled turn (`u1` without a new reply).
    mode = 'auto'
    live.thread.order.push('u1')
    live.thread.byId.u1 = {
      kind: 'user',
      id: 'u1',
      content: [{ type: 'text', text: 'Cancelled turn' }],
      at: 2,
    }
    expect(textOf(tracker.with(live, [{ type: 'text', text: 'After cancel' }]).wire)).toBe(
      'After cancel',
    )

    // Even if an unacknowledged historical bad card existed before a later clean reply `a2`, once
    // `a2` is checked and settled, a subsequent empty turn `u3` stops at `a2` and never reaches `a_old`.
    live.thread.order.unshift('a_old')
    live.thread.byId.a_old = {
      kind: 'agent',
      id: 'a_old',
      markdown: '```ui kanban\n| A | B |\n|---|---|\n| 1 | 2 |\n```',
      attachments: [],
      streaming: false,
    }
    live.thread.order.push('a2')
    live.thread.byId.a2 = {
      kind: 'agent',
      id: 'a2',
      markdown: 'All good.',
      attachments: [],
      streaming: false,
    }
    expect(textOf(tracker.with(live, [{ type: 'text', text: 'Settle clean' }]).wire)).toBe(
      'Settle clean',
    )
    live.thread.order.push('u3')
    live.thread.byId.u3 = {
      kind: 'user',
      id: 'u3',
      content: [{ type: 'text', text: 'Tool-only turn' }],
      at: 3,
    }
    expect(textOf(tracker.with(live, [{ type: 'text', text: 'Next' }]).wire)).toBe('Next')
  })

  it('waits until reply-card stores are ready and defers settling trailing clean entries in a malformed reply until acknowledged', () => {
    let ready = false
    const installedCard: InstalledCard = {
      ref: 'acme/kanban',
      author: 'acme',
      id: 'kanban',
      name: 'Kanban',
      description: 'Board',
      version: '1.0.0',
      use: 'shows tasks',
      columns: ['Task', 'Lane'],
      sample: '```ui acme/kanban\n| Task | Lane |\n|---|---|\n| Ship | Done |\n```',
      source: { kind: 'local' },
      enabled: true,
      installedAt: 1,
    }
    const tracker = new CardMistakes({
      replyCards: () => ({ mode: 'auto', cards: ready ? [installedCard] : [], ready }),
    })
    const live = {
      id: 's3',
      record: { origin: 'user' },
      thread: {
        order: ['u1', 'a1', 'a2'],
        byId: {
          u1: { kind: 'user', id: 'u1', content: [{ type: 'text', text: 'Go' }], at: 1 },
          a1: {
            kind: 'agent',
            id: 'a1',
            markdown:
              '```ui acme/kanban\n| Task | Lane |\n|---|---|\n| Ship | Done |\n```\n\n```ui chart\n| Page | Note |\n|---|---|\n| Home | fast |\n```',
            attachments: [],
            streaming: false,
          },
          a2: {
            kind: 'agent',
            id: 'a2',
            markdown: 'Clean follow-up paragraph in the same reply segment.',
            attachments: [],
            streaming: false,
          },
        },
      },
    } as unknown as Live

    // While `ready === false`, nothing is falsely reported and neither `a1` nor `a2` is marked done.
    const beforeReady = tracker.with(live, [{ type: 'text', text: 'Early' }])
    expect(textOf(beforeReady.wire)).toBe('Early')
    beforeReady.acknowledge()

    // Once stores finish loading, `acme/kanban` is recognized as valid while `ui chart` is flagged.
    // Simulate a failed delivery (`firstAttempt.rollback()`): trailing clean `a2` is released from
    // `inFlight` without being marked done, so the retry still scans back to `a1`.
    ready = true
    const firstAttempt = tracker.with(live, [{ type: 'text', text: 'Attempt 1' }])
    expect(textOf(firstAttempt.wire)).not.toContain('acme/kanban')
    expect(textOf(firstAttempt.wire)).toContain('`ui chart`')
    firstAttempt.rollback()

    const retryAttempt = tracker.with(live, [{ type: 'text', text: 'Attempt 2' }])
    expect(textOf(retryAttempt.wire)).toContain('`ui chart`')
    retryAttempt.acknowledge()

    const afterAck = tracker.with(live, [{ type: 'text', text: 'After ack' }])
    expect(textOf(afterAck.wire)).toBe('After ack')
  })
})
