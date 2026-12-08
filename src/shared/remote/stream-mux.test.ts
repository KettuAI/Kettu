// Data Lane 线缆消息严格校验器与 StreamMux 单流信用流控多路复用器单元测试。

import { describe, expect, it, vi } from 'vitest'
import { BYTES_PER_FRAME } from './channel'
import {
  DEFAULT_STREAM_WINDOW_BYTES,
  MAX_LANE_META_BYTES,
  MAX_STREAM_WINDOW_BYTES,
  parseDataLaneMessage,
  parseLaneAck,
  parseLaneCredit,
  parseLaneOpen,
  parseLaneTarget,
  type DataLaneControlMessage,
} from './data-lane'
import {
  StreamMux,
  TokenBucketRateLimiter,
  type MuxIncomingRequest,
  type MuxStream,
  type StreamMuxTransport,
} from './stream-mux'

interface WireRecord {
  from: 'initiator' | 'responder'
  kind: 'json' | 'bytes'
  message?: DataLaneControlMessage
  stream?: number
  length?: number
}

/** 构造一对经异步微任务互联的 StreamMux 端点，并记录所有传输帧。 */
function createLinkedMuxes(
  options: {
    initiatorOnIncoming?: (request: MuxIncomingRequest) => void | Promise<void>
    responderOnIncoming?: (request: MuxIncomingRequest) => void | Promise<void>
    initiatorWindow?: number
    responderWindow?: number
    creditThreshold?: number
    maxStreams?: number
    maxFrameBytes?: number
    initiatorRateLimiter?: TokenBucketRateLimiter
    responderRateLimiter?: TokenBucketRateLimiter
  } = {},
) {
  const wire: WireRecord[] = []
  const invalidInitiator: unknown[] = []
  const invalidResponder: unknown[] = []
  const peer: { initiator?: StreamMux; responder?: StreamMux } = {}

  const deliver = (fn: () => void): void => {
    queueMicrotask(fn)
  }

  const initiatorTransport: StreamMuxTransport = {
    sendJson: async (message) => {
      wire.push({ from: 'initiator', kind: 'json', message })
      deliver(() => peer.responder?.handleJson(structuredClone(message)))
    },
    sendBytes: async (stream, data) => {
      const copy = data.slice()
      wire.push({ from: 'initiator', kind: 'bytes', stream, length: copy.length })
      deliver(() => peer.responder?.handleBytes(stream, copy))
    },
  }

  const responderTransport: StreamMuxTransport = {
    sendJson: async (message) => {
      wire.push({ from: 'responder', kind: 'json', message })
      deliver(() => peer.initiator?.handleJson(structuredClone(message)))
    },
    sendBytes: async (stream, data) => {
      const copy = data.slice()
      wire.push({ from: 'responder', kind: 'bytes', stream, length: copy.length })
      deliver(() => peer.initiator?.handleBytes(stream, copy))
    },
  }

  const initiator = new StreamMux({
    role: 'initiator',
    transport: initiatorTransport,
    onIncoming: options.initiatorOnIncoming,
    onInvalidMessage: (v) => invalidInitiator.push(v),
    defaultWindowBytes: options.initiatorWindow ?? DEFAULT_STREAM_WINDOW_BYTES,
    creditThreshold: options.creditThreshold,
    maxStreams: options.maxStreams,
    maxFrameBytes: options.maxFrameBytes,
    rateLimiter: options.initiatorRateLimiter,
  })

  const responder = new StreamMux({
    role: 'responder',
    transport: responderTransport,
    onIncoming: options.responderOnIncoming,
    onInvalidMessage: (v) => invalidResponder.push(v),
    defaultWindowBytes: options.responderWindow ?? DEFAULT_STREAM_WINDOW_BYTES,
    creditThreshold: options.creditThreshold,
    maxStreams: options.maxStreams,
    maxFrameBytes: options.maxFrameBytes,
    rateLimiter: options.responderRateLimiter,
  })
  peer.initiator = initiator
  peer.responder = responder

  return { initiator, responder, wire, invalidInitiator, invalidResponder }
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of chunks) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function fillPattern(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length)
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed) & 0xff
  return out
}

