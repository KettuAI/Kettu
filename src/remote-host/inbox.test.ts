// 主机内置流式文件收件箱（core:inbox）端到端测试：
// 覆盖流式传输与 SHA-256 校验、中途断线断点续传与全文件重算校验、损坏哈希与溢出拒绝、
// 文件名穿越与符号链接逃逸拦截、冲突自动递增重命名绝不覆盖、磁盘余量拦截以及人工确认策略。

import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RemoteHostToMain } from '@shared/host-control'
import { generateKeyPair } from '@shared/remote/noise'
import { INBOX_META_SUFFIX, INBOX_PART_PREFIX, INBOX_PART_SUFFIX } from '@shared/remote/inbox'
import { DEFAULT_INBOX_MIN_FREE_BYTES, type RemoteInboxSettings } from '@shared/settings'
import { ActivityLog } from './activity'
import { HostClient } from './client'
import { DataLaneRouter } from './data-lane'
import { DeviceStore } from './devices'
import { HostStore } from './hosts'
import {
  HostInboxService,
  InboxTransferError,
  sendBytesToInbox,
  sendFileToInbox,
  type HostInboxServiceOptions,
  type InboxReceivedEvent,
  type InboxSendProgress,
} from './inbox'
import { InboxAsks } from './inbox-asks'
import { PairingCodes } from './pairing'
import { RemoteServer } from './server'
import { memoryPorts, memoryTransports } from './testing/memory'

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
const sha256Hex = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex')

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

async function setupInboxEnv(
  options: {
    inboxConfig?: Partial<RemoteInboxSettings>
    serviceOptions?: Partial<HostInboxServiceOptions>
  } = {},
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-inbox-'))
  const log = () => {}
  const hostDir = path.join(dir, 'host')
  const clientDir = path.join(dir, 'client')
  const inboxDir = path.join(dir, 'drop-inbox')
  const sourceDir = path.join(dir, 'sender-files')

  const [devices, activity, hosts] = await Promise.all([
    DeviceStore.load(hostDir, log),
    ActivityLog.load(hostDir, log),
    HostStore.load(clientDir, log),
  ])
  const hostKey = await generateKeyPair()
  const deviceKey = await generateKeyPair()
  const paired = (await devices.add({
    publicKey: base64(deviceKey.publicKey),
    name: 'Studio',
    kind: 'desktop',
    platform: 'macOS',
    model: 'Mac Studio',
  }))!

  const pairing = new PairingCodes({
    hostKey: hostKey.publicKey,
    addresses: () => [{ host: '127.0.0.1', port: 47822 }],
    send: () => {},
  })

  const config: RemoteInboxSettings = {
    dir: inboxDir,
    requireConfirm: false,
    minFreeBytes: DEFAULT_INBOX_MIN_FREE_BYTES,
    ...options.inboxConfig,
  }

  const receivedEvents: InboxReceivedEvent[] = []
  const router = new DataLaneRouter()
  const service = new HostInboxService({
    getConfig: () => config,
    checkDiskFreeBytes: async () => 10 * 1024 * 1024 * 1024,
    onReceived: (event) => receivedEvents.push(event),
    log,
    ...options.serviceOptions,
  })
  service.register(router)

  const server = new RemoteServer({
    staticKey: hostKey,
    devices,
    activity,
    pairing,
    host: { name: 'ReceiverBox', platform: process.platform, version: '1.0.0-test' },
    uploads: path.join(hostDir, 'uploads'),
    openAgentPort: async () => memoryPorts()[0],
    dataLaneRouter: router,
    changed: () => {},
    log,
  })

  const knownHost = (await hosts.add({
    publicKey: base64(hostKey.publicKey),
    name: 'ReceiverBox',
    platform: process.platform,
    version: '1.0.0-test',
    addresses: [{ host: '127.0.0.1', port: 47822 }],
    deviceName: 'Studio',
  }))!

  const client = new HostClient({
    key: deviceKey,
    hosts,
    client: { kind: 'desktop', version: '1.0.0-test', platform: 'macOS' },
    name: () => 'Studio',
    changed: () => {},
    pairing: () => {},
    log,
    networkCheckMs: null,
    connect: async () => {
      const [deviceSide, hostSide] = memoryTransports()
      server.accept(hostSide, 'direct')
      return deviceSide
    },
  })

  cleanups.push(async () => {
    await client.stop()
    await server.stop('stopping')
    await rm(dir, { recursive: true, force: true })
  })

  return {
    dir,
    inboxDir,
    sourceDir,
    config,
    server,
    client,
    service,
    paired,
    knownHost,
    receivedEvents,
    openDataStream: (
      hostId: string,
      target: Parameters<HostClient['openDataStream']>[1],
      meta?: Record<string, unknown>,
      opts?: Parameters<HostClient['openDataStream']>[3],
    ) => client.openDataStream(hostId, target, meta, opts),
  }
}

