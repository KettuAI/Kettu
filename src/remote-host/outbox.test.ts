import { describe, expect, it } from 'vitest'
import type { ChannelMessage } from '@shared/remote/channel'
import {
  IN_FLIGHT_BYTES,
  OUTBOX_LIMITS,
  Outbox,
  type OutboxConnection,
  type OutboxWriteTiming,
} from './outbox'

/** 构造可控写入完成时机的模拟连接，便于验证最后一帧写完时刻与前方积压字节。 */
function fakeConnection(buffered = 0) {
  const sent: { message: ChannelMessage; resolve: () => void; reject: (err: Error) => void }[] = []
  let currentBuffered = buffered
  const connection: OutboxConnection = {
    channel: {
      send: (message) =>
        new Promise<void>((resolve, reject) => {
          sent.push({ message, resolve, reject })
        }),
    },
    transport: {
      buffered: () => currentBuffered,
      drained: () => Promise.resolve(),
    },
  }
  return {
    connection,
    sent,
    setBuffered: (bytes: number) => {
      currentBuffered = bytes
    },
  }
}

describe('Outbox 送达计时与前方队列字节统计', () => {
  it('统计排在回答前面的队列字节、在写字节与传输缓冲字节，并在最后一帧写出时上报一次', async () => {
    let clock = 1000
    const timings: OutboxWriteTiming[] = []
    const conn = fakeConnection(100)
    const outbox = new Outbox({
      acks: true,
      limits: { inFlight: 1 },
      now: () => clock,
      dropped: () => {},
      overflowed: () => {},
      onWritten: (timing) => timings.push(timing),
    })
    outbox.attach(conn.connection, 0)

    // 先发送一条较大的响应占满 inFlight 窗口
    const bigPayload = { type: 'response', id: 1, result: { data: 'x'.repeat(500) } }
    const bigSize = Buffer.byteLength(JSON.stringify(bigPayload))
    await outbox.push(
      { kind: 'json', value: bigPayload },
      { kind: 'answer', method: 'sessions.open', startedAt: 950 },
    )
    expect(conn.sent).toHaveLength(1)

    // 在第一条尚未写完时再入队第二条回答，前方应包含第一条在写字节 + 传输缓冲字节
    clock = 1040
    const smallPayload = { type: 'response', id: 2, result: { ok: true } }
    const smallSize = Buffer.byteLength(JSON.stringify(smallPayload))
    await outbox.push(
      { kind: 'json', value: smallPayload },
      { kind: 'answer', method: 'sessions.list', startedAt: 1020 },
    )
    expect(conn.sent).toHaveLength(1)

    // 第一条最后一帧在 t=1060 写出完成
    clock = 1060
    conn.sent[0]!.resolve()
    await Promise.resolve()

    expect(timings).toHaveLength(1)
    expect(timings[0]).toEqual({
      trace: { kind: 'answer', method: 'sessions.open', startedAt: 950 },
      enqueuedAt: 1000,
      sendStartedAt: 1000,
      writtenAt: 1060,
      queuedBytes: 100,
      bytes: bigSize,
      merged: 1,
    })

    // 设备确认第 1 条后，第 2 条在 t=1120 开始写出、t=1135 写完最后一帧
    clock = 1120
    outbox.ack(1)
    expect(conn.sent).toHaveLength(2)
    clock = 1135
    conn.sent[1]!.resolve()
    await Promise.resolve()

    expect(timings).toHaveLength(2)
    expect(timings[1]).toEqual({
      trace: { kind: 'answer', method: 'sessions.list', startedAt: 1020 },
      enqueuedAt: 1040,
      sendStartedAt: 1120,
      writtenAt: 1135,
      queuedBytes: bigSize + 100,
      bytes: smallSize,
      merged: 1,
    })

    // 断线重连重传未确认的第 2 条时，不再重复触发 onWritten
    const conn2 = fakeConnection(0)
    outbox.detach()
    outbox.attach(conn2.connection, 1)
    expect(conn2.sent).toHaveLength(1)
    clock = 1200
    conn2.sent[0]!.resolve()
    await Promise.resolve()
    expect(timings).toHaveLength(2)
  })

  it('合并排队中的 session.patches 批次时保留最早刷出时刻与合并计数', async () => {
    let clock = 2000
    const timings: OutboxWriteTiming[] = []
    const conn = fakeConnection(0)
    const outbox = new Outbox({
      acks: true,
      limits: { inFlight: 1 },
      now: () => clock,
      dropped: () => {},
      overflowed: () => {},
      onWritten: (timing) => timings.push(timing),
    })
    outbox.attach(conn.connection, 0)

    // 先占满 inFlight 窗口
    await outbox.push({ kind: 'json', value: { type: 'response', id: 1, result: null } })
    conn.sent[0]!.resolve()
    await Promise.resolve()

    // 连续入队两批待合并的补丁
    clock = 2050
    await outbox.push(
      {
        kind: 'json',
        value: {
          type: 'event',
          event: {
            type: 'session.patches',
            batch: {
              sessionId: 's-1',
              seq: 1,
              patches: [{ op: 'entry.appendText', id: 'e1', text: 'a' }],
            },
          },
        },
      },
      { kind: 'live', eventType: 'session.patches', sessionId: 's-1', startedAt: 2050 },
    )
    clock = 2090
    await outbox.push(
      {
        kind: 'json',
        value: {
          type: 'event',
          event: {
            type: 'session.patches',
            batch: {
              sessionId: 's-1',
              seq: 2,
              patches: [{ op: 'entry.appendText', id: 'e1', text: 'b' }],
            },
          },
        },
      },
      { kind: 'live', eventType: 'session.patches', sessionId: 's-1', startedAt: 2090 },
    )

    // 确认第 1 条并写出合并后的补丁
    clock = 2150
    outbox.ack(1)
    expect(conn.sent).toHaveLength(2)
    clock = 2165
    conn.sent[1]!.resolve()
    await Promise.resolve()

    expect(timings).toHaveLength(1)
    expect(timings[0]!.trace).toEqual({
      kind: 'live',
      eventType: 'session.patches',
      sessionId: 's-1',
      startedAt: 2050,
    })
    expect(timings[0]!.enqueuedAt).toBe(2050)
    expect(timings[0]!.sendStartedAt).toBe(2150)
    expect(timings[0]!.writtenAt).toBe(2165)
    expect(timings[0]!.merged).toBe(2)
  })

  it('names the epoch of the patches it merges, and never merges two epochs', async () => {
    const conn = fakeConnection(0)
    const outbox = new Outbox({
      acks: true,
      limits: { inFlight: 1 },
      dropped: () => {},
      overflowed: () => {},
    })
    outbox.attach(conn.connection, 0)
    const patches = (seq: number, epoch: string, text: string) => ({
      type: 'event',
      event: {
        type: 'session.patches',
        batch: {
          sessionId: 's-1',
          seq,
          epoch,
          patches: [{ op: 'entry.appendText', id: 'e1', text }],
        },
      },
    })
    void outbox.push({ kind: 'json', value: { type: 'response', id: 1, result: null } })
    void outbox.push({ kind: 'json', value: patches(1, 'old', 'a') })
    void outbox.push({ kind: 'json', value: patches(2, 'old', 'b') })
    void outbox.push({ kind: 'json', value: patches(3, 'new', 'c') })
    for (let i = 0; i < 3; i++) {
      conn.sent[i]!.resolve()
      await Promise.resolve()
      outbox.ack(i + 1)
    }
    const batches = conn.sent.slice(1).map(({ message }) => {
      if (message.kind !== 'json') throw new Error('Not JSON')
      return (message.value as ReturnType<typeof patches>).event.batch
    })
    expect(batches).toMatchObject([
      { from: 1, seq: 2, epoch: 'old', patches: [{ text: 'ab' }] },
      { seq: 3, epoch: 'new', patches: [{ text: 'c' }] },
    ])
  })

  it('无 ack 模式下同样记录前方缓冲字节与写出耗时', async () => {
    let clock = 3000
    const timings: OutboxWriteTiming[] = []
    const conn = fakeConnection(256)
    const outbox = new Outbox({
      acks: false,
      now: () => clock,
      dropped: () => {},
      overflowed: () => {},
      onWritten: (timing) => timings.push(timing),
    })
    outbox.attach(conn.connection, 0)

    const payload = { type: 'response', id: 7, result: { ok: true } }
    const sending = outbox.push(
      { kind: 'json', value: payload },
      { kind: 'answer', method: 'sessions.list', startedAt: 2980 },
    )
    clock = 3030
    conn.sent[0]!.resolve()
    await sending

    expect(timings).toHaveLength(1)
    expect(timings[0]).toMatchObject({
      enqueuedAt: 3000,
      writtenAt: 3030,
      queuedBytes: 256,
      bytes: Buffer.byteLength(JSON.stringify(payload)),
      merged: 1,
    })
  })
})

