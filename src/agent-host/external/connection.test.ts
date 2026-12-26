// What the conversation with an external account puts into the thread, against a service played here.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  EXTERNAL_ABILITIES,
  type ExternalProvider,
  type ExternalState,
} from '@shared/external-bots'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import type { ConnectionHooks, PermissionRequest, SessionTarget } from '../connection'
import { newTurnScope, type MapperEffect } from '../session-updates'
import { ExternalChats } from './chats'
import { ExternalConnection, type ExternalConnectionOptions, type HeardSince } from './connection'
import {
  ExternalError,
  type ExternalAsk,
  type ExternalClient,
  type ExternalMessage,
  type ExternalRead,
  type ExternalSend,
} from './types'

const SESSION = 'agent-session'
const KETTU = 'kettu-session'

let root: string
const open: ExternalConnection[] = []

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kettu-external-'))
})

afterEach(async () => {
  for (const connection of open.splice(0)) connection.close()
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
})

/** The service: its conversation, and what `send` does. */
class Service {
  provider: ExternalProvider = 'muse'
  messages: ExternalMessage[] = []
  asks: ExternalAsk[] = []
  working: boolean | null = false
  sent: { conversation: string | null; message: ExternalSend }[] = []
  answered: string[] = []
  accountId = 'acc'
  down = false
  sendReturnsId = false
  onRead?: () => Promise<void> | void
  onFile?: (source: string) => Promise<Buffer>
  onSend: (text: string) => { messageId?: string | null; ref?: string | null } | void = (text) => {
    const id = this.user(text)
    this.agent(`Answer to ${text}`)
    if (this.sendReturnsId) return { messageId: id, ref: `ref-${id}` }
  }
  private n = 0

  user(text: string, more: Partial<ExternalMessage & { kind: 'user' }> = {}): string {
    const id = `m${++this.n}`
    this.messages.push({ kind: 'user', id, at: null, text, files: [], ref: null, ...more })
    return id
  }

  agent(text: string, more: Partial<ExternalMessage & { kind: 'agent' }> = {}): string {
    const id = `m${++this.n}`
    const rest = { files: [], streaming: false, proactive: false }
    this.messages.push({ kind: 'agent', id, at: null, text, ...rest, ...more })
    return id
  }

  client(): ExternalClient {
    const reach = (): void => {
      if (this.down) throw new ExternalError('unreachable', 'Down')
    }
    return {
      provider: this.provider,
      abilities: EXTERNAL_ABILITIES[this.provider],
      turnPollMs: 2,
      idlePollMs: 100_000,
      account: async () => (reach(), { id: this.accountId, name: null, email: null }),
      conversations: async () => [],
      read: async (): Promise<ExternalRead> => {
        reach()
        if (this.onRead) await this.onRead()
        reach()
        return { messages: [...this.messages], working: this.working, asks: [...this.asks] }
      },
      send: async (conversation, message) => {
        reach()
        this.sent.push({ conversation, message })
        const sent = this.onSend(message.text)
        return {
          conversation: conversation ?? 'made',
          messageId: sent?.messageId ?? null,
          ref: sent?.ref ?? null,
        }
      },
      ...(this.onFile ? { file: (source: string) => this.onFile!(source) } : {}),
      answer: async (_conversation, askId, optionId) => {
        this.answered.push(`${askId}:${optionId}`)
        this.asks = this.asks.filter((one) => one.id !== askId)
      },
      close: () => {},
    }
  }
}

const hooks: ConnectionHooks = {
  traffic: () => {},
  account: () => {},
  authState: () => {},
  ignored: () => {},
  log: () => {},
}

function newThread(): ThreadState {
  const session = { status: 'idle', queue: [] } as unknown as ThreadState['session']
  return threadFromSnapshot({ session, entries: [], seq: 0 })
}

