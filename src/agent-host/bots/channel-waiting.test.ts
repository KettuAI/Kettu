import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotRequest, BotWorkSessionState } from '@shared/bots'
import {
  ChannelWaiting,
  parseChannelWaiting,
  type ChannelWaitingHost,
  type ChannelWaitingMessage,
  type Handover,
  type WorkProbe,
} from './channel-waiting'

const message = {
  botId: 'bot-1',
  channelKey: 'plugin:chat:main',
  connectionId: null,
  channelTitle: 'Chat',
  channelShortLabel: 'CH',
  capabilities: {},
  dedupId: 'd1',
  chatId: 'room-1',
  threadId: 'topic-1',
  messageId: 'm1',
  deliveryId: 'd1',
  senderId: 'someone',
  senderLabel: 'Someone',
  role: 'member',
  access: 'act',
  isDirect: false,
  text: `${'a'.repeat(17_000)} /space/inbox/crash.log`,
}
const stored = { requestId: 'req-1', at: 5, level: 'full', message }

describe('a stored message that waits for its work', () => {
  it('is read whole', () => {
    expect(parseChannelWaiting(JSON.parse(JSON.stringify(stored)))).toMatchObject(stored)
  })

  it('remembers that its sender was told why it waits', () => {
    expect(parseChannelWaiting({ ...stored, told: true })?.told).toBe(true)
    expect(parseChannelWaiting({ ...stored, told: 'yes' })).not.toHaveProperty('told')
  })

  it('only asks when what its sender may do cannot be read', () => {
    const kept = parseChannelWaiting({ ...stored, message: { ...message, access: 'everything' } })
    expect(kept?.message.access).toBe('ask')
  })

  it.each([
    ['its role', { ...stored, message: { ...message, role: undefined } }],
    ['its Bot', { ...stored, message: { ...message, botId: '' } }],
    ['its sender', { ...stored, message: { ...message, senderId: null } }],
    ['its work', { ...stored, requestId: undefined }],
    ['its level', { ...stored, level: 'root' }],
    ['a usable key', { ...stored, message: { ...message, key: 'k'.repeat(5_000) } }],
  ])('is dropped without %s', (_what, raw) => {
    expect(parseChannelWaiting(raw)).toBeNull()
  })
})

const MINUTE = 60_000
const IDLE = { status: 'ready', permissionCount: 0, workPending: false } as BotWorkSessionState

function setup(over: Partial<BotRequest> = {}) {
  const request = {
    id: 'req-1',
    botId: 'bot-1',
    sessionId: 's-1',
    targetHostId: 'far',
    status: 'waiting_user',
    archivedAt: null,
    source: { kind: 'channel' },
    ...over,
  } as BotRequest
  const state = {
    probe: { kind: 'offline' } as WorkProbe,
    disposed: false,
    folderTaken: false,
    hand: async (): Promise<Handover> => 'handed',
  }
  const handed: string[] = []
  const late: string[] = []
  const probe = vi.fn(async () => state.probe)
  const gone = vi.fn(async (work: BotRequest) => {
    Object.assign(work, { status: 'failed', sessionId: null })
  })
  const save = vi.fn(async () => {})
  const host = {
    requests: new Map([[request.id, request]]),
    now: () => Date.now(),
    disposed: () => state.disposed,
    log: () => {},
    settling: () => false,
    folderTaken: () => state.folderTaken,
    reporting: () => false,
    probe,
    gone,
    hand: async (item: ChannelWaitingMessage) => {
      const result = await state.hand()
      if (result === 'handed') handed.push(item.message.dedupId)
      return result
    },
    late: (item: ChannelWaitingMessage, why: string) =>
      void late.push(`${item.message.dedupId} ${why}`),
    expired: async () => {},
    over: () => {},
    changed: () => {},
    save,
  } as unknown as ChannelWaitingHost
  const waiting = new ChannelWaiting(host)
  const add = (dedupId: string, senderId = 'someone') =>
    waiting.add({
      requestId: request.id,
      at: Date.now(),
      level: 'read',
      message: { ...message, dedupId, senderId } as unknown as ChannelWaitingMessage['message'],
    })
  return { request, state, waiting, handed, late, probe, gone, save, add }
}