describe('Outbox 按字节流控与高优插队调度', () => {
  it('按 inFlightBytes 限流，允许高优小消息越过排队大快照且严守同会话补丁不越过自身回答', async () => {
    const conn = fakeConnection(0)
    const outbox = new Outbox({
      acks: true,
      limits: {
        inFlight: 16,
        inFlightBytes: 1024,
        highPriorityReserveBytes: 2048,
        smallMessageBytes: 512,
      },
      dropped: () => {},
      overflowed: () => {},
    })
    outbox.attach(conn.connection, 0)

    // 1. 通道空闲时单条超限大块流消息仍可立即发出，占满普通字节窗口
    await outbox.push({ kind: 'bytes', stream: 1, data: new Uint8Array(2048) })
    expect(conn.sent).toHaveLength(1)

    // 2. 此时普通窗口已满：入队会话 s-A 的大快照回答（> smallMessageBytes）应留在队列中等待 ack
    const bigSnapshotA = { type: 'response', id: 10, result: { blob: 'x'.repeat(2000) } }
    await outbox.push(
      { kind: 'json', value: bigSnapshotA },
      { kind: 'answer', method: 'sessions.open', sessionId: 's-A', startedAt: 100 },
    )
    expect(conn.sent).toHaveLength(1)

    // 3. 入队会话 s-A 自己的小补丁：虽然是高优小消息，但绝不能越过队列前面尚未发出的 s-A 回答
    const patchA = {
      type: 'event',
      event: {
        type: 'session.patches',
        batch: {
          sessionId: 's-A',
          seq: 1,
          patches: [{ op: 'entry.appendText', id: 'a1', text: 'A' }],
        },
      },
    }
    await outbox.push(
      { kind: 'json', value: patchA },
      { kind: 'live', eventType: 'session.patches', sessionId: 's-A', startedAt: 110 },
    )
    expect(conn.sent).toHaveLength(1)

    // 4. 入队会话 s-B 的小补丁、权限等待摘要和小 RPC 回答：必须立即越过 s-A 大快照借高优预留窗口发出
    const patchB = {
      type: 'event',
      event: {
        type: 'session.patches',
        batch: {
          sessionId: 's-B',
          seq: 1,
          patches: [{ op: 'entry.appendText', id: 'b1', text: 'B' }],
        },
      },
    }
    const permSummary = {
      type: 'event',
      event: {
        type: 'session.summary',
        summary: { id: 's-C', permissionCount: 1, attention: 'permission' },
      },
    }
    const fastAnswer = { type: 'response', id: 11, result: { ok: true } }

    await outbox.push(
      { kind: 'json', value: patchB },
      { kind: 'live', eventType: 'session.patches', sessionId: 's-B', startedAt: 120 },
    )
    await outbox.push({ kind: 'json', value: permSummary })
    await outbox.push(
      { kind: 'json', value: fastAnswer },
      { kind: 'answer', method: 'permissions.respond', sessionId: 's-C', startedAt: 130 },
    )

    expect(conn.sent).toHaveLength(4)
    expect(conn.sent.slice(1).map((item) => item.message)).toEqual([
      { kind: 'json', value: patchB },
      { kind: 'json', value: permSummary },
      { kind: 'json', value: fastAnswer },
    ])

    // 5. 设备确认前 4 条释放普通字节窗口后，s-A 大快照先发出，紧接着才是 s-A 的补丁
    outbox.ack(4)
    expect(conn.sent).toHaveLength(6)
    expect(conn.sent[4]!.message).toEqual({ kind: 'json', value: bigSnapshotA })
    expect(conn.sent[5]!.message).toEqual({ kind: 'json', value: patchA })
  })

  it('排队总字节超出 queuedBytes 上限时丢弃积压补丁并下发 resync', async () => {
    const conn = fakeConnection(0)
    const droppedCounts: number[] = []
    const outbox = new Outbox({
      acks: true,
      limits: {
        inFlight: 1,
        inFlightBytes: 256,
        queued: 100,
        queuedBytes: 500,
        mergedBytes: 128,
      },
      dropped: (count) => droppedCounts.push(count),
      overflowed: () => {},
    })
    outbox.attach(conn.connection, 0)

    // 先占满 inFlight 窗口
    await outbox.push({ kind: 'json', value: { type: 'response', id: 1, result: null } })
    expect(conn.sent).toHaveLength(1)

    // 连续推入多条不同会话补丁触发按字节溢出（条数远低于 queued=100）
    for (let i = 1; i <= 4; i++) {
      await outbox.push({
        kind: 'json',
        value: {
          type: 'event',
          event: {
            type: 'session.patches',
            batch: {
              sessionId: `s-${i}`,
              seq: 1,
              patches: [{ op: 'entry.appendText', id: 'e1', text: 'z'.repeat(180) }],
            },
          },
        },
      })
    }

    expect(droppedCounts.length).toBeGreaterThan(0)
    expect(droppedCounts.reduce((sum, count) => sum + count, 0)).toBe(4)
    outbox.ack(1)
    expect(conn.sent).toHaveLength(2)
    expect(conn.sent[1]!.message).toEqual({ kind: 'json', value: { type: 'resync' } })
  })

  it('checks the byte limit after merging patches, and asks for one resync', async () => {
    const conn = fakeConnection(0)
    const dropped: number[] = []
    const outbox = new Outbox({
      acks: true,
      limits: { inFlight: 1, queued: 100, queuedBytes: 2000, mergedBytes: 1500 },
      dropped: (count) => dropped.push(count),
      overflowed: () => {},
    })
    outbox.attach(conn.connection, 0)
    await outbox.push({ kind: 'json', value: { type: 'response', id: 1, result: null } })

    const patches = (sessionId: string, seq: number, text: string): ChannelMessage => ({
      kind: 'json',
      value: {
        type: 'event',
        event: {
          type: 'session.patches',
          batch: { sessionId, seq, patches: [{ op: 'entry.appendText', id: 'e1', text }] },
        },
      },
    })
    // Two batches wait below the limit, and only merging into them goes past it.
    await outbox.push(patches('s-1', 1, 'a'.repeat(500)))
    await outbox.push(patches('s-2', 1, 'b'.repeat(500)))
    await outbox.push(patches('s-1', 2, 'c'.repeat(300)))
    expect(dropped).toEqual([])
    await outbox.push(patches('s-2', 2, 'd'.repeat(300)))
    expect(dropped).toEqual([2])

    // What comes after it waits behind the resync and merges as before.
    await outbox.push(patches('s-1', 3, 'e'))
    await outbox.push(patches('s-1', 4, 'f'))
    expect(dropped).toEqual([2])
    outbox.ack(1)
    outbox.ack(2)
    expect(conn.sent.slice(1).map((item) => item.message)).toMatchObject([
      { value: { type: 'resync' } },
      { value: { event: { batch: { sessionId: 's-1', from: 3, seq: 4 } } } },
    ])
  })

  it('keeps only the latest queued browser.tabs event per session on enqueue without overflowing while keeping distinct sessions separate', async () => {
    const conn = fakeConnection(0)
    const dropped: number[] = []
    const outbox = new Outbox({
      acks: true,
      limits: { inFlight: 1, queued: 2 },
      dropped: (count) => dropped.push(count),
      overflowed: () => {},
    })
    outbox.attach(conn.connection, 0)

    // Occupy the single in-flight slot so subsequent events queue.
    await outbox.push({ kind: 'json', value: { type: 'response', id: 1, result: null } })
    expect(conn.sent).toHaveLength(1)

    const s1First = {
      type: 'event',
      event: {
        type: 'browser.tabs',
        sessionId: 's1',
        tabs: [
          {
            id: 't1',
            url: 'https://example.com/a',
            title: 'A',
            active: true,
            by: 'user',
            allowed: false,
          },
        ],
      },
    }
    const s1Latest = {
      type: 'event',
      event: {
        type: 'browser.tabs',
        sessionId: 's1',
        tabs: [
          {
            id: 't1',
            url: 'https://example.com/b',
            title: 'B',
            active: true,
            by: 'user',
            allowed: false,
          },
        ],
      },
    }
    const s2Event = {
      type: 'event',
      event: {
        type: 'browser.tabs',
        sessionId: 's2',
        tabs: [],
      },
    }

    await outbox.push({ kind: 'json', value: s1First })
    await outbox.push({ kind: 'json', value: s2Event })
    await outbox.push({ kind: 'json', value: s1Latest })
    // 入队时已对同 stateKey 去重，队列始终不超出上限、不触发 overflow 丢弃告警。
    expect(dropped).toEqual([])

    outbox.ack(1)
    outbox.ack(2)
    expect(conn.sent.slice(1).map((item) => item.message)).toEqual([
      { kind: 'json', value: s2Event },
      { kind: 'json', value: s1Latest },
    ])
  })

  it('leaves the list revision out of a summary sent ahead of earlier changes', async () => {
    const conn = fakeConnection()
    const outbox = new Outbox({
      acks: true,
      limits: { inFlight: 1 },
      dropped: () => {},
      overflowed: () => {},
    })
    outbox.attach(conn.connection, 0)
    const summary = (id: string, rev: number, permissionCount: number): ChannelMessage => ({
      kind: 'json',
      value: {
        type: 'event',
        event: { type: 'session.summary', summary: { id, permissionCount }, rev },
      },
    })
    await outbox.push(summary('first', 1, 0))
    await outbox.push(summary('earlier', 2, 0))
    await outbox.push(summary('waiting', 3, 1))
    await outbox.push(summary('later', 4, 0))
    for (let received = 1; received <= 3; received++) outbox.ack(received)

    const events = conn.sent.map(
      ({ message }) =>
        (message as { value: { event: { summary: { id: string }; rev?: number } } }).value.event,
    )
    expect(events.map((event) => [event.summary.id, event.rev])).toEqual([
      ['first', 1],
      ['waiting', undefined],
      ['earlier', 2],
      ['later', 4],
    ])
  })

  it('coalesces repeated queued session.summary updates by stateKey while preserving newer causal order', async () => {
    const conn = fakeConnection(0)
    const dropped: number[] = []
    const outbox = new Outbox({
      acks: true,
      limits: { inFlight: 1, queued: 64 },
      dropped: (count) => dropped.push(count),
      overflowed: () => {},
    })
    outbox.attach(conn.connection, 0)

    // 占满唯一的 inFlight 槽位
    await outbox.push({ kind: 'json', value: { type: 'response', id: 1, result: null } })

    const sumA1 = {
      type: 'event',
      event: { type: 'session.summary', summary: { id: 'sA', status: 'running', updatedAt: 1 } },
    }
    const sumB1 = {
      type: 'event',
      event: { type: 'session.summary', summary: { id: 'sB', status: 'running', updatedAt: 2 } },
    }
    const sumA2 = {
      type: 'event',
      event: { type: 'session.summary', summary: { id: 'sA', status: 'running', updatedAt: 3 } },
    }
    const sumA3 = {
      type: 'event',
      event: { type: 'session.summary', summary: { id: 'sA', status: 'ready', updatedAt: 4 } },
    }

    await outbox.push({ kind: 'json', value: sumA1 })
    await outbox.push({ kind: 'json', value: sumB1 })
    await outbox.push({ kind: 'json', value: sumA2 })
    await outbox.push({ kind: 'json', value: sumA3 })
    expect(dropped).toEqual([])

    outbox.ack(1)
    outbox.ack(2)
    expect(conn.sent.slice(1).map((item) => item.message)).toEqual([
      { kind: 'json', value: sumB1 },
      { kind: 'json', value: sumA3 },
    ])
  })

  it('coalesces queued providers.changed and per-agent agentProviders.changed events', async () => {
    const conn = fakeConnection(0)
    const dropped: number[] = []
    const outbox = new Outbox({
      acks: true,
      limits: { inFlight: 1, queued: 64 },
      dropped: (count) => dropped.push(count),
      overflowed: () => {},
    })
    outbox.attach(conn.connection, 0)

    await outbox.push({ kind: 'json', value: { type: 'response', id: 1, result: null } })

    const prov1 = { type: 'event', event: { type: 'providers.changed' } }
    const bindCodex1 = {
      type: 'event',
      event: { type: 'agentProviders.changed', agentId: 'codex' },
    }
    const bindClaude = {
      type: 'event',
      event: { type: 'agentProviders.changed', agentId: 'claude-code' },
    }
    const prov2 = { type: 'event', event: { type: 'providers.changed' } }
    const bindCodex2 = {
      type: 'event',
      event: { type: 'agentProviders.changed', agentId: 'codex' },
    }

    await outbox.push({ kind: 'json', value: prov1 })
    await outbox.push({ kind: 'json', value: bindCodex1 })
    await outbox.push({ kind: 'json', value: bindClaude })
    await outbox.push({ kind: 'json', value: prov2 })
    await outbox.push({ kind: 'json', value: bindCodex2 })
    expect(dropped).toEqual([])

    outbox.ack(1)
    outbox.ack(2)
    outbox.ack(3)
    expect(conn.sent.slice(1).map((item) => item.message)).toEqual([
      { kind: 'json', value: bindClaude },
      { kind: 'json', value: prov2 },
      { kind: 'json', value: bindCodex2 },
    ])
  })
})