/** One start of Kettu: what is on disk carries over to the next, and so does `thread`. */
async function start(
  service: Service,
  thread = newThread(),
  options: Partial<ExternalConnectionOptions> & { awaitFirstRead?: boolean } = {},
) {
  const { awaitFirstRead = true, ...connOptions } = options
  const seen = {
    thread,
    effects: [] as MapperEffect[],
    batches: [] as { patches: readonly unknown[] }[],
    requests: [] as PermissionRequest[],
    states: [] as ExternalState[],
    heard: [] as HeardSince[],
    started: [] as string[],
    answer: 'allow_once',
  }
  const target: SessionTarget = {
    context: () => ({
      thread: seen.thread,
      replaying: false,
      cancelling: false,
      scope: newTurnScope(),
      now: Date.now(),
      nextId: () => 'e:1',
      sessionIdFor: (id) => (id === SESSION ? KETTU : null),
    }),
    apply: (out) => {
      seen.batches.push({ patches: out.patches })
      seen.thread = applyPatches(seen.thread, out.patches)
      seen.effects.push(...out.effects)
    },
    requestPermission: async (request) => {
      seen.requests.push(request)
      return { optionId: seen.answer }
    },
    send: () => {},
    startMode: () => null,
  }
  const chats = new ExternalChats(
    path.join(root, 'chats.json'),
    connOptions.now ?? Date.now,
    () => {},
  )
  await chats.load()
  const connection = new ExternalConnection({
    client: service.client(),
    chats,
    hooks,
    conversationOf: () => 'main',
    started: (_session, conversation) => seen.started.push(conversation),
    wake: () => {},
    state: (state) => seen.states.push(state),
    receives: () => true,
    heard: (_session, since) => seen.heard.push(since),
    accountId: 'acc',
    speed: 1000,
    ...connOptions,
  })
  open.push(connection)
  await connection.initialize()
  connection.register(SESSION, target)
  const settle = async (): Promise<void> => {
    connection.refresh(SESSION)
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  /** What the session does before the agent gets a message: the thread has the user's entry. */
  const say = (text: string) => {
    const id = `u:${text}`
    const entry: ThreadEntry = { kind: 'user', id, content: [{ type: 'text', text }], at: 1 }
    seen.thread = applyPatches(seen.thread, [{ op: 'entry.add', entry }])
    return connection.prompt(SESSION, [{ type: 'text', text }])
  }
  const lines = (): string[] =>
    threadEntries(seen.thread).map((entry) => {
      if (entry.kind === 'user') {
        const words = entry.content.map((one) => (one.type === 'text' ? one.text : one.type))
        return `${entry.external ? 'app' : 'user'}: ${words.join()}`
      }
      if (entry.kind === 'agent') return `${entry.proactive ? 'own' : 'agent'}: ${entry.markdown}`
      return entry.kind === 'notice' ? `notice: ${entry.title}` : entry.kind
    })
  if (awaitFirstRead) await settle()
  return { seen, connection, chats, settle, say, lines }
}

const ask = (id: string, kinds: ExternalAsk['options'][number]['kind'][]): ExternalAsk => ({
  id,
  title: 'Pay',
  detail: '',
  options: kinds.map((kind) => ({ id: kind, name: null, kind })),
})

describe('ExternalConnection', () => {
  it('sends the words alone, and shows neither them nor the answer twice', async () => {
    const service = new Service()
    const { say, lines, settle } = await start(service)
    await expect(say('Hello')).resolves.toMatchObject({ stopReason: 'end_turn' })
    await settle()
    expect(service.sent).toEqual([{ conversation: 'main', message: { text: 'Hello', images: [] } }])
    expect(lines()).toEqual(['user: Hello', 'agent: Answer to Hello'])
  })

  it('refuses what is neither words nor an image', async () => {
    const service = new Service()
    const { connection } = await start(service)
    const link = { type: 'resource_link', uri: 'file:///etc/passwd', name: 'passwd' }
    await expect(connection.prompt(SESSION, [link as never])).rejects.toThrow(
      'Only text and images',
    )
    expect(service.sent).toEqual([])
  })

  it('tells what was written in the app and what the assistant sent on its own', async () => {
    const service = new Service()
    const { say, lines, settle, seen } = await start(service)
    await say('Hello')
    service.user('From my phone')
    service.agent('Got it')
    await settle()
    service.agent('Your parcel is here', { proactive: true })
    await settle()
    expect(lines().slice(2)).toEqual([
      'app: From my phone',
      'agent: Got it',
      'own: Your parcel is here',
    ])
    expect(seen.effects.filter((one) => one.kind === 'agentTurn')).toHaveLength(2)
  })

  it('goes on after a restart without showing or sending anything again', async () => {
    const service = new Service()
    const before = await start(service)
    await before.say('Hello')
    await before.chats.flush()
    before.connection.close()
    service.agent('Meanwhile', { proactive: true })
    const after = await start(service, before.seen.thread)
    expect(after.lines()).toEqual(['user: Hello', 'agent: Answer to Hello', 'own: Meanwhile'])
    expect(service.sent).toHaveLength(1)
  })

  it('puts back what a crash kept out of the thread', async () => {
    const service = new Service()
    const before = await start(service)
    await before.say('Hello')
    await before.chats.flush()
    before.connection.close()
    const thread = applyPatches(newThread(), [
      { op: 'entry.add', entry: threadEntries(before.seen.thread)[0]! },
    ])
    const after = await start(service, thread)
    expect(after.lines()).toEqual(['user: Hello', 'agent: Answer to Hello'])
  })

  it('never sends again what may have arrived', async () => {
    const service = new Service()
    const { say, lines } = await start(service)
    service.onSend = (text) => {
      service.user(text)
      service.agent('It did')
      throw new ExternalError('unknown_outcome', 'The line broke')
    }
    await expect(say('Hello')).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(service.sent).toHaveLength(1)
    expect(lines()).toEqual(['user: Hello', 'agent: It did'])
  })

  it('stays with the account it was connected to', async () => {
    const service = new Service()
    service.accountId = 'someone-else'
    service.agent('Private words')
    const { say, lines, seen } = await start(service)
    await expect(say('Hello')).rejects.toThrow('Another account')
    expect(service.sent).toEqual([])
    expect(lines()).toEqual(['user: Hello'])
    expect(seen.states).toContain('signed_out')
  })

  it('says that the service is away, and that it is back', async () => {
    const service = new Service()
    service.down = true
    const { connection, seen, settle } = await start(service)
    expect(seen.states.at(-1)).toBe('unreachable')
    service.down = false
    connection.retry()
    await settle()
    expect(seen.states.at(-1)).toBe('ready')
  })

  it('gives the answer of the user on, and only for once where a job asks', async () => {
    const service = new Service()
    service.onSend = (text) => {
      service.user(text)
      service.working = true
      service.asks = [ask('ask-1', ['allow_once', 'allow_always', 'reject_once'])]
    }
    const { say, seen } = await start(service, newThread(), { onceOnly: () => true })
    const turn = say('Book it')
    await expect.poll(() => service.answered).toEqual(['ask-1:allow_once'])
    service.agent('Booked')
    service.working = false
    await turn
    const kinds = seen.requests.map((one) => one.options.map((option) => option.kind))
    expect(kinds).toEqual([['allow_once', 'reject_once']])
  })

  it('says where to go for what cannot be answered here', async () => {
    const service = new Service()
    const { settle, seen, lines } = await start(service)
    service.asks = [ask('ask-1', [])]
    await settle()
    await settle()
    expect(lines()).toEqual(['notice: Pay'])
    expect(seen.requests).toEqual([])
  })

  it('does not take a word in between for the answer that a restart cut off', async () => {
    const service = new Service()
    service.onSend = (text) => {
      service.user(text)
      service.working = true
    }
    const before = await start(service)
    void before.say('Book it').catch(() => {})
    await expect.poll(() => service.sent.length).toBe(1)
    await before.settle()
    await before.chats.flush()
    before.connection.close()

    service.agent('Still at it', { proactive: true })
    const after = await start(service, before.seen.thread)
    expect(after.seen.heard.every((one) => one.working)).toBe(true)
    expect(after.seen.effects).toEqual([])

    service.agent('Booked')
    service.working = false
    await after.settle()
    expect(after.seen.heard.at(-1)).toMatchObject({ words: ['Booked'], working: false })
    expect(after.seen.effects.map((one) => one.kind)).toEqual(['agentTurn', 'agentTurn'])
    expect(after.lines()).toEqual(['user: Book it', 'own: Still at it', 'agent: Booked'])
  })

  it('does not treat a longer user message with the same prefix as a pending echo', async () => {
    let clock = 1_700_000_000_000
    const service = new Service()
    service.onSend = () => {
      // Simulate the service not returning the echo yet when another message arrives in the app.
      service.working = true
    }
    const { say, settle, lines } = await start(service, newThread(), { now: () => clock })
    const turn = say('yes')
    await expect.poll(() => service.sent.length).toBe(1)

    service.user('yes, and also check tests')
    await settle()
    expect(lines()).toEqual(['user: yes', 'app: yes, and also check tests'])

    service.user('yes')
    service.agent('Done')
    service.working = false
    clock += 100
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(lines()).toEqual(['user: yes', 'app: yes, and also check tests', 'agent: Done'])
  })

  it('ignores expired pending echo entries when recognizing user messages', async () => {
    let clock = 1_700_000_000_000
    const service = new Service()
    service.onSend = () => {
      service.working = true
    }
    const before = await start(service, newThread(), { now: () => clock })
    void before.say('yes').catch(() => {})
    await expect.poll(() => service.sent.length).toBe(1)
    await before.chats.flush()
    before.connection.close()

    // Advance more than 24 hours so the saved pending echo is stale.
    clock += 25 * 60 * 60 * 1000
    service.working = false
    service.user('yes')
    const after = await start(service, before.seen.thread, { now: () => clock })
    expect(after.lines()).toEqual(['user: yes', 'app: yes'])
  })

  it.each(['cue', 'dots', 'muse'] as const)(
    'places initial history ahead of a message sent before the first read finishes (%s)',
    async (provider) => {
      const service = new Service()
      service.provider = provider
      service.sendReturnsId = provider === 'dots'
      service.user('Old question')
      service.agent('Old answer')

      let releaseRead!: () => void
      const firstReadPaused = new Promise<void>((resolve) => {
        releaseRead = resolve
      })
      let reads = 0
      let readStarted!: () => void
      const firstReadStarted = new Promise<void>((resolve) => {
        readStarted = resolve
      })
      service.onRead = async () => {
        if (++reads === 1) {
          readStarted()
          await firstReadPaused
        }
      }

      const { say, lines } = await start(service, newThread(), { awaitFirstRead: false })
      await firstReadStarted

      const turn = say('New question')
      expect(lines()).toEqual(['user: New question'])

      releaseRead()
      await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
      expect(lines()).toEqual([
        'app: Old question',
        'agent: Old answer',
        'user: New question',
        'agent: Answer to New question',
      ])
    },
  )

  it('keeps an empty initial history cleanly ordered without truncating the sent message', async () => {
    const service = new Service()
    let releaseRead!: () => void
    const firstReadPaused = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    let reads = 0
    service.onRead = async () => {
      if (++reads === 1) await firstReadPaused
    }

    const { say, lines, seen } = await start(service, newThread(), { awaitFirstRead: false })
    const turn = say('First ever')
    releaseRead()
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(lines()).toEqual(['user: First ever', 'agent: Answer to First ever'])
    const hadTruncate = seen.batches.some((batch) =>
      batch.patches.some((patch) => (patch as { op?: string }).op === 'thread.truncate'),
    )
    expect(hadTruncate).toBe(false)
  })

  it('places a long initial history ahead of a message sent while first read runs', async () => {
    const service = new Service()
    for (let i = 1; i <= 100; i++) {
      service.user(`Old U${i}`)
      service.agent(`Old A${i}`)
    }
    let releaseRead!: () => void
    const firstReadPaused = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    let reads = 0
    service.onRead = async () => {
      if (++reads === 1) await firstReadPaused
    }

    const { say, lines } = await start(service, newThread(), { awaitFirstRead: false })
    const turn = say('Latest')
    releaseRead()
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
    const all = lines()
    expect(all).toHaveLength(202)
    expect(all[0]).toBe('app: Old U1')
    expect(all[199]).toBe('agent: Old A100')
    expect(all[200]).toBe('user: Latest')
    expect(all[201]).toBe('agent: Answer to Latest')
  })

  it.each([
    { provider: 'muse' as const, sendReturnsId: false },
    { provider: 'dots' as const, sendReturnsId: true },
  ])(
    'places older history before and replies after a message without duplicating when initial read fails then recovers (%s)',
    async ({ provider, sendReturnsId }) => {
      const service = new Service()
      service.provider = provider
      service.sendReturnsId = sendReturnsId
      service.user('Earlier')
      service.agent('Earlier reply')

      let failReads = true
      service.onRead = () => {
        if (failReads) throw new ExternalError('unreachable', 'History temporarily down')
      }
      service.onSend = (text) => {
        // Initial history reads failed before send; history starts working once follow() polls.
        failReads = false
        const id = service.user(text)
        service.agent(`Reply to ${text}`)
        if (sendReturnsId) return { messageId: id, ref: `ref-${id}` }
      }

      const { say, lines } = await start(service, newThread(), { awaitFirstRead: false })
      // Let register()'s initial read fail.
      await new Promise((resolve) => setTimeout(resolve, 15))
      expect(lines()).toEqual([])

      await expect(say('Sent during outage')).resolves.toMatchObject({ stopReason: 'end_turn' })
      expect(lines()).toEqual([
        'app: Earlier',
        'agent: Earlier reply',
        'user: Sent during outage',
        'agent: Reply to Sent during outage',
      ])
    },
  )

  it('cancels promptly when stopped during a slow first read and keeps two messages below history', async () => {
    const service = new Service()
    service.user('History Q')
    service.agent('History A')

    let releaseRead!: () => void
    const firstReadPaused = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    let reads = 0
    let readStarted!: () => void
    const firstReadStarted = new Promise<void>((resolve) => {
      readStarted = resolve
    })
    service.onRead = async () => {
      if (++reads === 1) {
        readStarted()
        await firstReadPaused
      }
    }

    const { connection, say, lines } = await start(service, newThread(), { awaitFirstRead: false })
    await firstReadStarted

    const firstTurn = say('First stopped')
    await connection.cancel(SESSION)
    // Stop returns immediately without waiting for the slow first read.
    await expect(firstTurn).resolves.toMatchObject({ stopReason: 'cancelled' })
    expect(service.sent).toHaveLength(0)

    // User sends a second message while the first read is still paused.
    const secondTurn = say('Second sent')
    expect(lines()).toEqual(['user: First stopped', 'user: Second sent'])

    releaseRead()
    await expect(secondTurn).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(service.sent).toHaveLength(1)
    expect(service.sent[0]!.message.text).toBe('Second sent')
    expect(lines()).toEqual([
      'app: History Q',
      'agent: History A',
      'user: First stopped',
      'user: Second sent',
      'agent: Answer to Second sent',
    ])
  })

  it('places history ahead of a message sent while slow images are still being fetched during first read', async () => {
    const service = new Service()
    service.provider = 'muse'
    service.user('Old photo', {
      files: [{ name: 'pic.png', mimeType: 'image/png', source: 'remote://pic.png' }],
    })
    service.agent('Nice picture')

    let releaseImage!: () => void
    const imagePaused = new Promise<void>((resolve) => {
      releaseImage = resolve
    })
    let imageStarted!: () => void
    const imageFetchStarted = new Promise<void>((resolve) => {
      imageStarted = resolve
    })
    service.onFile = async () => {
      imageStarted()
      await imagePaused
      return Buffer.from([0x89, 0x50, 0x4e, 0x47])
    }

    const { say, lines } = await start(service, newThread(), { awaitFirstRead: false })
    // Thread is still empty when read() returned and take() began downloading the picture.
    await imageFetchStarted
    expect(lines()).toEqual([])

    const turn = say('Sent during image fetch')
    expect(lines()).toEqual(['user: Sent during image fetch'])

    releaseImage()
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(lines()).toEqual([
      'app: ref,Old photo',
      'agent: Nice picture',
      'user: Sent during image fetch',
      'agent: Answer to Sent during image fetch',
    ])
  })

  it('does not let an older historical reply end a turn prematurely when recovering from a failed first read', async () => {
    const service = new Service()
    service.provider = 'cue'
    service.user('Old prompt')
    service.agent('Old answer')

    let failReads = true
    let pollsAfterSend = 0
    service.onRead = () => {
      if (failReads) throw new ExternalError('unreachable', 'Initial read down')
      // Poll 1 returns only the old history; poll 2 returns the newly echoed message and reply.
      if (++pollsAfterSend === 2) {
        service.user('New prompt')
        service.agent('Fresh reply')
      }
    }
    service.onSend = () => {
      failReads = false
    }

    const { say, lines } = await start(service, newThread(), { awaitFirstRead: false })
    await new Promise((resolve) => setTimeout(resolve, 15))

    await expect(say('New prompt')).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(lines()).toEqual([
      'app: Old prompt',
      'agent: Old answer',
      'user: New prompt',
      'agent: Fresh reply',
    ])
  })
})