describe('a message for work whose session cannot be looked at', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('starts anew at once when the session is gone, whose open work ends', async () => {
    const h = setup()
    h.state.probe = { kind: 'missing' }
    await h.add('m1')
    await h.waiting.settled()
    expect(h.gone).toHaveBeenCalledOnce()
    expect(h.handed).toEqual(['m1'])
  })

  it('does not go on in ended work whose session is gone', async () => {
    const h = setup({ status: 'delivered' })
    h.state.probe = { kind: 'missing' }
    expect(await h.waiting.look(h.request)).toBe('free')
    expect(h.waiting.isLost(h.request)).toBe(true)
    expect(h.gone).not.toHaveBeenCalled()
  })

  it('waits while other work changes the folder of its work', async () => {
    const h = setup({ status: 'delivered' })
    h.state.probe = { kind: 'found', state: IDLE }
    h.state.folderTaken = true
    await h.add('m1')
    await h.waiting.settled()
    expect(h.handed).toEqual([])
    h.state.folderTaken = false
    h.waiting.wakeAll()
    await h.waiting.settled()
    expect(h.handed).toEqual(['m1'])
  })

  it('waits for open work that has no session yet', async () => {
    const h = setup({ sessionId: null })
    await h.add('m1')
    await h.waiting.settled()
    expect(h.handed).toEqual([])
    expect(h.gone).not.toHaveBeenCalled()
  })

  it.each([
    ['waits for the user', {}],
    ['was cut off with its computer', { status: 'running', cutAt: 1 }],
  ] as const)('is looked at again, ever less often, when the work %s', async (_what, over) => {
    const h = setup(over)
    h.state.probe = { kind: 'failed' }
    await h.add('m1')
    await vi.advanceTimersByTimeAsync(0)
    expect(h.probe).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(h.probe).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(29_000)
    expect(h.probe).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(h.probe).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(12 * 60 * MINUTE)
    expect(h.probe.mock.calls.length).toBeLessThan(65)
    expect(h.handed).toEqual([])
    Object.assign(h.request, { status: 'waiting_user', cutAt: undefined })
    h.state.probe = { kind: 'found', state: IDLE }
    await vi.advanceTimersByTimeAsync(15 * MINUTE)
    expect(h.handed).toEqual(['m1'])
  })

  it('goes on as soon as the computer is back', async () => {
    const h = setup()
    await h.add('m1')
    await vi.advanceTimersByTimeAsync(60 * MINUTE)
    h.state.probe = { kind: 'found', state: IDLE }
    h.waiting.wakeAll()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.handed).toEqual(['m1'])
    const probes = h.probe.mock.calls.length
    await vi.advanceTimersByTimeAsync(60 * MINUTE)
    expect(h.probe).toHaveBeenCalledTimes(probes)
  })

  it('tells each sender why once, also over a restart', async () => {
    const h = setup()
    await h.add('m1')
    await h.add('m2')
    await vi.advanceTimersByTimeAsync(4 * MINUTE)
    await h.add('m3', 'other')
    expect(h.late).toEqual([])
    await vi.advanceTimersByTimeAsync(1 * MINUTE)
    expect(h.late).toEqual(['m1 offline'])
    await vi.advanceTimersByTimeAsync(4 * MINUTE)
    expect(h.late).toEqual(['m1 offline', 'm3 offline'])
    await vi.advanceTimersByTimeAsync(5 * 60 * MINUTE)
    expect(h.late).toHaveLength(2)

    const kept = JSON.parse(JSON.stringify(h.waiting.snapshot()['bot-1'])) as unknown[]
    const next = setup()
    next.waiting.restore({ 'bot-1': kept.map((item) => parseChannelWaiting(item)!) }, () => true)
    next.waiting.wakeAll()
    await vi.advanceTimersByTimeAsync(60 * MINUTE)
    expect(next.late).toEqual([])
    h.waiting.stop()
    next.waiting.stop()
    const probes = h.probe.mock.calls.length
    const nextProbes = next.probe.mock.calls.length
    await vi.advanceTimersByTimeAsync(60 * MINUTE)
    expect(h.probe).toHaveBeenCalledTimes(probes)
    expect(next.probe).toHaveBeenCalledTimes(nextProbes)
  })
})

describe('a message handed over while the app ends', () => {
  it.each([
    ['leaves the line once it was taken', 'handed', 0],
    ['stays in line when it was not', 'stopped', 1],
  ] as const)('%s', async (_what, result, left) => {
    const h = setup({ status: 'delivered' })
    h.state.probe = { kind: 'found', state: IDLE }
    h.state.hand = async () => {
      h.state.disposed = true
      return result
    }
    await h.add('m1')
    await h.waiting.settled()
    expect(h.waiting.lineOf(h.request)).toHaveLength(left)
    // Once as it got in line, and once more as it left.
    expect(h.save).toHaveBeenCalledTimes(left === 0 ? 2 : 1)
  })
})