describe('Data Lane 线缆消息严格校验器', () => {
  it('合法解析 core 与 plugin 目标，拒绝路径穿越、非法字符与未知服务', () => {
    expect(parseLaneTarget({ kind: 'core', service: 'forward' })).toEqual({
      kind: 'core',
      service: 'forward',
    })
    expect(parseLaneTarget({ kind: 'core', service: 'inbox' })).toEqual({
      kind: 'core',
      service: 'inbox',
    })
    expect(parseLaneTarget({ kind: 'core', service: 'ports' })).toEqual({
      kind: 'core',
      service: 'ports',
    })
    expect(parseLaneTarget({ kind: 'core', service: 'sync' })).toEqual({
      kind: 'core',
      service: 'sync',
    })
    expect(parseLaneTarget({ kind: 'plugin', pluginId: 'dev-tunnel', channel: 'v1/tcp' })).toEqual({
      kind: 'plugin',
      pluginId: 'dev-tunnel',
      channel: 'v1/tcp',
    })

    // 拒绝非法目标
    expect(parseLaneTarget({ kind: 'core', service: 'shell' })).toBeNull()
    expect(parseLaneTarget({ kind: 'plugin', pluginId: '../escape', channel: 'ok' })).toBeNull()
    expect(parseLaneTarget({ kind: 'plugin', pluginId: 'UpperCase', channel: 'ok' })).toBeNull()
    expect(parseLaneTarget({ kind: 'plugin', pluginId: 'a:b', channel: 'ok' })).toBeNull()
    expect(parseLaneTarget({ kind: 'plugin', pluginId: 'ok', channel: 'a/../b' })).toBeNull()
    expect(parseLaneTarget({ kind: 'plugin', pluginId: 'ok', channel: 'bad/' })).toBeNull()
    expect(parseLaneTarget({ kind: 'unknown' })).toBeNull()
  })

  it('严格校验 lane.open、lane.ack、lane.credit 的窗口边界与元数据大小', () => {
    expect(
      parseLaneOpen({
        type: 'lane.open',
        stream: 1,
        target: { kind: 'core', service: 'sync' },
        initWindow: DEFAULT_STREAM_WINDOW_BYTES,
        meta: { host: '127.0.0.1', port: 3000 },
      }),
    ).toEqual({
      type: 'lane.open',
      stream: 1,
      target: { kind: 'core', service: 'sync' },
      initWindow: DEFAULT_STREAM_WINDOW_BYTES,
      meta: { host: '127.0.0.1', port: 3000 },
    })

    // 非法流 ID / 非法窗口 / 超大 meta 均被拒绝
    expect(
      parseLaneOpen({
        type: 'lane.open',
        stream: 0,
        target: { kind: 'core', service: 'sync' },
        initWindow: 1024,
      }),
    ).toBeNull()
    expect(
      parseLaneOpen({
        type: 'lane.open',
        stream: 1,
        target: { kind: 'core', service: 'sync' },
        initWindow: 0,
      }),
    ).toBeNull()
    expect(
      parseLaneOpen({
        type: 'lane.open',
        stream: 1,
        target: { kind: 'core', service: 'sync' },
        initWindow: MAX_STREAM_WINDOW_BYTES + 1,
      }),
    ).toBeNull()
    expect(
      parseLaneOpen({
        type: 'lane.open',
        stream: 1,
        target: { kind: 'core', service: 'sync' },
        initWindow: 1024,
        meta: { huge: 'x'.repeat(MAX_LANE_META_BYTES + 10) },
      }),
    ).toBeNull()

    // lane.ack 校验
    expect(parseLaneAck({ type: 'lane.ack', stream: 1, ok: true, initWindow: 4096 })).toEqual({
      type: 'lane.ack',
      stream: 1,
      ok: true,
      initWindow: 4096,
    })
    expect(parseLaneAck({ type: 'lane.ack', stream: 1, ok: true })).toBeNull()
    expect(
      parseLaneAck({
        type: 'lane.ack',
        stream: 1,
        ok: false,
        error: { code: 'forbidden', message: 'denied' },
      }),
    ).toEqual({
      type: 'lane.ack',
      stream: 1,
      ok: false,
      error: { code: 'forbidden', message: 'denied' },
    })
    expect(
      parseLaneAck({
        type: 'lane.ack',
        stream: 1,
        ok: false,
        error: { code: 'fake_code', message: 'denied' },
      }),
    ).toBeNull()

    // lane.credit 校验
    expect(parseLaneCredit({ type: 'lane.credit', stream: 3, addBytes: 8192 })).toEqual({
      type: 'lane.credit',
      stream: 3,
      addBytes: 8192,
    })
    expect(parseLaneCredit({ type: 'lane.credit', stream: 3, addBytes: -1 })).toBeNull()
    expect(
      parseLaneCredit({ type: 'lane.credit', stream: 3, addBytes: MAX_STREAM_WINDOW_BYTES + 1 }),
    ).toBeNull()

    // 未知消息类型被拒绝
    expect(parseDataLaneMessage({ type: 'lane.unknown', stream: 1 })).toBeNull()
  })
})