describe('Outbox order of terminal messages', () => {
  const data = (id: string, n: number) => ({
    type: 'event',
    event: { type: 'terminal.data', id, data: `${n}`.repeat(90 * 1024) },
  })
  const answer = (id: number, result: unknown = null) => ({ type: 'response', id, result })

  /** What is written, in order, when each message is acknowledged only once the rest waits. */
  async function written(messages: { value: unknown; method?: string; terminalId?: string }[]) {
    const conn = fakeConnection()
    const outbox = new Outbox({
      acks: true,
      limits: { inFlightBytes: 512 * 1024 },
      dropped: () => {},
      overflowed: () => {},
    })
    outbox.attach(conn.connection, 0)
    for (const { value, method, terminalId } of messages) {
      await outbox.push(
        { kind: 'json', value },
        method ? { kind: 'answer', method, terminalId, startedAt: 0 } : undefined,
      )
    }
    for (let acked = 1; acked <= messages.length; acked++) outbox.ack(acked)
    return conn.sent.map(({ message }) => messages.findIndex((m) => m.value === valueOf(message)))
  }
  const valueOf = (message: ChannelMessage) => (message.kind === 'json' ? message.value : null)
  const backlog = (id: string) => Array.from({ length: 7 }, (_, n) => ({ value: data(id, n) }))
  const replay = { replay: 'x', cols: 80, rows: 24 }

  it('keeps the answer to terminals.attach behind the output before it', async () => {
    const attach = { value: answer(1, replay), method: 'terminals.attach', terminalId: 'a' }
    expect(await written([...backlog('a'), attach, { value: data('a', 8) }])).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8,
    ])
  })

  it('keeps failed answers, new terminals and lists behind the events they follow', async () => {
    const failed = { type: 'error', id: 1, error: { code: 'not_found', message: 'Gone' } }
    for (const late of [
      { value: failed, method: 'terminals.attach', terminalId: 'a' },
      { value: answer(1, { id: 'a' }), method: 'terminals.create' },
      { value: answer(1, []), method: 'terminals.list' },
    ]) {
      expect(await written([...backlog('a'), late])).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    }
  })

  it("lets answers about anything else pass a terminal's output", async () => {
    for (const early of [
      { value: answer(1, replay), method: 'terminals.attach', terminalId: 'b' },
      { value: answer(1), method: 'sessions.send' },
    ]) {
      expect(await written([...backlog('a'), early])).toEqual([0, 1, 2, 3, 4, 7, 5, 6])
    }
  })

  it('prioritizes sessions.open answers ahead of queued bulk files.list and background patches', async () => {
    const conn = fakeConnection(0)
    const outbox = new Outbox({
      acks: true,
      limits: {
        inFlight: 16,
        inFlightBytes: 128 * 1024,
        highPriorityReserveBytes: 64 * 1024,
        smallMessageBytes: 16 * 1024,
      },
      dropped: () => {},
      overflowed: () => {},
    })
    outbox.attach(conn.connection, 0)

    // Occupy the in-flight byte window so subsequent messages queue.
    await outbox.push({ kind: 'bytes', stream: 1, data: new Uint8Array(128 * 1024) })
    expect(conn.sent).toHaveLength(1)

    // Queue a large bulk files.list answer and a large bulk background subagent patch batch.
    const bulkFiles = { type: 'response', id: 2, result: { entries: 'f'.repeat(80 * 1024) } }
    const bulkSubPatch = {
      type: 'event',
      event: {
        type: 'session.patches',
        batch: {
          sessionId: 'sub-1',
          seq: 1,
          patches: [{ op: 'entry.appendText', id: 'a1', text: 'p'.repeat(80 * 1024) }],
        },
      },
    }
    const openMain = { type: 'response', id: 3, result: { entries: 'm'.repeat(80 * 1024) } }
    await outbox.push(
      { kind: 'json', value: bulkFiles },
      { kind: 'answer', method: 'files.list', startedAt: 10 },
    )
    await outbox.push(
      { kind: 'json', value: bulkSubPatch },
      { kind: 'live', eventType: 'session.patches', sessionId: 'sub-1', startedAt: 11 },
    )
    await outbox.push(
      { kind: 'json', value: openMain },
      { kind: 'answer', method: 'sessions.open', sessionId: 'main-1', startedAt: 12 },
    )

    // Acknowledge the first frame: sessions.open must be sent ahead of files.list and sub-1's bulk patch.
    outbox.ack(1)
    expect(conn.sent[1]!.message).toEqual({ kind: 'json', value: openMain })
  })

  it('prioritizes streamed sessions.open bytes ahead of queued bulk files.list stream chunks while keeping stream order', async () => {
    const conn = fakeConnection(0)
    const outbox = new Outbox({
      acks: true,
      limits: {
        inFlight: 16,
        inFlightBytes: 64 * 1024,
        highPriorityReserveBytes: 64 * 1024,
        smallMessageBytes: 16 * 1024,
      },
      dropped: () => {},
      overflowed: () => {},
    })
    outbox.attach(conn.connection, 0)

    // Occupy the in-flight byte window.
    await outbox.push({ kind: 'bytes', stream: 99, data: new Uint8Array(64 * 1024) })

    // Enqueue a streamed files.list (stream 2) and a streamed sessions.open (stream 4).
    const filesHeader = { type: 'response.stream', id: 10, stream: 2, size: 64 * 1024 }
    const openHeader = { type: 'response.stream', id: 11, stream: 4, size: 64 * 1024 }
    const filesChunk = new Uint8Array(32 * 1024).fill(1)
    const openChunk1 = new Uint8Array(32 * 1024).fill(2)
    const openChunk2 = new Uint8Array(32 * 1024).fill(3)

    await outbox.push(
      { kind: 'json', value: filesHeader },
      { kind: 'answer', method: 'files.list', startedAt: 1 },
    )
    await outbox.push({ kind: 'bytes', stream: 2, data: filesChunk })
    await outbox.push({ kind: 'json', value: { type: 'stream.end', stream: 2 } })

    await outbox.push(
      { kind: 'json', value: openHeader },
      { kind: 'answer', method: 'sessions.open', sessionId: 'main-1', startedAt: 2 },
    )
    await outbox.push({ kind: 'bytes', stream: 4, data: openChunk1 })
    await outbox.push({ kind: 'bytes', stream: 4, data: openChunk2 })
    await outbox.push({ kind: 'json', value: { type: 'stream.end', stream: 4 } })

    // Headers went via high-priority reserve; ack them plus the initial frame so byte chunks drain.
    outbox.ack(3)
    const sentAfterHeaders = conn.sent.slice(3).map((item) => item.message)
    expect(sentAfterHeaders[0]).toEqual({ kind: 'bytes', stream: 4, data: openChunk1 })
    expect(sentAfterHeaders[1]).toEqual({ kind: 'bytes', stream: 4, data: openChunk2 })

    // Ack stream 4's two chunks: stream.end for stream 4 arrives strictly after its chunks and before files.list's chunk.
    outbox.ack(5)
    expect(conn.sent[5]!.message).toEqual({
      kind: 'json',
      value: { type: 'stream.end', stream: 4 },
    })
    expect(conn.sent[6]!.message).toEqual({ kind: 'bytes', stream: 2, data: filesChunk })
  })
})