describe('主机内置流式文件收件箱原语 (core:inbox)', () => {
  it('完成多块流式文件投递、进度上报、SHA-256 校验与临时文件清理（含空文件）', async () => {
    const env = await setupInboxEnv()
    const payload = Buffer.alloc(300 * 1024)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 17 + 13) & 0xff
    const srcFile = path.join(env.dir, 'dataset.bin')
    await writeFile(srcFile, payload)

    const progressUpdates: InboxSendProgress[] = []
    const result = await sendFileToInbox(env.openDataStream, env.knownHost.id, srcFile, {
      chunkBytes: 16 * 1024,
      mimeType: 'application/octet-stream',
      onProgress: (p) => progressUpdates.push(p),
    })

    expect(result).toEqual({
      transferId: expect.any(String),
      savedName: 'dataset.bin',
      bytesWritten: payload.length,
      sha256: sha256Hex(payload),
      resumedFrom: 0,
    })
    expect(progressUpdates.length).toBeGreaterThan(5)
    expect(progressUpdates.at(-1)?.sentBytes).toBe(payload.length)

    const saved = await readFile(path.join(env.inboxDir, 'dataset.bin'))
    expect(saved.equals(payload)).toBe(true)
    expect(await readdir(env.inboxDir)).toEqual(['dataset.bin'])
    expect(env.receivedEvents).toHaveLength(1)

    // 同步验证 0 字节空文件正常投递与 SHA-256 校验
    const emptyFile = path.join(env.dir, 'empty.txt')
    await writeFile(emptyFile, Buffer.alloc(0))
    const emptyResult = await sendFileToInbox(env.openDataStream, env.knownHost.id, emptyFile)
    expect(emptyResult.savedName).toBe('empty.txt')
    expect(emptyResult.bytesWritten).toBe(0)
    expect(emptyResult.sha256).toBe(sha256Hex(new Uint8Array(0)))
    expect((await stat(path.join(env.inboxDir, 'empty.txt'))).size).toBe(0)
  })

  it('中途断线后保留 .part 与 sidecar，续传时从断点偏移恢复并通过全文件 SHA-256 校验', async () => {
    const env = await setupInboxEnv()
    const totalBytes = 256 * 1024
    const payload = Buffer.alloc(totalBytes)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 29 + 7) & 0xff
    const fullHash = sha256Hex(payload)
    const srcFile = path.join(env.dir, 'archive.tar.gz')
    await writeFile(srcFile, payload)

    const transferId = 'resume-transfer-001'
    const firstChunkLen = 100 * 1024

    // 第一轮：发送前 100 KiB 后主动 cancel 模拟中途断线
    const stream1 = await env.openDataStream(
      env.knownHost.id,
      { kind: 'core', service: 'inbox' },
      {
        transferId,
        filename: 'archive.tar.gz',
        sizeBytes: totalBytes,
        sha256: fullHash,
      },
    )
    const firstReply = await new Promise<string>((resolve) => {
      let acc = ''
      stream1.onData((chunk) => {
        stream1.consume(chunk.length)
        acc += new TextDecoder().decode(chunk)
        const nl = acc.indexOf('\n')
        if (nl >= 0) resolve(acc.slice(0, nl))
      })
    })
    expect(JSON.parse(firstReply)).toEqual({ ok: true, resumeOffset: 0 })

    await stream1.write(payload.subarray(0, firstChunkLen))
    // 等待前 100 KiB 落盘后取消流模拟网络中断
    const partPath = path.join(
      env.inboxDir,
      `${INBOX_PART_PREFIX}${transferId}${INBOX_PART_SUFFIX}`,
    )
    const metaPath = path.join(
      env.inboxDir,
      `${INBOX_PART_PREFIX}${transferId}${INBOX_META_SUFFIX}`,
    )
    await vi.waitFor(async () => {
      expect((await stat(partPath)).size).toBe(firstChunkLen)
    })
    await stream1.cancel()
    await vi.waitFor(() => expect(env.service.activeCount).toBe(0))

    // 确认 `.part` 与 sidecar 均已保留
    expect((await stat(partPath)).size).toBe(firstChunkLen)
    expect((await stat(metaPath)).isFile()).toBe(true)

    // 第二轮：使用相同 transferId 调用 sendFileToInbox 从断点续传并验证全文件 SHA-256
    const resumed = await sendFileToInbox(env.openDataStream, env.knownHost.id, srcFile, {
      transferId,
      chunkBytes: 32 * 1024,
    })
    expect(resumed).toEqual({
      transferId,
      savedName: 'archive.tar.gz',
      bytesWritten: totalBytes,
      sha256: fullHash,
      resumedFrom: firstChunkLen,
    })
    const saved = await readFile(path.join(env.inboxDir, 'archive.tar.gz'))
    expect(saved.equals(payload)).toBe(true)
    expect(await readdir(env.inboxDir)).toEqual(['archive.tar.gz'])
  })

  it('拒绝损坏的 SHA-256 与超出声明长度的溢出写入，并清理临时文件', async () => {
    const env = await setupInboxEnv()
    const payload = Buffer.from('integrity-sensitive-payload')
    const srcFile = path.join(env.dir, 'doc.txt')
    await writeFile(srcFile, payload)

    // 1) 声明错误 SHA-256 必须以 hash_mismatch 拒绝并清除 `.part`
    const wrongHash = '0'.repeat(64)
    await expect(
      sendFileToInbox(env.openDataStream, env.knownHost.id, srcFile, {
        transferId: 'bad-hash-001',
        sha256: wrongHash,
      }),
    ).rejects.toMatchObject({ name: 'InboxTransferError', code: 'hash_mismatch' })
    expect(await readdir(env.inboxDir)).toEqual([])

    // 2) 发送字节数超出声明的 sizeBytes 必须以 size_overflow 拒绝并清除 `.part`
    const stream = await env.openDataStream(
      env.knownHost.id,
      { kind: 'core', service: 'inbox' },
      {
        transferId: 'overflow-001',
        filename: 'overflow.bin',
        sizeBytes: 4,
        sha256: sha256Hex(Buffer.from('1234')),
      },
    )
    const replies: string[] = []
    const done = new Promise<void>((resolve) => {
      let buf = ''
      stream.onData((chunk) => {
        stream.consume(chunk.length)
        buf += new TextDecoder().decode(chunk)
        for (;;) {
          const nl = buf.indexOf('\n')
          if (nl < 0) break
          replies.push(buf.slice(0, nl))
          buf = buf.slice(nl + 1)
        }
      })
      stream.onEnd(() => resolve())
      stream.onClose(() => resolve())
    })
    await vi.waitFor(() => expect(replies.length).toBeGreaterThanOrEqual(1))
    expect(JSON.parse(replies[0]!)).toEqual({ ok: true, resumeOffset: 0 })
    await stream.write(Buffer.from('12345678'))
    await stream.end().catch(() => {})
    await done
    expect(replies.length).toBeGreaterThanOrEqual(2)
    expect(JSON.parse(replies[1]!)).toMatchObject({ done: false, error: 'size_overflow' })
    expect(await readdir(env.inboxDir)).toEqual([])
  })

  it('拦截文件名路径遍历、保留名与符号链接逃逸攻击，绝不写入或覆盖收件箱外文件', async () => {
    const env = await setupInboxEnv()
    const payload = Buffer.from('attacker-content')
    const srcFile = path.join(env.dir, 'payload.txt')
    await writeFile(srcFile, payload)

    // 1) 各类路径遍历、控制字符、RLO 与保留设备名均以 invalid_filename 拒绝
    for (const maliciousName of [
      '../outside.txt',
      '../../etc/passwd',
      '/tmp/pwned.txt',
      '..\\windows\\evil.txt',
      'sub/nested.txt',
      '.',
      '..',
      'NUL',
      'CON.txt',
      'bad\0name.txt',
      'bad\nname.txt',
      'invoice\u202efdp.exe',
      '.kettu-drop-forged.part',
      'trailing-dot.',
    ]) {
      await expect(
        sendFileToInbox(env.openDataStream, env.knownHost.id, srcFile, {
          filename: maliciousName,
        }),
      ).rejects.toMatchObject({ name: 'InboxTransferError', code: 'invalid_filename' })
    }

    // 2) 符号链接逃逸防护：预置指向收件箱外敏感文件的 `.part` symlink 必须直接拒绝
    const outsideSecret = path.join(env.dir, 'outside-secret.txt')
    await writeFile(outsideSecret, 'ORIGINAL-SAFE-CONTENT')
    // 先确保收件箱目录存在（通过创建目录后种入符号链接）
    const okSeed = path.join(env.dir, 'seed.txt')
    await writeFile(okSeed, 'seed')
    await sendFileToInbox(env.openDataStream, env.knownHost.id, okSeed)

    const evilTransferId = 'symlink-part-attack'
    const evilPartLink = path.join(
      env.inboxDir,
      `${INBOX_PART_PREFIX}${evilTransferId}${INBOX_PART_SUFFIX}`,
    )
    await symlink(outsideSecret, evilPartLink)

    await expect(
      sendFileToInbox(env.openDataStream, env.knownHost.id, srcFile, {
        transferId: evilTransferId,
        filename: 'innocent.txt',
      }),
    ).rejects.toMatchObject({ name: 'InboxTransferError', code: 'io_error' })
    expect(await readFile(outsideSecret, 'utf8')).toBe('ORIGINAL-SAFE-CONTENT')

    // 3) 收件箱内存在指向外部文件的同名目标 symlink 时，绝不跟随覆盖，自动避让重命名
    await symlink(outsideSecret, path.join(env.inboxDir, 'report.txt'))
    const saved = await sendFileToInbox(env.openDataStream, env.knownHost.id, srcFile, {
      filename: 'report.txt',
    })
    expect(saved.savedName).toBe('report (1).txt')
    expect(await readFile(outsideSecret, 'utf8')).toBe('ORIGINAL-SAFE-CONTENT')
    expect(await readFile(path.join(env.inboxDir, 'report (1).txt'), 'utf8')).toBe(
      'attacker-content',
    )
  })

  it('同名文件连续投递时自动递增编号，绝不覆盖收件箱中已有文件', async () => {
    const env = await setupInboxEnv()
    const f1 = path.join(env.dir, 'f1.txt')
    const f2 = path.join(env.dir, 'f2.txt')
    const f3 = path.join(env.dir, 'f3.txt')
    await Promise.all([writeFile(f1, 'v1'), writeFile(f2, 'v2'), writeFile(f3, 'v3')])

    const r1 = await sendFileToInbox(env.openDataStream, env.knownHost.id, f1, {
      filename: 'notes.txt',
    })
    const r2 = await sendFileToInbox(env.openDataStream, env.knownHost.id, f2, {
      filename: 'notes.txt',
    })
    const r3 = await sendFileToInbox(env.openDataStream, env.knownHost.id, f3, {
      filename: 'notes.txt',
    })

    expect([r1.savedName, r2.savedName, r3.savedName]).toEqual([
      'notes.txt',
      'notes (1).txt',
      'notes (2).txt',
    ])
    expect(await readFile(path.join(env.inboxDir, 'notes.txt'), 'utf8')).toBe('v1')
    expect(await readFile(path.join(env.inboxDir, 'notes (1).txt'), 'utf8')).toBe('v2')
    expect(await readFile(path.join(env.inboxDir, 'notes (2).txt'), 'utf8')).toBe('v3')
  })

  it('磁盘可用空间扣除待写入字节后低于 minFreeBytes 时以 disk_full 拒绝', async () => {
    const minFreeBytes = 512 * 1024 * 1024
    const env = await setupInboxEnv({
      inboxConfig: { minFreeBytes },
      serviceOptions: {
        // 仅比 minFreeBytes 多 100 字节余量
        checkDiskFreeBytes: async () => minFreeBytes + 100,
      },
    })

    const tooBig = path.join(env.dir, 'too-big.bin')
    await writeFile(tooBig, Buffer.alloc(101, 0x41))
    await expect(sendFileToInbox(env.openDataStream, env.knownHost.id, tooBig)).rejects.toSatisfy(
      (err: unknown) => err instanceof InboxTransferError && err.code === 'disk_full',
    )

    const exactFit = path.join(env.dir, 'exact-fit.bin')
    await writeFile(exactFit, Buffer.alloc(100, 0x42))
    const ok = await sendFileToInbox(env.openDataStream, env.knownHost.id, exactFit)
    expect(ok.savedName).toBe('exact-fit.bin')
    expect(ok.bytesWritten).toBe(100)
  })

  it('开启 requireConfirm 时严格执行确认钩子（批准、拒绝与缺省 fail-closed）', async () => {
    let allow = false
    const askedOffers: string[] = []
    const env = await setupInboxEnv({
      inboxConfig: { requireConfirm: true },
      serviceOptions: {
        requestConfirmation: async (offer, device) => {
          askedOffers.push(`${device.name}:${offer.filename}:${offer.sizeBytes}`)
          return allow
        },
      },
    })

    const file = path.join(env.dir, 'photo.png')
    await writeFile(file, Buffer.from('png-bytes'))

    // 主人拒绝 -> 返回 declined 且不落盘任何文件
    await expect(sendFileToInbox(env.openDataStream, env.knownHost.id, file)).rejects.toMatchObject(
      { name: 'InboxTransferError', code: 'declined' },
    )
    expect(askedOffers).toEqual(['Studio:photo.png:9'])
    expect(await readdir(env.inboxDir)).toEqual([])

    // 主人批准 -> 成功落盘
    allow = true
    const ok = await sendFileToInbox(env.openDataStream, env.knownHost.id, file)
    expect(ok.savedName).toBe('photo.png')
    expect(await readFile(path.join(env.inboxDir, 'photo.png'), 'utf8')).toBe('png-bytes')

    // 若开启 requireConfirm 但未配置确认钩子，必须 fail-closed 拒绝
    const noHookEnv = await setupInboxEnv({
      inboxConfig: { requireConfirm: true },
      serviceOptions: { requestConfirmation: undefined },
    })
    await expect(
      sendFileToInbox(noHookEnv.openDataStream, noHookEnv.knownHost.id, file),
    ).rejects.toMatchObject({ name: 'InboxTransferError', code: 'declined' })
  })

  it('frees the transfer lock and device slot as soon as a pending confirmation is cancelled', async () => {
    const answers: ((allowed: boolean) => void)[] = []
    const env = await setupInboxEnv({
      inboxConfig: { requireConfirm: true },
      serviceOptions: {
        maxConcurrentPerDevice: 1,
        requestConfirmation: () => new Promise((resolve) => answers.push(resolve)),
      },
    })
    const payload = Buffer.from('confirmed-bytes')
    const offer = {
      transferId: 'cancel-while-confirming',
      filename: 'note.txt',
      sizeBytes: payload.length,
      sha256: sha256Hex(payload),
    }
    const open = () =>
      env.openDataStream(env.knownHost.id, { kind: 'core', service: 'inbox' }, offer)

    const cancelled = await open()
    await vi.waitFor(() => expect(answers).toHaveLength(1))
    expect(env.service.activeCount).toBe(1)
    await cancelled.cancel()
    await vi.waitFor(() => expect(env.service.activeCount).toBe(0))

    // The same transfer from the same device, whose only slot the cancelled one held.
    const retried = await open()
    const reply = new Promise<string>((resolve) => {
      retried.onData((chunk) => resolve(new TextDecoder().decode(chunk)))
    })
    await vi.waitFor(() => expect(answers).toHaveLength(2))

    // A late approval of the cancelled transfer neither writes a file nor frees the retry's lock.
    answers[0]!(true)
    await new Promise((resolve) => setImmediate(resolve))
    expect(env.service.activeCount).toBe(1)
    expect(await readdir(env.inboxDir)).toEqual([])

    answers[1]!(true)
    expect(JSON.parse(await reply)).toEqual({ ok: true, resumeOffset: 0 })
    await retried.write(payload)
    await retried.end()
    await vi.waitFor(() => expect(env.receivedEvents).toHaveLength(1))
    expect(await readFile(path.join(env.inboxDir, 'note.txt'), 'utf8')).toBe('confirmed-bytes')
  })

  it('declines an unanswered confirmation when it times out', async () => {
    const env = await setupInboxEnv({
      inboxConfig: { requireConfirm: true },
      serviceOptions: { confirmTimeoutMs: 20, requestConfirmation: () => new Promise(() => {}) },
    })
    await expect(
      sendBytesToInbox(env.openDataStream, env.knownHost.id, new Uint8Array(4), {
        filename: 'unanswered.bin',
      }),
    ).rejects.toMatchObject({ name: 'InboxTransferError', code: 'declined' })
    expect(await readdir(env.inboxDir)).toEqual([])
  })

  describe('asked through the desktop app', () => {
    async function setupAsking(confirmTimeoutMs?: number) {
      const sent: RemoteHostToMain[] = []
      const asks = new InboxAsks((message) => sent.push(message))
      const env = await setupInboxEnv({
        inboxConfig: { requireConfirm: true },
        serviceOptions: {
          requestConfirmation: (offer, device, signal) => asks.confirm(offer, device, signal),
          ...(confirmTimeoutMs !== undefined ? { confirmTimeoutMs } : {}),
        },
      })
      const asked = () =>
        sent.flatMap((message) => (message.type === 'remote-host:inbox-ask' ? [message.ask] : []))
      const closed = () =>
        sent.flatMap((message) =>
          message.type === 'remote-host:inbox-ask-closed' ? [message.askId] : [],
        )
      const offer = (filename: string, signal?: AbortSignal) =>
        sendBytesToInbox(env.openDataStream, env.knownHost.id, new Uint8Array(4), {
          filename,
          ...(signal ? { signal } : {}),
        })
      return { env, asks, asked, closed, offer }
    }

    it('receives or declines each of several offers as the user answers', async () => {
      const { env, asks, asked, closed, offer } = await setupAsking()
      const taken = offer('taken.txt')
      await vi.waitFor(() => expect(asked()).toHaveLength(1))
      const declined = offer('declined.txt')
      await vi.waitFor(() => expect(asked()).toHaveLength(2))
      const [first, second] = asked()
      expect(first).toMatchObject({ filename: 'taken.txt', sizeBytes: 4, deviceName: 'Studio' })

      const refusal = expect(declined).rejects.toMatchObject({ code: 'declined' })
      asks.answer(second!.askId, false)
      await refusal
      asks.answer(first!.askId, true)
      await expect(taken).resolves.toMatchObject({ savedName: 'taken.txt' })
      expect(await readdir(env.inboxDir)).toEqual(['taken.txt'])
      expect(closed()).toEqual([])
    })

    it('withdraws the question when the sender cancels, and ignores a late answer', async () => {
      const { env, asks, asked, closed, offer } = await setupAsking()
      const controller = new AbortController()
      const cancelled = expect(offer('gone.txt', controller.signal)).rejects.toThrow()
      await vi.waitFor(() => expect(asked()).toHaveLength(1))
      controller.abort(new Error('cancelled'))
      await cancelled
      const { askId } = asked()[0]!
      await vi.waitFor(() => expect(closed()).toEqual([askId]))
      asks.answer(askId, true)
      await vi.waitFor(() => expect(env.service.activeCount).toBe(0))
      expect(await readdir(env.inboxDir)).toEqual([])
    })

    it('withdraws the question and declines when nobody answers in time', async () => {
      const { env, asked, closed, offer } = await setupAsking(20)
      await expect(offer('unanswered.txt')).rejects.toMatchObject({ code: 'declined' })
      expect(closed()).toEqual([asked()[0]!.askId])
      expect(await readdir(env.inboxDir)).toEqual([])
    })
  })

  it('streams bounded in-memory bytes via sendBytesToInbox and honors abort cancellation', async () => {
    const env = await setupInboxEnv()
    const payload = new Uint8Array(150 * 1024)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff
    const progress: InboxSendProgress[] = []

    const result = await sendBytesToInbox(env.openDataStream, env.knownHost.id, payload, {
      filename: 'memory-blob.bin',
      chunkBytes: 16 * 1024,
      onProgress: (p) => progress.push(p),
    })

    expect(result).toMatchObject({
      savedName: 'memory-blob.bin',
      bytesWritten: payload.byteLength,
      sha256: sha256Hex(payload),
      resumedFrom: 0,
    })
    expect(progress.at(-1)?.sentBytes).toBe(payload.byteLength)
    const saved = await readFile(path.join(env.inboxDir, 'memory-blob.bin'))
    expect(saved.equals(Buffer.from(payload))).toBe(true)

    const aborted = new AbortController()
    aborted.abort(new Error('cancelled-before-send'))
    await expect(
      sendBytesToInbox(env.openDataStream, env.knownHost.id, payload, {
        filename: 'never-sent.bin',
        signal: aborted.signal,
      }),
    ).rejects.toThrow(/cancelled-before-send/)
    expect(await readdir(env.inboxDir)).toEqual(['memory-blob.bin'])
  })
})