describe('StreamMux 单流信用流控与多路复用', () => {
  it('发起端分配奇数流 ID、响应端分配偶数流 ID，且单帧严格不超 BYTES_PER_FRAME', async () => {
    const serverStreams: MuxStream[] = []
    const clientIncoming: MuxStream[] = []
    const { initiator, responder, wire } = createLinkedMuxes({
      responderOnIncoming: (req) => {
        const s = req.accept()
        serverStreams.push(s)
        s.onData((chunk) => s.consume(chunk.length))
      },
      initiatorOnIncoming: (req) => {
        const s = req.accept()
        clientIncoming.push(s)
      },
    })

    const s1 = await initiator.openStream({ kind: 'core', service: 'sync' })
    const s3 = await initiator.openStream({ kind: 'plugin', pluginId: 'drop', channel: 'bulk' })
    const s2 = await responder.openStream({ kind: 'core', service: 'inbox' })

    expect(s1.id).toBe(1)
    expect(s3.id).toBe(3)
    expect(s2.id).toBe(2)
    expect(serverStreams.map((s) => s.id)).toEqual([1, 3])
    expect(clientIncoming.map((s) => s.id)).toEqual([2])

    // 写入超过单个 BYTES_PER_FRAME 的大块载荷，验证自动切片不超 64 KiB 帧上限
    const large = fillPattern(BYTES_PER_FRAME * 2 + 123, 7)
    const received: Uint8Array[] = []
    serverStreams[0]!.onData((chunk) => received.push(chunk))
    await s1.write(large)
    await s1.end()
    await serverStreams[0]!.end()

    expect(concatBytes(received)).toEqual(large)
    const byteFrames = wire.filter((r) => r.kind === 'bytes' && r.stream === 1)
    expect(byteFrames.length).toBeGreaterThanOrEqual(3)
    for (const frame of byteFrames) {
      expect(frame.length).toBeLessThanOrEqual(BYTES_PER_FRAME)
    }
  })

  it('单流信用耗尽时仅暂停该慢流，绝不阻塞同连接上其他并发流，并按 25% 阈值批量补发信用', async () => {
    const serverById = new Map<number, MuxStream>()
    const { initiator, wire } = createLinkedMuxes({
      responderWindow: 4096,
      creditThreshold: 0.25,
      maxFrameBytes: 1024,
      responderOnIncoming: (req) => {
        const s = req.accept()
        serverById.set(s.id, s)
      },
    })

    const slowClient = await initiator.openStream({ kind: 'core', service: 'inbox' })
    const fastClient = await initiator.openStream({ kind: 'core', service: 'forward' })
    const slowServer = serverById.get(slowClient.id)!
    const fastServer = serverById.get(fastClient.id)!

    // 快流：收到即消费并原样回写
    const fastReceived: Uint8Array[] = []
    fastServer.onData((chunk) => {
      fastReceived.push(chunk)
      fastServer.consume(chunk.length)
    })

    // 慢流：只缓存，先不调用 consume，使对端 4096 字节信用彻底耗尽
    const slowReceived: Uint8Array[] = []
    slowServer.onData((chunk) => {
      slowReceived.push(chunk)
    })

    let slowWriteDone = false
    const slowPayload = fillPattern(8192, 11)
    const slowWritePromise = slowClient.write(slowPayload).then(() => {
      slowWriteDone = true
    })

    // 等待慢流用光初始 4096 信用并阻塞
    await vi.waitFor(() => {
      expect(concatBytes(slowReceived).length).toBe(4096)
    })
    expect(slowClient.sendCredit).toBe(0)
    expect(slowWriteDone).toBe(false)

    // 此时慢流处于完全背压状态，同连接上的快流依然能够顺畅写入 16 KiB（跨 4 个窗口周期）！
    const fastPayload = fillPattern(16 * 1024, 29)
    await fastClient.write(fastPayload)
    await vi.waitFor(() => {
      expect(concatBytes(fastReceived).length).toBe(fastPayload.length)
    })
    expect(concatBytes(fastReceived)).toEqual(fastPayload)
    // 验证快流按 >= 25% 窗口（1024 B）批量补发了 lane.credit
    const fastCredits = wire.filter(
      (r) =>
        r.kind === 'json' &&
        r.message?.type === 'lane.credit' &&
        r.message.stream === fastClient.id,
    )
    expect(fastCredits.length).toBeGreaterThan(0)
    for (const record of fastCredits) {
      const credit = record.message as { addBytes: number }
      expect(credit.addBytes).toBeGreaterThanOrEqual(1024)
    }

    // 慢流在未消费前仍保持挂起
    expect(slowWriteDone).toBe(false)

    // 慢流消费 512 字节（< 25% = 1024），不应提前发零碎 lane.credit
    slowServer.consume(512)
    await new Promise((r) => setTimeout(r, 10))
    const slowCreditsBeforeThreshold = wire.filter(
      (r) =>
        r.kind === 'json' &&
        r.message?.type === 'lane.credit' &&
        r.message.stream === slowClient.id,
    )
    expect(slowCreditsBeforeThreshold.length).toBe(0)

    // 再消费剩余 3584 字节，触发批量 lane.credit（4096 B），解除慢流背压完成发送！
    slowServer.consume(3584)
    await slowWritePromise
    expect(slowWriteDone).toBe(true)
    await vi.waitFor(() => {
      expect(concatBytes(slowReceived).length).toBe(8192)
    })
    expect(concatBytes(slowReceived)).toEqual(slowPayload)

    // 显式调用 grantCredit 立刻扩窗/刷新信用
    const creditBeforeGrant = slowClient.sendCredit
    slowServer.grantCredit(2048)
    await vi.waitFor(() => {
      expect(slowClient.sendCredit).toBe(creditBeforeGrant + 2048)
    })
  })

  it('支持 TCP 风格双向半关闭：一端 end 后另一端仍可继续发送直至双方均 end', async () => {
    let serverStream!: MuxStream
    const { initiator, responder } = createLinkedMuxes({
      responderOnIncoming: (req) => {
        serverStream = req.accept()
      },
    })

    const clientStream = await initiator.openStream({ kind: 'core', service: 'forward' })
    const serverGot: Uint8Array[] = []
    let serverSawEnd = false
    serverStream.onData((chunk) => {
      serverGot.push(chunk)
      serverStream.consume(chunk.length)
    })
    serverStream.onEnd(() => {
      serverSawEnd = true
    })

    const clientGot: Uint8Array[] = []
    let clientSawEnd = false
    let clientClosed = false
    clientStream.onData((chunk) => {
      clientGot.push(chunk)
      clientStream.consume(chunk.length)
    })
    clientStream.onEnd(() => {
      clientSawEnd = true
    })
    clientStream.onClose(() => {
      clientClosed = true
    })

    // 客户端发完请求后半关闭（localEnded = true，但流未完全关闭）
    await clientStream.write(new TextEncoder().encode('ping-req'))
    await clientStream.end()
    await vi.waitFor(() => expect(serverSawEnd).toBe(true))
    expect(clientStream.localEnded).toBe(true)
    expect(clientStream.closed).toBe(false)
    expect(serverStream.remoteEnded).toBe(true)
    expect(serverStream.closed).toBe(false)

    // 客户端半关闭后禁止再写入
    await expect(clientStream.write(new Uint8Array([1]))).rejects.toThrow()

    // 服务端在收到客户端 EOF 后依然可以正常回复大段数据，然后半关闭
    await serverStream.write(new TextEncoder().encode('pong-part-1:'))
    await serverStream.write(new TextEncoder().encode('pong-part-2'))
    await serverStream.end()

    await clientStream.done
    await serverStream.done
    expect(clientSawEnd).toBe(true)
    expect(clientClosed).toBe(true)
    expect(new TextDecoder().decode(concatBytes(serverGot))).toBe('ping-req')
    expect(new TextDecoder().decode(concatBytes(clientGot))).toBe('pong-part-1:pong-part-2')
    expect(initiator.activeCount).toBe(0)
    expect(responder.activeCount).toBe(0)
  })

  it('支持立即 cancel 并唤醒/拒绝挂起中的写操作，且彻底释放双端资源', async () => {
    let serverStream!: MuxStream
    const { initiator, responder } = createLinkedMuxes({
      responderWindow: 512,
      responderOnIncoming: (req) => {
        serverStream = req.accept()
      },
    })

    const clientStream = await initiator.openStream({ kind: 'core', service: 'inbox' })
    let serverCancelError: unknown = null
    serverStream.onClose((err) => {
      serverCancelError = err
    })

    // 写入超出窗口的数据使其挂起在背压状态
    const pendingWrite = clientStream.write(fillPattern(2048, 3))
    await vi.waitFor(() => expect(clientStream.sendCredit).toBe(0))

    // 取消流，挂起的写入应立即 reject，对端收到 cancel 原因且活跃流归零
    await clientStream.cancel({ code: 'forbidden', message: 'User aborted transfer' })
    await expect(pendingWrite).rejects.toThrow(/User aborted transfer/)
    await serverStream.done
    expect(serverCancelError).toEqual({ code: 'forbidden', message: 'User aborted transfer' })
    expect(initiator.activeCount).toBe(0)
    expect(responder.activeCount).toBe(0)
  })

  it('拒绝非法帧、超额字节、错误流 ID 奇偶性及超过并发上限的开流请求', async () => {
    const { initiator, responder, invalidResponder } = createLinkedMuxes({
      responderWindow: 256,
      maxStreams: 2,
      responderOnIncoming: (req) => {
        if (req.target.kind === 'plugin' && req.target.pluginId === 'denied') {
          req.reject({ code: 'forbidden', message: 'Plugin denied' })
          return
        }
        req.accept()
      },
    })

    // 畸形 JSON 触发 invalid 回调并返回 false
    expect(responder.handleJson({ type: 'lane.open', stream: -1 })).toBe(false)
    expect(invalidResponder.length).toBe(1)

    // 被处理器拒绝的流会收到带错误码的 reject
    await expect(
      initiator.openStream({ kind: 'plugin', pluginId: 'denied', channel: 'c' }),
    ).rejects.toMatchObject({ code: 'forbidden' })

    // 超过并发流上限（maxStreams = 2）时第 3 条流被拒绝
    const s1 = await initiator.openStream({ kind: 'core', service: 'sync' })
    const s2 = await initiator.openStream({ kind: 'core', service: 'sync' })
    await expect(initiator.openStream({ kind: 'core', service: 'sync' })).rejects.toMatchObject({
      code: 'busy',
    })

    // 模拟恶意对端无视窗口超发字节，接收端自动 cancel 违规流，不影响其他健康流 s2
    let s1ClosedErr: unknown = null
    s1.onClose((err) => {
      s1ClosedErr = err
    })
    responder.handleBytes(s1.id, new Uint8Array(512))
    await s1.done
    expect(s1ClosedErr).toMatchObject({ code: 'invalid_params' })
    expect(s2.closed).toBe(false)

    // 响应端收到偶数 ID（本应只接受发起端奇数 ID）时拒绝
    expect(
      responder.handleJson({
        type: 'lane.open',
        stream: 2,
        target: { kind: 'core', service: 'sync' },
        initWindow: 256,
      }),
    ).toBe(true)
    expect(responder.getStream(2)).toBeUndefined()

    await s2.cancel()
    expect(initiator.activeCount).toBe(0)
    expect(responder.activeCount).toBe(0)
  })

  it('通过可选 TokenBucketRateLimiter 在回落路径上温和限制发送速率', async () => {
    vi.useFakeTimers()
    try {
      const rateLimiter = new TokenBucketRateLimiter({
        bytesPerSecond: 100 * 1024, // 100 KiB/s
        burstBytes: 64 * 1024,
        now: () => Date.now(),
      })
      const received: Uint8Array[] = []
      const { initiator } = createLinkedMuxes({
        initiatorRateLimiter: rateLimiter,
        maxFrameBytes: 32 * 1024,
        responderOnIncoming: (req) => {
          const s = req.accept()
          s.onData((chunk) => {
            received.push(chunk)
            s.consume(chunk.length)
          })
        },
      })

      const stream = await initiator.openStream({ kind: 'core', service: 'inbox' })
      let finished = false
      // 写入 160 KiB：突发 64 KiB 立即发出，剩余 96 KiB 需要 ~960 ms
      const writePromise = stream.write(fillPattern(160 * 1024, 5)).then(() => {
        finished = true
      })

      await vi.advanceTimersByTimeAsync(200)
      expect(finished).toBe(false)

      await vi.advanceTimersByTimeAsync(1200)
      await writePromise
      expect(finished).toBe(true)
      expect(concatBytes(received).length).toBe(160 * 1024)
      rateLimiter.close()
    } finally {
      vi.useRealTimers()
    }
  })
})