describe('Outbox hard byte ceiling for non-patch messages', () => {
  it('calls overflowed when unacked non-patch responses exceed the hard queued byte ceiling', async () => {
    let overflowed = 0
    const dropped: number[] = []
    const outbox = new Outbox({
      acks: true,
      dropped: (count) => dropped.push(count),
      overflowed: () => {
        overflowed++
      },
    })

    const chunk = 'x'.repeat(1024 * 1024)
    for (let i = 1; i <= 40 && overflowed === 0; i++) {
      await outbox.push({
        kind: 'json',
        value: { type: 'response', id: i, result: { data: chunk } },
      })
    }

    expect(overflowed).toBe(1)
    expect(dropped).toEqual([])
  })

  it('drops patches instead of overflowing when overflowBytesAt stays capped below the hard ceiling', async () => {
    let overflowed = 0
    const dropped: number[] = []
    const outbox = new Outbox({
      acks: true,
      dropped: (count) => dropped.push(count),
      overflowed: () => {
        overflowed++
      },
    })

    // Queue 20 MiB of non-patch responses: old doubling would push overflowBytesAt to 40 MiB (> 32 MiB).
    const responseChunk = 'r'.repeat(1024 * 1024)
    for (let i = 1; i <= 20; i++) {
      await outbox.push({
        kind: 'json',
        value: { type: 'response', id: i, result: { data: responseChunk } },
      })
    }
    expect(overflowed).toBe(0)

    // Now push 16 MiB of droppable patches (each in its own session so they do not merge):
    // overflow() must still run and drop the patches rather than calling overflowed().
    const patchChunk = 'p'.repeat(512 * 1024)
    for (let i = 1; i <= 32; i++) {
      await outbox.push({
        kind: 'json',
        value: {
          type: 'event',
          event: {
            type: 'session.patches',
            batch: {
              sessionId: `s-${i}`,
              seq: 1,
              patches: [{ op: 'entry.appendText', id: 'e1', text: patchChunk }],
            },
          },
        },
      })
    }

    expect(overflowed).toBe(0)
    expect(dropped.reduce((sum, count) => sum + count, 0)).toBeGreaterThan(0)
  })

  it('still delivers a single large valid message that exceeds queuedBytes', async () => {
    let overflowed = 0
    const conn = fakeConnection(0)
    const outbox = new Outbox({
      acks: true,
      dropped: () => {},
      overflowed: () => {
        overflowed++
      },
    })
    outbox.attach(conn.connection, 0)

    const bigResponse = {
      type: 'response',
      id: 1,
      result: { data: 'b'.repeat(12 * 1024 * 1024) },
    }
    await outbox.push({ kind: 'json', value: bigResponse })

    expect(overflowed).toBe(0)
    expect(conn.sent).toHaveLength(1)
    expect(conn.sent[0]!.message).toEqual({ kind: 'json', value: bigResponse })
  })

  it('delivers a single valid message above custom keptBytes even with a resync marker, then overflows on a second', async () => {
    let overflowed = 0
    const dropped: number[] = []
    const conn = fakeConnection(0)
    const outbox = new Outbox({
      acks: true,
      limits: { inFlight: 1, queuedBytes: 256, keptBytes: 512 },
      dropped: (count) => dropped.push(count),
      overflowed: () => {
        overflowed++
      },
    })
    outbox.attach(conn.connection, 0)

    // Occupy the single in-flight slot.
    await outbox.push({ kind: 'json', value: { type: 'response', id: 1, result: null } })

    // One large response (> keptBytes) alone in queue must survive, even after a patch drops to resync.
    const big = { type: 'response', id: 2, result: { data: 'a'.repeat(800) } }
    await outbox.push({ kind: 'json', value: big })
    await outbox.push({
      kind: 'json',
      value: {
        type: 'event',
        event: {
          type: 'session.patches',
          batch: {
            sessionId: 's-1',
            seq: 1,
            patches: [{ op: 'entry.appendText', id: 'e1', text: 'x' }],
          },
        },
      },
    })
    expect(overflowed).toBe(0)
    expect(dropped).toEqual([1])

    // Acking delivers the large response and the resync without disconnecting.
    outbox.ack(1)
    outbox.ack(2)
    expect(conn.sent.slice(1).map((item) => item.message)).toEqual([
      { kind: 'json', value: big },
      { kind: 'json', value: { type: 'resync' } },
    ])

    // Two non-patch responses exceeding keptBytes trigger overflowed.
    outbox.detach()
    await outbox.push({
      kind: 'json',
      value: { type: 'response', id: 3, result: { data: 'b'.repeat(400) } },
    })
    expect(overflowed).toBe(0)
    await outbox.push({
      kind: 'json',
      value: { type: 'response', id: 4, result: { data: 'c'.repeat(400) } },
    })
    expect(overflowed).toBe(1)
  })

  it('caps overflowAt at kept so droppable patches are purged before hitting kept', async () => {
    let overflowed = 0
    const dropped: number[] = []
    const outbox = new Outbox({
      acks: true,
      limits: { queued: 4, kept: 10 },
      dropped: (count) => dropped.push(count),
      overflowed: () => {
        overflowed++
      },
    })

    // Queue 7 non-patch responses: uncapped doubling would push overflowAt to 14 (> kept=10).
    for (let i = 1; i <= 7; i++) {
      await outbox.push({ kind: 'json', value: { type: 'response', id: i, result: i } })
    }
    expect(overflowed).toBe(0)

    // Pushing 6 droppable patches must still trigger overflow() rather than calling overflowed().
    for (let i = 1; i <= 6; i++) {
      await outbox.push({
        kind: 'json',
        value: {
          type: 'event',
          event: {
            type: 'session.patches',
            batch: {
              sessionId: `s-${i}`,
              seq: 1,
              patches: [{ op: 'entry.appendText', id: 'e1', text: 'p' }],
            },
          },
        },
      })
    }
    expect(overflowed).toBe(0)
    expect(dropped.reduce((sum, count) => sum + count, 0)).toBeGreaterThan(0)
  })

  it('coalesces agentInbox.changed muted snapshots separately from item events', async () => {
    const conn = fakeConnection(0)
    const outbox = new Outbox({
      acks: true,
      limits: { inFlight: 1 },
      dropped: () => {},
      overflowed: () => {},
    })
    outbox.attach(conn.connection, 0)

    // Hold inFlight slot with a first response.
    await outbox.push({ kind: 'json', value: { type: 'response', id: 1, result: { ok: true } } })
    await outbox.push({
      kind: 'json',
      value: {
        type: 'event',
        event: { type: 'agentInbox.changed', muted: [{ kind: 'session', id: 's1' }] },
      },
    })
    await outbox.push({
      kind: 'json',
      value: {
        type: 'event',
        event: { type: 'agentInbox.changed', item: { id: 'ibx-1' } },
      },
    })
    await outbox.push({
      kind: 'json',
      value: {
        type: 'event',
        event: { type: 'agentInbox.changed', muted: [] },
      },
    })

    outbox.ack(1)
    outbox.ack(2)
    outbox.ack(3)

    const sentEvents = conn.sent
      .slice(1)
      .map((s) =>
        s.message.kind === 'json' ? (s.message.value as { event?: unknown }).event : null,
      )
    expect(sentEvents).toEqual([
      { type: 'agentInbox.changed', item: { id: 'ibx-1' } },
      { type: 'agentInbox.changed', muted: [] },
    ])
  })

  it('keeps at least 4 MiB of stream bytes in flight before pausing for ACKs (#11247)', async () => {
    expect(OUTBOX_LIMITS.inFlightBytes).toBe(4 * 1024 * 1024)
    expect(IN_FLIGHT_BYTES).toBe(4 * 1024 * 1024)

    const conn = fakeConnection()
    const outbox = new Outbox({
      acks: true,
      dropped: () => {},
      overflowed: () => {},
    })
    outbox.attach(conn.connection, 0)

    const frame = new Uint8Array(64 * 1024)
    for (let i = 0; i < 66; i++) {
      await outbox.push({ kind: 'bytes', stream: 2, data: frame })
    }
    // 64 * 64 KiB = 4 MiB should all be transmitted immediately without waiting for an ACK.
    expect(conn.sent).toHaveLength(64)
    outbox.ack(4)
    expect(conn.sent).toHaveLength(66)
  })
})
