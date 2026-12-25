import { describe, expect, it, vi } from 'vitest'
import * as requestLog from '@shared/log/requests'
import { currentPrimitives } from '@shared/remote/primitives'
import {
  DEFAULT_CHOICES,
  LIVE_ACTIVITY_V2,
  LIVE_ACTIVITY_V3,
  LIVE_ACTIVITY_V4,
  MAX_SEALED,
  decodeSealed,
  encodeSealed,
  openPush,
  parsePushRequest,
  pushRequestText,
  pushTag,
  type DevicePush,
  type PushContent,
} from '@shared/remote/push'
import {
  importRelayKey,
  newRelaySeed,
  relayHostId,
  verifyRelaySignature,
} from '@shared/remote/relay'
import type { PushJob } from './notifier'
import {
  ACTIVE_ACTIVITY_STALE_S,
  DEFERRED_END_TTL_MS,
  ENDED_ACTIVITY_STALE_S,
  ERROR_ACTIVITY_STALE_S,
  IMPORTANT_ALERT_TTL_S,
  LIMIT_ACTIVITY_STALE_S,
  MAX_DEFERRED_ENDS,
  PushSender,
  START_ACTIVITY_STALE_S,
  TURN_ALERT_TTL_S,
  type DeferredEndDropReason,
} from './push-sender'

const URL = 'https://push.example.test'
const DEVICE_TOKEN = 'a1'.repeat(32)
const ACCESS_TOKEN = 'secret-access-token'

async function setup(answers: (number | Error)[], push: Partial<DevicePush> = {}) {
  const key = await importRelayKey(await newRelaySeed())
  const hostId = await relayHostId(key.publicKey)
  const device = await currentPrimitives().generateKeyPair(false)
  const devicePush: DevicePush = {
    target: { apns: { token: DEVICE_TOKEN, environment: 'sandbox' } },
    choices: DEFAULT_CHOICES,
    ...push,
  }
  const requests: { url: string; headers: Record<string, string>; body: string }[] = []
  const logs: string[] = []
  const unregistered: { deviceId: string; token: string; value?: string }[] = []
  let done: () => void = () => {}
  const finished = new Promise<void>((resolve) => (done = resolve))
  const sender = new PushSender({
    url: URL,
    key,
    hostId,
    hostName: () => 'Studio',
    token: () => ACCESS_TOKEN,
    device: (id) =>
      id === 'phone'
        ? { publicKey: Buffer.from(device.publicKey).toString('base64'), push: devicePush }
        : null,
    unregistered: (deviceId, token, value) => unregistered.push({ deviceId, token, value }),
    log: (level, message) => logs.push(`${level}: ${message}`),
    retry: { firstMs: 1, maxMs: 5, attempts: 3 },
    fetch: async (input, init) => {
      requests.push({
        url: String(input),
        headers: init!.headers as Record<string, string>,
        body: init!.body as string,
      })
      const answer = answers.shift() ?? 200
      if (answers.length === 0) done()
      if (answer instanceof Error) throw answer
      const error = answer === 410 ? 'unregistered' : answer === 502 ? 'apns' : 'malformed'
      return Response.json(answer === 200 ? { ok: true } : { error }, { status: answer })
    },
  })
  return { sender, key, hostId, device, requests, logs, unregistered, finished }
}

const job: PushJob = {
  deviceId: 'phone',
  subject: 's1',
  type: 'alert',
  event: {
    kind: 'permission',
    sessionId: 's1',
    requestId: 'r1',
    actions: { allow: { optionId: 'allow', label: 'Allow' } },
  },
  title: 'Fix the login form',
  body: 'Wants to run pnpm test',
}

async function opened(t: Awaited<ReturnType<typeof setup>>, body: string): Promise<PushContent> {
  const request = parsePushRequest(body)!
  const envelope = decodeSealed(request.push.sealed)!
  const content = (await openPush(envelope, t.device))!
  expect(await verifyRelaySignature(t.key.publicKey, content.signature, content.signed)).toBe(true)
  return JSON.parse(new TextDecoder().decode(content.body)) as PushContent
}

describe('sending a push', () => {
  it('posts the content sealed to the device, the request signed with the host key', async () => {
    const t = await setup([200])
    t.sender.send(job)
    await t.finished
    const [request] = t.requests
    expect(request!.url).toBe(`${URL}/v1/push`)
    expect(request!.headers.Authorization).toBe(`Bearer ${ACCESS_TOKEN}`)
    const signature = Buffer.from(request!.headers['Kettu-Signature']!, 'base64url')
    const signed = pushRequestText(URL, t.hostId, request!.body)
    expect(await verifyRelaySignature(t.key.publicKey, signature, signed)).toBe(true)
    const parsed = parsePushRequest(request!.body)!
    const tag = await pushTag(t.device.publicKey, t.hostId, 's1')
    expect(parsed).toMatchObject({
      token: DEVICE_TOKEN,
      environment: 'sandbox',
      push: { type: 'alert', collapse: tag },
    })
    expect(await opened(t, request!.body)).toMatchObject({
      v: 1,
      host: t.hostId,
      hostName: 'Studio',
      tag,
      title: 'Fix the login form',
      body: 'Wants to run pnpm test',
      kind: 'permission',
      sessionId: 's1',
      requestId: 'r1',
      actions: { allow: { optionId: 'allow', label: 'Allow' } },
    })
  })

  it('leaves out the title, the text and the answers for a device without details', async () => {
    const t = await setup([200], { choices: { ...DEFAULT_CHOICES, details: false } })
    t.sender.send(job)
    await t.finished
    const content = await opened(t, t.requests[0]!.body)
    expect(content).not.toHaveProperty('title')
    expect(content).not.toHaveProperty('body')
    expect(content).not.toHaveProperty('actions')
    expect(content).toMatchObject({ kind: 'permission', sessionId: 's1', requestId: 'r1' })
  })

  it('tries again after the gateway or the network fails, and logs nothing of the push', async () => {
    const t = await setup([502, new TypeError('fetch failed'), 200])
    t.sender.send(job)
    await t.finished
    await expect.poll(() => t.requests.length).toBe(3)
    expect(t.logs).toEqual([])
    const t2 = await setup([502, 502, 502])
    t2.sender.send(job)
    await expect.poll(() => t2.logs.length).toBe(1)
    expect(t2.logs).toEqual(['warn: Gave up a notification for device phone after 3 tries: apns'])
  })

  it('封装运行中实时活动并在关闭详情时自动脱敏', async () => {
    const startToken = 'b2'.repeat(32)
    const t = await setup([200], {
      target: {
        apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
        activity: { start: startToken, version: LIVE_ACTIVITY_V2 },
      },
    })
    t.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'start',
      count: 0,
      sessionId: 's1',
      title: 'Fix the login form',
      payload: {
        kind: 'running',
        sessionId: 's1',
        agentId: 'claude-code',
        title: 'Fix the login form',
        turnStartedAt: 1_762_560_000_000,
        project: 'Kettu',
        plan: { done: 2, total: 5, current: 'Run tests', lastCompleted: 'Refactor layout' },
      },
    })
    await t.finished
    const content = await opened(t, t.requests[0]!.body)
    expect(content).toMatchObject({
      kind: 'running',
      sessionId: 's1',
      agentId: 'claude-code',
      title: 'Fix the login form',
      project: 'Kettu',
      plan: { done: 2, total: 5, current: 'Run tests', lastCompleted: 'Refactor layout' },
    })

    const tPrivate = await setup([200], {
      target: {
        apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
        activity: { start: startToken, version: LIVE_ACTIVITY_V2 },
      },
      choices: { ...DEFAULT_CHOICES, details: false },
    })
    tPrivate.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'start',
      count: 0,
      sessionId: 's1',
      title: 'Secret title',
      payload: {
        kind: 'running',
        sessionId: 's1',
        agentId: 'claude-code',
        title: 'Secret title',
        turnStartedAt: 1_762_560_000_000,
        project: 'secret-repo',
        plan: { done: 2, total: 5, current: 'Secret step' },
      },
    })
    await tPrivate.finished
    const hidden = await opened(tPrivate, tPrivate.requests[0]!.body)
    expect(hidden).not.toHaveProperty('title')
    expect(hidden).not.toHaveProperty('project')
    expect(hidden).not.toHaveProperty('plan')
    expect(hidden).toMatchObject({ kind: 'running', sessionId: 's1' })
  })

  it('记录推送从入队到网关接收的总耗时、网关耗时与重试次数', async () => {
    let clock = 5000
    const spy = vi.spyOn(requestLog, 'logDevicePush')
    try {
      const key = await importRelayKey(await newRelaySeed())
      const hostId = await relayHostId(key.publicKey)
      const device = await currentPrimitives().generateKeyPair(false)
      let done: () => void = () => {}
      const finished = new Promise<void>((resolve) => (done = resolve))
      let call = 0
      const sender = new PushSender({
        url: URL,
        key,
        hostId,
        hostName: () => 'Studio',
        token: () => ACCESS_TOKEN,
        device: () => ({
          publicKey: Buffer.from(device.publicKey).toString('base64'),
          push: {
            target: { apns: { token: DEVICE_TOKEN, environment: 'sandbox' } },
            choices: DEFAULT_CHOICES,
          },
        }),
        unregistered: () => {},
        log: () => {},
        now: () => clock,
        retry: { firstMs: 1, maxMs: 5, attempts: 3 },
        fetch: async () => {
          call++
          if (call === 1) {
            clock += 120
            return Response.json({ error: 'apns' }, { status: 502 })
          }
          clock += 85
          done()
          return Response.json({ ok: true }, { status: 200 })
        },
      })
      sender.send(job)
      await finished
      // 等待 attempt 返回后记录完成
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(spy).toHaveBeenCalledWith({
        device: 'phone',
        kind: 'alert',
        ms: 205,
        gatewayMs: 85,
        attempts: 2,
      })
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps fast first-attempt activity pushes off info-level logDevicePush', async () => {
    const spy = vi.spyOn(requestLog, 'logDevicePush')
    try {
      const t = await setup([200], {
        target: {
          apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
          activity: { start: '11'.repeat(32), version: LIVE_ACTIVITY_V2 },
        },
      })
      t.sender.send({
        deviceId: 'phone',
        subject: 'activity',
        type: 'activity',
        action: 'start',
        count: 1,
        sessionId: 's1',
        title: 'Build',
        payload: { kind: 'running', sessionId: 's1', title: 'Build' },
      })
      await t.finished
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it('封装等待选择态快捷选项并在关闭详情时自动隐藏', async () => {
    const startToken = '33'.repeat(32)
    const quickOptions = {
      target: 'question' as const,
      total: 3,
      questionCount: 1,
      multiSelect: false,
      items: [
        { id: '0', label: '270° 填充弧', style: 'recommended' as const },
        { id: '1', label: '360° 闭环', style: 'normal' as const },
        { id: '2', label: '同心双环', style: 'normal' as const },
      ],
    }
    const t = await setup([200], {
      target: {
        apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
        activity: { start: startToken },
      },
    })
    t.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'start',
      count: 1,
      sessionId: 's2',
      title: '选择锁屏样式',
      payload: {
        kind: 'waiting',
        count: 1,
        sessionId: 's2',
        title: '选择锁屏样式',
        body: '锁屏圆形额度小组件采用哪套方案？',
        requestId: 'req-q1',
        actionKind: 'question',
        quickOptions,
      },
    })
    await t.finished
    const content = await opened(t, t.requests[0]!.body)
    expect(content).toMatchObject({
      kind: 'waiting',
      count: 1,
      actionKind: 'question',
      requestId: 'req-q1',
      quickOptions,
    })

    const tPrivate = await setup([200], {
      target: {
        apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
        activity: { start: startToken },
      },
      choices: { ...DEFAULT_CHOICES, details: false },
    })
    tPrivate.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'start',
      count: 1,
      sessionId: 's2',
      title: 'Secret',
      payload: {
        kind: 'waiting',
        count: 1,
        sessionId: 's2',
        title: 'Secret',
        body: 'Secret question',
        requestId: 'req-q1',
        actionKind: 'question',
        quickOptions,
      },
    })
    await tPrivate.finished
    const hidden = await opened(tPrivate, tPrivate.requests[0]!.body)
    expect(hidden).not.toHaveProperty('quickOptions')
    expect(hidden).not.toHaveProperty('actionKind')
  })

  it('透传普通锁屏通知元数据（agentId / changedFiles / quickOptions）并在隐藏详情时安全脱敏', async () => {
    const quickOptions = {
      target: 'question' as const,
      total: 2,
      questionCount: 1,
      multiSelect: false,
      items: [
        { id: '0', label: '仅导出 JSON', style: 'recommended' as const },
        { id: '1', label: 'CSV + JSON', style: 'normal' as const },
      ],
    }
    const t = await setup([200])
    t.sender.send({
      deviceId: 'phone',
      subject: 's-meta',
      type: 'alert',
      title: '导出格式确认',
      body: '需要同时导出 CSV 吗？',
      event: {
        kind: 'permission',
        sessionId: 's-meta',
        agentId: 'codex',
        requestId: 'req-meta',
        actionKind: 'question',
        quickOptions,
      },
    })
    await t.finished
    const shown = await opened(t, t.requests[0]!.body)
    expect(shown).toMatchObject({
      kind: 'permission',
      agentId: 'codex',
      actionKind: 'question',
      quickOptions,
    })

    const tPrivate = await setup([200], { choices: { ...DEFAULT_CHOICES, details: false } })
    tPrivate.sender.send({
      deviceId: 'phone',
      subject: 's-meta',
      type: 'alert',
      title: '机密标题',
      body: '机密正文',
      event: {
        kind: 'turn-ended',
        sessionId: 's-meta',
        agentId: 'claude-code',
        changedFiles: 4,
      },
    })
    await tPrivate.finished
    const redacted = await opened(tPrivate, tPrivate.requests[0]!.body)
    expect(redacted).toMatchObject({ kind: 'turn-ended', sessionId: 's-meta' })
    expect(redacted).not.toHaveProperty('title')
    expect(redacted).not.toHaveProperty('agentId')
    expect(redacted).not.toHaveProperty('changedFiles')
  })

  it('encodes Live Activity end pushes as an empty waiting state and strips stale fields', async () => {
    const updateToken = '44'.repeat(32)
    const t = await setup([200], {
      target: {
        apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
        activity: { update: updateToken },
      },
    })
    t.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'end',
      count: 3,
      sessionId: 'stale-session',
      title: 'Stale title',
      payload: {
        kind: 'waiting',
        count: 3,
        sessionId: 'stale-session',
        title: 'Stale title',
        body: 'Stale body',
        requestId: 'req-stale',
      },
    })
    await t.finished
    const parsed = parsePushRequest(t.requests[0]!.body)!
    expect(parsed).toMatchObject({
      token: updateToken,
      environment: 'sandbox',
      push: { type: 'liveactivity', event: 'end' },
    })
    const content = await opened(t, t.requests[0]!.body)
    expect(content).toMatchObject({
      v: 1,
      host: t.hostId,
      hostName: 'Studio',
      kind: 'waiting',
      count: 0,
    })
    expect(content).not.toHaveProperty('title')
    expect(content).not.toHaveProperty('body')
    expect(content).not.toHaveProperty('sessionId')
    expect(content).not.toHaveProperty('requestId')
  })

  it('新推送取代正在退避重试中的同键旧推送时，立即中止旧重试并直接发送最新推送', async () => {
    const key = await importRelayKey(await newRelaySeed())
    const hostId = await relayHostId(key.publicKey)
    const device = await currentPrimitives().generateKeyPair(false)
    const sent: string[] = []
    let firstAttemptDone: () => void = () => {}
    const waitedFirst = new Promise<void>((resolve) => (firstAttemptDone = resolve))
    let secondSent: () => void = () => {}
    const finished = new Promise<void>((resolve) => (secondSent = resolve))

    const sender = new PushSender({
      url: URL,
      key,
      hostId,
      hostName: () => 'Studio',
      token: () => ACCESS_TOKEN,
      device: () => ({
        publicKey: Buffer.from(device.publicKey).toString('base64'),
        push: {
          target: {
            apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
            activity: { start: 'b2'.repeat(32), update: 'c3'.repeat(32) },
          },
          choices: DEFAULT_CHOICES,
        },
      }),
      unregistered: () => {},
      log: () => {},
      // 设长退避，验证新推送无需等旧退避超时即可立即中断并发送。
      retry: { firstMs: 30_000, maxMs: 60_000, attempts: 3 },
      fetch: async (_input, init) => {
        const body = init!.body as string
        sent.push(body)
        if (sent.length === 1) {
          firstAttemptDone()
          return Response.json({ error: 'apns' }, { status: 502 })
        }
        secondSent()
        return Response.json({ ok: true }, { status: 200 })
      },
    })

    sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'update',
      count: 1,
      sessionId: 's1',
      title: 'Old waiting',
      payload: { kind: 'waiting', count: 1, sessionId: 's1', title: 'Old waiting' },
    })
    await waitedFirst
    // 稍微让出事件循环，使旧任务进入 30s 退避等待。
    await new Promise((resolve) => setTimeout(resolve, 10))

    sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'end',
      count: 0,
      sessionId: null,
      title: null,
    })
    await finished
    sender.stop()

    expect(sent).toHaveLength(2)
    expect(parsePushRequest(sent[0]!)!.push).toMatchObject({
      type: 'liveactivity',
      event: 'update',
    })
    expect(parsePushRequest(sent[1]!)!.push).toMatchObject({ type: 'liveactivity', event: 'end' })
  })

  it('发送前 shouldSend 返回 false 时放弃重试，且密文 at 保留入队时刻不被重试刷新', async () => {
    let clock = 10_000
    let stillValid = true
    const key = await importRelayKey(await newRelaySeed())
    const hostId = await relayHostId(key.publicKey)
    const device = await currentPrimitives().generateKeyPair(false)
    const bodies: string[] = []
    let firstDone: () => void = () => {}
    const waitedFirst = new Promise<void>((resolve) => (firstDone = resolve))

    const sender = new PushSender({
      url: URL,
      key,
      hostId,
      hostName: () => 'Studio',
      token: () => ACCESS_TOKEN,
      device: () => ({
        publicKey: Buffer.from(device.publicKey).toString('base64'),
        push: {
          target: { apns: { token: DEVICE_TOKEN, environment: 'sandbox' } },
          choices: DEFAULT_CHOICES,
        },
      }),
      unregistered: () => {},
      shouldSend: () => stillValid,
      log: () => {},
      now: () => clock,
      retry: { firstMs: 5, maxMs: 10, attempts: 3 },
      fetch: async (_input, init) => {
        bodies.push(init!.body as string)
        clock += 5000
        stillValid = false
        firstDone()
        return Response.json({ error: 'apns' }, { status: 502 })
      },
    })

    sender.send(job)
    await waitedFirst
    await new Promise((resolve) => setTimeout(resolve, 30))
    sender.stop()

    // 第一次失败后请求已失效，不应发起第二次重试。
    expect(bodies).toHaveLength(1)
    const envelope = decodeSealed(parsePushRequest(bodies[0]!)!.push.sealed)!
    const openedBody = (await openPush(envelope, device))!
    const parsed = JSON.parse(new TextDecoder().decode(openedBody.body)) as PushContent
    expect(parsed.at).toBe(10_000)
  })

  it('drops non-waiting Live Activity pushes for legacy devices and notifies activityStartNotSent', async () => {
    const startToken = 'b2'.repeat(32)
    const key = await importRelayKey(await newRelaySeed())
    const hostId = await relayHostId(key.publicKey)
    const device = await currentPrimitives().generateKeyPair(false)
    const requests: string[] = []
    const notSent: PushJob[] = []
    const sender = new PushSender({
      url: URL,
      key,
      hostId,
      hostName: () => 'Studio',
      token: () => ACCESS_TOKEN,
      device: () => ({
        publicKey: Buffer.from(device.publicKey).toString('base64'),
        push: {
          target: {
            apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
            activity: { start: startToken },
          },
          choices: DEFAULT_CHOICES,
        },
      }),
      unregistered: () => {},
      activityStartNotSent: (dropped) => notSent.push(dropped),
      log: () => {},
      fetch: async (_input, init) => {
        requests.push(init!.body as string)
        return Response.json({ ok: true }, { status: 200 })
      },
    })

    const runningStart: PushJob = {
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'start',
      count: 0,
      sessionId: 's1',
      title: 'Running task',
      payload: { kind: 'running', sessionId: 's1', title: 'Running task' },
    }
    sender.send(runningStart)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(requests).toEqual([])
    expect(notSent).toEqual([runningStart])
    sender.stop()
  })

  it('does not abort an in-flight Live Activity end when a new start arrives, and delivers end before start', async () => {
    const startToken = 'b2'.repeat(32)
    const oldUpdateToken = 'c3'.repeat(32)
    const key = await importRelayKey(await newRelaySeed())
    const hostId = await relayHostId(key.publicKey)
    const device = await currentPrimitives().generateKeyPair(false)
    const push: DevicePush = {
      target: {
        apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
        activity: { start: startToken, update: oldUpdateToken, version: LIVE_ACTIVITY_V2 },
      },
      choices: DEFAULT_CHOICES,
    }

    const events: { token: string; event: string; aborted: boolean }[] = []
    let releaseEnd: () => void = () => {}
    const endInFlight = new Promise<void>((resolve) => {
      releaseEnd = resolve
    })
    let endStarted: () => void = () => {}
    const waitEndStarted = new Promise<void>((resolve) => {
      endStarted = resolve
    })
    let startCompleted: () => void = () => {}
    const waitStartCompleted = new Promise<void>((resolve) => {
      startCompleted = resolve
    })

    const sender = new PushSender({
      url: URL,
      key,
      hostId,
      hostName: () => 'Studio',
      token: () => ACCESS_TOKEN,
      device: () => ({
        publicKey: Buffer.from(device.publicKey).toString('base64'),
        push,
      }),
      unregistered: () => {},
      log: () => {},
      retry: { firstMs: 5, maxMs: 10, attempts: 3 },
      fetch: async (_input, init) => {
        const parsed = parsePushRequest(init!.body as string)!
        const signal = init!.signal!
        const pushEvent = parsed.push.type === 'liveactivity' ? parsed.push.event : parsed.push.type
        if (pushEvent === 'end') {
          endStarted()
          await endInFlight
          events.push({ token: parsed.token, event: pushEvent, aborted: signal.aborted })
          return Response.json({ ok: true }, { status: 200 })
        }
        events.push({ token: parsed.token, event: pushEvent, aborted: signal.aborted })
        startCompleted()
        return Response.json({ ok: true }, { status: 200 })
      },
    })

    sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'end',
      count: 0,
      sessionId: null,
      title: null,
    })
    await waitEndStarted

    // Simulate dropActivityToken clearing update while `end` is still in flight, then a new `start`.
    push.target = {
      apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
      activity: { start: startToken, version: LIVE_ACTIVITY_V2 },
    }
    sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'start',
      count: 1,
      sessionId: 's2',
      title: 'New request',
      payload: { kind: 'waiting', count: 1, sessionId: 's2', title: 'New request' },
    })

    // Give the event loop a tick to verify `start` stays queued behind the in-flight `end`.
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(events).toEqual([])

    releaseEnd()
    await waitStartCompleted
    sender.stop()

    expect(events).toEqual([
      { token: oldUpdateToken, event: 'end', aborted: false },
      { token: startToken, event: 'start', aborted: false },
    ])
  })

  it('keeps in-flight end alive when cancel("activity") drops a queued start and reports activityStartNotSent', async () => {
    const startToken = 'b2'.repeat(32)
    const oldUpdateToken = 'c3'.repeat(32)
    const key = await importRelayKey(await newRelaySeed())
    const hostId = await relayHostId(key.publicKey)
    const device = await currentPrimitives().generateKeyPair(false)
    const delivered: string[] = []
    const notSent: PushJob[] = []
    let releaseEnd: () => void = () => {}
    const endGate = new Promise<void>((resolve) => {
      releaseEnd = resolve
    })
    let endStarted: () => void = () => {}
    const waitEndStarted = new Promise<void>((resolve) => {
      endStarted = resolve
    })
    let endDone: () => void = () => {}
    const waitEndDone = new Promise<void>((resolve) => {
      endDone = resolve
    })

    const sender = new PushSender({
      url: URL,
      key,
      hostId,
      hostName: () => 'Studio',
      token: () => ACCESS_TOKEN,
      device: () => ({
        publicKey: Buffer.from(device.publicKey).toString('base64'),
        push: {
          target: {
            apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
            activity: { start: startToken, update: oldUpdateToken, version: LIVE_ACTIVITY_V2 },
          },
          choices: DEFAULT_CHOICES,
        },
      }),
      unregistered: () => {},
      activityStartNotSent: (dropped) => notSent.push(dropped),
      log: () => {},
      fetch: async (_input, init) => {
        const parsed = parsePushRequest(init!.body as string)!
        const event = parsed.push.type === 'liveactivity' ? parsed.push.event : parsed.push.type
        if (event === 'end') {
          endStarted()
          await endGate
          expect(init!.signal!.aborted).toBe(false)
          delivered.push(`${event}:${parsed.token}`)
          endDone()
          return Response.json({ ok: true }, { status: 200 })
        }
        delivered.push(`${event}:${parsed.token}`)
        return Response.json({ ok: true }, { status: 200 })
      },
    })

    sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'end',
      count: 0,
      sessionId: null,
      title: null,
    })
    await waitEndStarted

    const queuedStart: PushJob = {
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'start',
      count: 1,
      sessionId: 's-cancel',
      title: 'Brief wait',
      payload: { kind: 'waiting', count: 1, sessionId: 's-cancel', title: 'Brief wait' },
    }
    sender.send(queuedStart)
    sender.cancel('phone', 'activity')
    expect(notSent).toEqual([queuedStart])

    releaseEnd()
    await waitEndDone
    await new Promise((resolve) => setTimeout(resolve, 15))
    sender.stop()

    expect(delivered).toEqual([`end:${oldUpdateToken}`])
  })

  it('coalesces a newer update over an in-flight update while preserving distinct end tokens', async () => {
    const startToken = 'b2'.repeat(32)
    const tokenA = 'c3'.repeat(32)
    const tokenB = 'd4'.repeat(32)
    const key = await importRelayKey(await newRelaySeed())
    const hostId = await relayHostId(key.publicKey)
    const device = await currentPrimitives().generateKeyPair(false)
    let currentUpdateToken = tokenA
    const delivered: { event: string; token: string; count?: number }[] = []
    let releaseFirst: () => void = () => {}
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstStarted: () => void = () => {}
    const waitFirstStarted = new Promise<void>((resolve) => {
      firstStarted = resolve
    })
    let allDone: () => void = () => {}
    const waitAllDone = new Promise<void>((resolve) => {
      allDone = resolve
    })

    const sender = new PushSender({
      url: URL,
      key,
      hostId,
      hostName: () => 'Studio',
      token: () => ACCESS_TOKEN,
      device: () => ({
        publicKey: Buffer.from(device.publicKey).toString('base64'),
        push: {
          target: {
            apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
            activity: { start: startToken, update: currentUpdateToken, version: LIVE_ACTIVITY_V2 },
          },
          choices: DEFAULT_CHOICES,
        },
      }),
      unregistered: () => {},
      log: () => {},
      retry: { firstMs: 5, maxMs: 10, attempts: 2 },
      fetch: async (_input, init) => {
        const parsed = parsePushRequest(init!.body as string)!
        const event = parsed.push.type === 'liveactivity' ? parsed.push.event : parsed.push.type
        if (delivered.length === 0 && event === 'update') {
          firstStarted()
          await firstGate
          if (init!.signal!.aborted) throw new DOMException('Aborted', 'AbortError')
        }
        const envelope = decodeSealed(parsed.push.sealed)!
        const openedBody = (await openPush(envelope, device))!
        const content = JSON.parse(new TextDecoder().decode(openedBody.body)) as PushContent
        delivered.push({
          event,
          token: parsed.token,
          ...(content.kind === 'waiting' ? { count: content.count } : {}),
        })
        if (delivered.length === 3) allDone()
        return Response.json({ ok: true }, { status: 200 })
      },
    })

    // First update gets superseded by a newer update before it completes.
    sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'update',
      count: 1,
      sessionId: 's1',
      title: 'One',
      payload: { kind: 'waiting', count: 1, sessionId: 's1', title: 'One' },
    })
    await waitFirstStarted
    sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'update',
      count: 2,
      sessionId: 's1',
      title: 'Two',
      payload: { kind: 'waiting', count: 2, sessionId: 's1', title: 'Two' },
    })
    releaseFirst()

    // Wait for update(count: 2) to finish, then queue two distinct `end` tokens back-to-back.
    await expect.poll(() => delivered.length).toBe(1)
    expect(delivered[0]).toEqual({ event: 'update', token: tokenA, count: 2 })

    sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'end',
      count: 0,
      sessionId: null,
      title: null,
    })
    // Duplicate end for tokenA is deduplicated without aborting.
    sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'end',
      count: 0,
      sessionId: null,
      title: null,
    })
    // A second end for tokenB is preserved alongside tokenA's end.
    currentUpdateToken = tokenB
    sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'end',
      count: 0,
      sessionId: null,
      title: null,
    })

    await waitAllDone
    sender.stop()
    expect(delivered).toEqual([
      { event: 'update', token: tokenA, count: 2 },
      { event: 'end', token: tokenA, count: 0 },
      { event: 'end', token: tokenB, count: 0 },
    ])
  })

  it('sets per-event alert TTL and seals original occurredAt while keeping gateway request time current', async () => {
    const key = await importRelayKey(await newRelaySeed())
    const hostId = await relayHostId(key.publicKey)
    const device = await currentPrimitives().generateKeyPair(false)
    const requests: string[] = []
    let allDone: () => void = () => {}
    const finished = new Promise<void>((resolve) => (allDone = resolve))
    const sendNow = 1_762_560_180_000
    const occurredAt = sendNow - 3 * 60_000

    const sender = new PushSender({
      url: URL,
      key,
      hostId,
      hostName: () => 'Studio',
      token: () => ACCESS_TOKEN,
      device: () => ({
        publicKey: Buffer.from(device.publicKey).toString('base64'),
        push: {
          target: { apns: { token: DEVICE_TOKEN, environment: 'sandbox' } },
          choices: DEFAULT_CHOICES,
        },
      }),
      unregistered: () => {},
      log: () => {},
      now: () => sendNow,
      fetch: async (_input, init) => {
        requests.push(init!.body as string)
        if (requests.length === 2) allDone()
        return Response.json({ ok: true }, { status: 200 })
      },
    })

    sender.send({
      deviceId: 'phone',
      subject: 's-turn',
      type: 'alert',
      event: { kind: 'turn-ended', sessionId: 's-turn' },
      title: 'Refactor',
      body: 'Done',
      occurredAt,
    })
    sender.send({
      deviceId: 'phone',
      subject: 's-perm',
      type: 'alert',
      event: { kind: 'permission', sessionId: 's-perm', requestId: 'r-1' },
      title: 'Approve',
      body: 'Wants to run test',
      occurredAt,
    })

    await finished
    sender.stop()

    const turnReq = parsePushRequest(requests[0]!)!
    const permReq = parsePushRequest(requests[1]!)!
    expect(turnReq.time).toBe(sendNow)
    expect(turnReq.push).toMatchObject({ type: 'alert', ttl: TURN_ALERT_TTL_S })
    expect(permReq.time).toBe(sendNow)
    expect(permReq.push).toMatchObject({ type: 'alert', ttl: IMPORTANT_ALERT_TTL_S })

    const openedTurn = await openPush(decodeSealed(turnReq.push.sealed)!, device)
    const contentTurn = JSON.parse(new TextDecoder().decode(openedTurn!.body)) as PushContent
    expect(contentTurn.at).toBe(occurredAt)
  })

  it('attaches per-state staleAfter bounds on Live Activity start and update pushes', async () => {
    const now = 1_762_560_000_000
    const startToken = 'b2'.repeat(32)
    const updateToken = 'c3'.repeat(32)
    const t = await setup([200, 200, 200, 200, 200], {
      target: {
        apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
        activity: { start: startToken, update: updateToken, version: LIVE_ACTIVITY_V2 },
      },
    })

    t.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'start',
      count: 1,
      sessionId: 's-1',
      title: 'Waiting',
      payload: { kind: 'waiting', count: 1, sessionId: 's-1', title: 'Waiting' },
    })
    await expect.poll(() => t.requests.length).toBe(1)

    t.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'update',
      count: 0,
      sessionId: 's-1',
      title: 'Error',
      payload: { kind: 'error', sessionId: 's-1', title: 'Error', body: 'boom' },
    })
    await expect.poll(() => t.requests.length).toBe(2)

    t.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'update',
      count: 0,
      sessionId: 's-1',
      title: 'Done',
      payload: { kind: 'turn-ended', sessionId: 's-1', title: 'Done' },
    })
    await expect.poll(() => t.requests.length).toBe(3)

    t.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'update',
      count: 0,
      sessionId: null,
      title: null,
      payload: { kind: 'limit', agentId: 'claude-code', resetsAt: now + 90_000 },
    })
    await expect.poll(() => t.requests.length).toBe(4)

    t.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'end',
      count: 0,
      sessionId: null,
      title: null,
    })
    await expect.poll(() => t.requests.length).toBe(5)
    t.sender.stop()

    expect(parsePushRequest(t.requests[0]!.body)?.push).toMatchObject({
      type: 'liveactivity',
      event: 'start',
      staleAfter: START_ACTIVITY_STALE_S,
    })
    expect(parsePushRequest(t.requests[1]!.body)?.push).toMatchObject({
      type: 'liveactivity',
      event: 'update',
      staleAfter: ERROR_ACTIVITY_STALE_S,
    })
    expect(parsePushRequest(t.requests[2]!.body)?.push).toMatchObject({
      type: 'liveactivity',
      event: 'update',
      staleAfter: ENDED_ACTIVITY_STALE_S,
    })
    expect(parsePushRequest(t.requests[3]!.body)?.push).toMatchObject({
      type: 'liveactivity',
      event: 'update',
    })
    expect(
      (parsePushRequest(t.requests[3]!.body)?.push as { staleAfter?: number })?.staleAfter,
    ).toBeLessThanOrEqual(LIMIT_ACTIVITY_STALE_S)
    expect(parsePushRequest(t.requests[4]!.body)?.push).not.toHaveProperty('staleAfter')
  })

  it('seals Live Activity payloads to dedicated activity.key when present while keeping alerts on device key', async () => {
    const dedicated = await currentPrimitives().generateKeyPair(false)
    const activityKey = encodeSealed(dedicated.publicKey)
    const startToken = 'b2'.repeat(32)
    const updateToken = 'c3'.repeat(32)
    const t = await setup([200, 200], {
      target: {
        apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
        activity: {
          start: startToken,
          update: updateToken,
          version: LIVE_ACTIVITY_V2,
          key: activityKey,
        },
      },
    })

    t.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'update',
      count: 1,
      sessionId: 's-1',
      title: 'Deploy check',
      payload: {
        kind: 'waiting',
        count: 1,
        sessionId: 's-1',
        title: 'Deploy check',
        body: 'Run pnpm test',
        requestId: 'req-1',
        actions: { allow: { optionId: 'allow', label: 'Allow' } },
      },
    })
    t.sender.send({
      deviceId: 'phone',
      subject: 's-1',
      type: 'alert',
      event: { kind: 'turn-ended', sessionId: 's-1' },
      title: 'Done',
      body: 'All good',
    })
    await expect.poll(() => t.requests.length).toBe(2)
    t.sender.stop()

    const activityPush = parsePushRequest(t.requests[0]!.body)!.push
    expect(activityPush.type).toBe('liveactivity')
    // Must decrypt with dedicated Live Activity key, NOT the main device key.
    expect(await openPush(decodeSealed(activityPush.sealed)!, t.device)).toBeNull()
    const openedActivity = await openPush(decodeSealed(activityPush.sealed)!, dedicated)
    expect(openedActivity).not.toBeNull()
    expect(JSON.parse(new TextDecoder().decode(openedActivity!.body))).toMatchObject({
      kind: 'waiting',
      requestId: 'req-1',
    })

    const alertPush = parsePushRequest(t.requests[1]!.body)!.push
    expect(alertPush.type).toBe('alert')
    // Regular alerts remain sealed to the device's main X25519 key.
    expect(await openPush(decodeSealed(alertPush.sealed)!, t.device)).not.toBeNull()
    expect(await openPush(decodeSealed(alertPush.sealed)!, dedicated)).toBeNull()
  })

  it('keeps requestId and the options of a question when a long body is cut, but no Allow', async () => {
    const updateToken = 'c3'.repeat(32)
    const t = await setup([200], {
      target: {
        apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
        activity: { update: updateToken, version: LIVE_ACTIVITY_V2 },
      },
    })
    // Long CJK body and options that would exceed MAX_SEALED in full form.
    const longBody =
      '请确认是否继续执行生产环境数据库迁移脚本并同步更新所有关联服务的配置文件：' +
      '配置内容明细'.repeat(120)
    const longOption = '推荐执行方案包含完整的回滚校验与灰度发布步骤以及自动健康检查'.repeat(6)

    t.sender.send({
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'update',
      count: 1,
      sessionId: 's-cjk',
      title: '生产迁移审批任务'.repeat(15),
      payload: {
        kind: 'waiting',
        count: 1,
        sessionId: 's-cjk',
        title: '生产迁移审批任务'.repeat(15),
        body: longBody,
        requestId: 'req-cjk-1',
        actionKind: 'question',
        actions: {
          allow: { optionId: 'allow-1', label: '允许一次执行该操作'.repeat(5) },
          deny: { optionId: 'deny-1', label: '拒绝此次执行'.repeat(5) },
        },
        quickOptions: {
          target: 'question',
          total: 3,
          questionCount: 1,
          multiSelect: false,
          items: [
            { id: '0', label: longOption, style: 'recommended' },
            { id: '1', label: longOption, style: 'normal' },
            { id: '2', label: longOption, style: 'normal' },
          ],
        },
      },
    })
    await expect.poll(() => t.requests.length).toBe(1)
    t.sender.stop()

    const req = parsePushRequest(t.requests[0]!.body)!
    expect(req.push.type).toBe('liveactivity')
    const opened = await openPush(decodeSealed(req.push.sealed)!, t.device)
    expect(opened).not.toBeNull()
    const content = JSON.parse(new TextDecoder().decode(opened!.body)) as PushContent
    expect(content).toMatchObject({
      kind: 'waiting',
      requestId: 'req-cjk-1',
      quickOptions: { target: 'question', total: 3 },
    })
    // What it would allow is not all there to read.
    expect(content).not.toHaveProperty('actions')
    expect((content as { quickOptions?: { items: unknown[] } }).quickOptions?.items).toHaveLength(3)
  })

  it('tells of background tasks only a phone app that knows them, with details off too', async () => {
    const send = async (version: number, details: boolean) => {
      const t = await setup([200], {
        target: {
          apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
          activity: { update: 'c3'.repeat(32), version },
        },
        choices: { ...DEFAULT_CHOICES, details },
      })
      t.sender.send({
        deviceId: 'phone',
        subject: 'activity',
        type: 'activity',
        action: 'update',
        count: 0,
        sessionId: 's-1',
        title: 'Build it',
        payload: {
          kind: 'turn-ended',
          sessionId: 's-1',
          title: 'Build it',
          body: 'Started the build',
          waitsOnBackground: true,
          backgroundTasks: 2,
        },
      })
      return t
    }
    const shown = await send(LIVE_ACTIVITY_V3, true)
    await shown.finished
    expect(await opened(shown, shown.requests[0]!.body)).toMatchObject({
      kind: 'turn-ended',
      title: 'Build it',
      body: 'Started the build',
      waitsOnBackground: true,
      backgroundTasks: 2,
    })
    expect(parsePushRequest(shown.requests[0]!.body)?.push).toMatchObject({
      staleAfter: ACTIVE_ACTIVITY_STALE_S,
    })

    const hidden = await send(LIVE_ACTIVITY_V3, false)
    await hidden.finished
    const content = await opened(hidden, hidden.requests[0]!.body)
    expect(content).toMatchObject({ redacted: true, waitsOnBackground: true, backgroundTasks: 2 })
    expect(content).not.toHaveProperty('title')
    expect(content).not.toHaveProperty('body')

    const older = await send(LIVE_ACTIVITY_V2, true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(older.requests).toEqual([])
    for (const t of [shown, hidden, older]) t.sender.stop()
  })

  it('sends the answers that allow a request only with its whole text', async () => {
    const quickOptions = {
      target: 'permission' as const,
      total: 3,
      questionCount: 1,
      multiSelect: false,
      items: [{ id: 'allow', label: 'Allow', style: 'allow' as const }],
    }
    const actions = { allow: { optionId: 'allow', label: 'Allow' } }
    const sent = async (body: string) => {
      const t = await setup([200])
      t.sender.send({
        deviceId: 'phone',
        subject: 's1',
        type: 'alert',
        title: 'Build',
        body,
        event: { kind: 'permission', sessionId: 's1', requestId: 'r1', actions, quickOptions },
      })
      await t.finished
      return opened(t, t.requests[0]!.body)
    }
    expect(await sent('Wants to run ls')).toMatchObject({ requestId: 'r1', actions, quickOptions })
    const cut = await sent(`Wants to run ${'x'.repeat(500)}`)
    expect(cut).toMatchObject({ requestId: 'r1' })
    expect(cut).not.toHaveProperty('actions')
    expect(cut).not.toHaveProperty('quickOptions')
  })

  it('sends what a text is made of beside it, and leaves that out before any of the text', async () => {
    const actions = { allow: { optionId: 'allow', label: 'Allow' } }
    const sent = async (
      event: Extract<PushJob, { type: 'alert' }>['event'],
      body: string,
      details = true,
    ) => {
      const t = await setup([200], { choices: { ...DEFAULT_CHOICES, details } })
      t.sender.send({
        deviceId: 'phone',
        subject: 's1',
        type: 'alert',
        title: 'Build',
        body,
        event,
      })
      await t.finished
      return opened(t, t.requests[0]!.body)
    }
    const asks = (command: string) => ({
      kind: 'permission' as const,
      sessionId: 's1',
      requestId: 'r1',
      actions,
      parts: { kind: 'run' as const, command },
    })
    expect(await sent(asks('ls'), 'Wants to run ls')).toMatchObject({
      body: 'Wants to run ls',
      actions,
      parts: { kind: 'run', command: 'ls' },
    })
    expect(await sent(asks('ls'), 'Wants to run ls', false)).not.toHaveProperty('parts')

    // Three bytes a character: the text fits once, not twice.
    const long = '\u4e2d'.repeat(380)
    const asked = await sent(asks(long), `Wants to run ${long}`)
    expect(asked).toMatchObject({ body: `Wants to run ${long}`, actions })
    expect(asked).not.toHaveProperty('parts')

    const ended = await sent(
      {
        kind: 'turn-ended',
        sessionId: 's1',
        parts: { kind: 'turn-ended', session: 'Build', done: true, reply: long, changedFiles: 2 },
      },
      `${long} 2 files changed.`,
    )
    expect(ended).toMatchObject({ body: `${long} 2 files changed.` })
    expect(ended).toHaveProperty('parts', {
      kind: 'turn-ended',
      session: 'Build',
      done: true,
      changedFiles: 2,
    })
  })

  it('leaves what a request is made of out of a Live Activity before it cuts the text', async () => {
    const sent = async (command: string) => {
      const t = await setup([200], {
        target: {
          apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
          activity: { update: 'c3'.repeat(32), version: LIVE_ACTIVITY_V2 },
        },
      })
      t.sender.send({
        deviceId: 'phone',
        subject: 'activity',
        type: 'activity',
        action: 'update',
        count: 1,
        sessionId: 's1',
        title: 'Build',
        payload: {
          kind: 'waiting',
          count: 1,
          sessionId: 's1',
          title: 'Build',
          body: `Wants to run ${command}`,
          parts: { kind: 'run', command },
        },
      })
      await t.finished
      return opened(t, t.requests[0]!.body)
    }
    expect(await sent('ls')).toMatchObject({ parts: { kind: 'run', command: 'ls' } })
    const long = '\u4e2d'.repeat(380)
    const cut = await sent(long)
    expect(cut).toMatchObject({ body: `Wants to run ${long}` })
    expect(cut).not.toHaveProperty('parts')
  })

  it('redacts followed cards when details are off so titles, lines, project names, Bot names, and paths never appear', async () => {
    const followToken = 'f1'.repeat(32)
    const t = await setup([200], {
      target: {
        apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
        activity: {
          version: LIVE_ACTIVITY_V4,
          follows: [{ token: followToken, subject: { kind: 'project', path: '/secret/acme-app' } }],
        },
      },
      choices: { ...DEFAULT_CHOICES, details: false },
    })
    t.sender.send({
      deviceId: 'phone',
      subject: 'follow:project:/secret/acme-app',
      type: 'follow',
      action: 'update',
      token: followToken,
      follow: { kind: 'project', path: '/secret/acme-app' },
      payload: {
        phase: 'working',
        count: 2,
        line: 'Secret title for AcmeBot',
        since: 1_762_560_000_000,
        lines: [
          {
            id: 's-1',
            title: 'Deploy Acme Secret',
            detail: 'acme-app',
            agentId: 'claude-code',
            botId: 'bot-acme',
            done: 1,
            total: 3,
            waits: false,
          },
        ],
        done: 1,
        total: 3,
        files: 4,
        pullRequest: 99,
      },
    })
    await t.finished
    t.sender.stop()

    const req = parsePushRequest(t.requests[0]!.body)!
    expect(req.token).toBe(followToken)
    expect(req.push).toMatchObject({
      type: 'liveactivity',
      event: 'update',
      staleAfter: ACTIVE_ACTIVITY_STALE_S,
    })
    const openedBytes = (await openPush(decodeSealed(req.push.sealed)!, t.device))!.body
    const rawJson = new TextDecoder().decode(openedBytes)
    expect(rawJson).not.toContain('Secret')
    expect(rawJson).not.toContain('acme-app')
    expect(rawJson).not.toContain('AcmeBot')
    expect(rawJson).not.toContain('/secret/')
    expect(JSON.parse(rawJson)).toMatchObject({
      kind: 'follow',
      phase: 'working',
      count: 2,
      redacted: true,
    })
    const content = JSON.parse(rawJson) as Record<string, unknown>
    expect(content).not.toHaveProperty('line')
    expect(content).not.toHaveProperty('lines')
    expect(content).not.toHaveProperty('pullRequest')
  })

  it('compresses followed cards under MAX_SEALED by dropping lines first, then trimming text, always keeping phase and count', async () => {
    const followToken = 'f2'.repeat(32)
    const subject = { kind: 'bot' as const, botId: 'bot-dev' }
    const sendFollow = async (
      hostName: string,
      payload: NonNullable<Extract<PushJob, { type: 'follow' }>['payload']>,
    ) => {
      const key = await importRelayKey(await newRelaySeed())
      const hostId = await relayHostId(key.publicKey)
      const device = await currentPrimitives().generateKeyPair(false)
      const requests: string[] = []
      let done!: () => void
      const finished = new Promise<void>((resolve) => {
        done = resolve
      })
      const sender = new PushSender({
        url: URL,
        key,
        hostId,
        hostName: () => hostName,
        token: () => ACCESS_TOKEN,
        device: () => ({
          publicKey: Buffer.from(device.publicKey).toString('base64'),
          push: {
            target: {
              apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
              activity: {
                version: LIVE_ACTIVITY_V4,
                follows: [{ token: followToken, subject }],
              },
            },
            choices: DEFAULT_CHOICES,
          },
        }),
        unregistered: () => {},
        log: () => {},
        fetch: (async (_url, init) => {
          requests.push(String(init?.body ?? ''))
          done()
          return new Response(null, { status: 200 })
        }) as typeof fetch,
      })
      sender.send({
        deviceId: 'phone',
        subject: 'follow:bot:bot-dev',
        type: 'follow',
        action: 'update',
        token: followToken,
        follow: subject,
        payload,
      })
      await finished
      sender.stop()
      const req = parsePushRequest(requests[0]!)!
      expect(req.push.sealed.length).toBeLessThanOrEqual(MAX_SEALED)
      const dec = (await openPush(decodeSealed(req.push.sealed)!, device))!
      return JSON.parse(new TextDecoder().decode(dec.body)) as PushContent
    }

    // Tier 1: huge CJK rows push tier 0 over MAX_SEALED -> drops `lines` first, keeps full `line`.
    const cjk = '\u4e2d'.repeat(80)
    const droppedLines = await sendFollow('H'.repeat(1100), {
      phase: 'working',
      count: 3,
      line: 'Keep this summary line intact',
      lines: [
        { id: 's-1', title: cjk, detail: cjk, agentId: 'claude-code', waits: false },
        { id: 's-2', title: cjk, detail: cjk, agentId: 'codex', waits: true },
        { id: 's-3', title: cjk, detail: cjk, agentId: 'codex', waits: false },
      ],
    })
    expect(droppedLines).toMatchObject({
      kind: 'follow',
      phase: 'working',
      count: 3,
      line: 'Keep this summary line intact',
    })
    expect(droppedLines).not.toHaveProperty('lines')

    // Tier 2/3/4: huge hostName + long CJK line -> trims or drops `line`, always preserves phase & count.
    const trimmed = await sendFollow('H'.repeat(1850), {
      phase: 'needsYou',
      count: 2,
      line: '\u4e2d'.repeat(160),
    })
    expect(trimmed).toMatchObject({ kind: 'follow', phase: 'needsYou', count: 2 })
  })

  it('sends grouped running rows only to v4 devices with details on, drops rows before text under MAX_SEALED, and keeps v3 unchanged', async () => {
    const sendRunning = async (
      version: number,
      details: boolean,
      body = 'Running checks',
      rows = [
        { kind: 'bot' as const, id: 'bot-dev', name: 'Dev', count: 2, agentId: 'claude-code' },
        { kind: 'project' as const, id: '/work/kettu', name: 'Kettu', count: 1, agentId: 'codex' },
      ],
    ) => {
      const t = await setup([200], {
        target: {
          apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
          activity: { update: 'c3'.repeat(32), version },
        },
        choices: { ...DEFAULT_CHOICES, details },
      })
      t.sender.send({
        deviceId: 'phone',
        subject: 'activity',
        type: 'activity',
        action: 'update',
        count: 0,
        sessionId: 's-1',
        title: 'Build app',
        payload: {
          kind: 'running',
          sessionId: 's-1',
          title: 'Build app',
          body,
          agentId: 'claude-code',
          turnStartedAt: 1_762_560_000_000,
          runningCount: 3,
          project: 'Kettu',
          rows,
          rowCount: rows.length,
        },
      })
      await t.finished
      t.sender.stop()
      return opened(t, t.requests[0]!.body)
    }

    const v4Shown = await sendRunning(LIVE_ACTIVITY_V4, true)
    expect(v4Shown).toMatchObject({
      kind: 'running',
      runningCount: 3,
      rowCount: 2,
      rows: [
        { kind: 'bot', id: 'bot-dev', name: 'Dev', count: 2, agentId: 'claude-code' },
        { kind: 'project', id: '/work/kettu', name: 'Kettu', count: 1, agentId: 'codex' },
      ],
    })

    const v4Hidden = await sendRunning(LIVE_ACTIVITY_V4, false)
    expect(v4Hidden).not.toHaveProperty('rows')
    expect(v4Hidden).not.toHaveProperty('rowCount')

    // v3 must not receive rows or rowCount even if present on the job.
    const v3Shown = await sendRunning(LIVE_ACTIVITY_V3, true)
    expect(v3Shown).not.toHaveProperty('rows')
    expect(v3Shown).not.toHaveProperty('rowCount')
    expect(v3Shown).toMatchObject({ kind: 'running', runningCount: 3, project: 'Kettu' })

    // When oversized with CJK body + large rows, v4 drops rows first before trimming body text.
    const longCjk = '\u4e2d'.repeat(390)
    const bigPath = `/work/${'a'.repeat(400)}`
    const bigRows = [
      {
        kind: 'project' as const,
        id: `${bigPath}/1`,
        name: '\u4e2d'.repeat(60),
        count: 2,
        agentId: 'claude-code',
      },
      {
        kind: 'project' as const,
        id: `${bigPath}/2`,
        name: '\u4e2d'.repeat(60),
        count: 1,
        agentId: 'codex',
      },
      {
        kind: 'project' as const,
        id: `${bigPath}/3`,
        name: '\u4e2d'.repeat(60),
        count: 1,
        agentId: 'codex',
      },
    ]
    const v4Tight = await sendRunning(LIVE_ACTIVITY_V4, true, longCjk, bigRows)
    expect(v4Tight).toMatchObject({ kind: 'running', body: longCjk, runningCount: 3 })
    expect(v4Tight).not.toHaveProperty('rows')
  })

  it('seals followed pushes to dedicated activity.key and never logs tokens, titles, or paths', async () => {
    const dedicated = await currentPrimitives().generateKeyPair(false)
    const followToken = 'f9'.repeat(32)
    const t = await setup([410], {
      target: {
        apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
        activity: {
          version: LIVE_ACTIVITY_V4,
          key: encodeSealed(dedicated.publicKey),
          follows: [{ token: followToken, subject: { kind: 'project', path: '/private/vault' } }],
        },
      },
    })
    t.sender.send({
      deviceId: 'phone',
      subject: 'follow:project:/private/vault',
      type: 'follow',
      action: 'update',
      token: followToken,
      follow: { kind: 'project', path: '/private/vault' },
      payload: { phase: 'working', count: 1, line: 'Top Secret Title' },
    })
    await t.finished
    await expect
      .poll(() => t.unregistered)
      .toEqual([{ deviceId: 'phone', token: 'activity-follow', value: followToken }])
    t.sender.stop()
    const req = parsePushRequest(t.requests[0]!.body)!
    expect(await openPush(decodeSealed(req.push.sealed)!, t.device)).toBeNull()
    const dec = (await openPush(decodeSealed(req.push.sealed)!, dedicated))!
    expect(JSON.parse(new TextDecoder().decode(dec.body))).toMatchObject({
      kind: 'follow',
      phase: 'working',
      count: 1,
    })
    const logged = t.logs.join('\n')
    expect(logged).not.toContain(followToken)
    expect(logged).not.toContain('/private/vault')
    expect(logged).not.toContain('Top Secret Title')
  })

  it('defers end pushes without an access token, replays once on recovery, enforces TTL and count caps, cancels on sign-out or resumed work, and never logs tokens', async () => {
    const key = await importRelayKey(await newRelaySeed())
    const hostId = await relayHostId(key.publicKey)
    const device = await currentPrimitives().generateKeyPair(false)
    const updateToken = 'c3'.repeat(32)
    const followToken = 'f3'.repeat(32)

    let currentNow = 1_762_560_000_000
    let accessToken: string | null = null
    let signedOut = false
    const logs: string[] = []
    const requests: { token: string; event: string; auth: string | null }[] = []
    const queuedDeferred: { type: string; token: string }[] = []
    const droppedDeferred: { type: string; token: string; reason: DeferredEndDropReason }[] = []

    const makePushFor = (extraFollows: { token: string; id: string }[] = []): DevicePush => ({
      target: {
        apns: { token: DEVICE_TOKEN, environment: 'sandbox' },
        activity: {
          update: updateToken,
          version: LIVE_ACTIVITY_V4,
          follows: [
            { token: followToken, subject: { kind: 'session', sessionId: 's-1' } },
            ...extraFollows.map((f) => ({
              token: f.token,
              subject: { kind: 'session' as const, sessionId: f.id },
            })),
          ],
        },
      },
      choices: DEFAULT_CHOICES,
    })

    let devicePush = makePushFor()
    const sender = new PushSender({
      url: URL,
      key,
      hostId,
      hostName: () => 'Studio',
      token: () => accessToken,
      signedOut: () => signedOut,
      device: (id) =>
        id === 'phone'
          ? { publicKey: Buffer.from(device.publicKey).toString('base64'), push: devicePush }
          : null,
      unregistered: () => {},
      deferredEndQueued: (job, tokenValue) =>
        queuedDeferred.push({ type: job.type, token: tokenValue }),
      deferredEndDropped: (job, tokenValue, reason) =>
        droppedDeferred.push({ type: job.type, token: tokenValue, reason }),
      log: (level, message) => logs.push(`${level}: ${message}`),
      now: () => currentNow,
      fetch: (async (_url, init) => {
        const parsed = parsePushRequest(String(init?.body ?? ''))!
        const event = parsed.push.type === 'liveactivity' ? parsed.push.event : parsed.push.type
        const headers = new Headers(init?.headers)
        requests.push({ token: parsed.token, event, auth: headers.get('authorization') })
        return new Response(null, { status: 200 })
      }) as typeof fetch,
    })

    const activityEndJob: PushJob = {
      deviceId: 'phone',
      subject: 'activity',
      type: 'activity',
      action: 'end',
      count: 0,
      sessionId: null,
      title: null,
    }
    const followEndJob: PushJob = {
      deviceId: 'phone',
      subject: 'follow:session:s-1',
      type: 'follow',
      action: 'end',
      token: followToken,
      follow: { kind: 'session', sessionId: 's-1' },
      endPhase: 'done',
    }
    const alertJob: PushJob = {
      deviceId: 'phone',
      subject: 's-1',
      type: 'alert',
      event: { kind: 'turn-ended', sessionId: 's-1' },
      title: 'Done',
      body: 'Ready',
    }

    // 1. Missing token: alert returns 'no-token', ends return 'deferred' and deduplicate without resetting TTL.
    expect(sender.send(alertJob)).toBe('no-token')
    expect(sender.send(activityEndJob)).toBe('deferred')
    expect(sender.send(followEndJob)).toBe('deferred')
    currentNow += 60_000
    expect(sender.send(followEndJob)).toBe('deferred')
    expect(requests).toEqual([])

    // 2. Token recovers -> each deferred end replays ONCE; calling tokenChanged again sends nothing.
    accessToken = 'recovered-access-token'
    sender.tokenChanged()
    await expect.poll(() => requests.length).toBe(2)
    expect(requests).toEqual([
      { token: updateToken, event: 'end', auth: 'Bearer recovered-access-token' },
      { token: followToken, event: 'end', auth: 'Bearer recovered-access-token' },
    ])
    expect(queuedDeferred).toEqual([
      { type: 'activity', token: updateToken },
      { type: 'follow', token: followToken },
    ])
    sender.tokenChanged()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(requests).toHaveLength(2)

    // 3. Resuming active work (`update`) while token is missing cancels the deferred `end`.
    accessToken = null
    expect(sender.send(followEndJob)).toBe('deferred')
    expect(
      sender.send({
        deviceId: 'phone',
        subject: 'follow:session:s-1',
        type: 'follow',
        action: 'update',
        token: followToken,
        follow: { kind: 'session', sessionId: 's-1' },
        payload: { phase: 'working', count: 1 },
      }),
    ).toBe('no-token')
    accessToken = 'recovered-token-2'
    sender.tokenChanged()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(requests).toHaveLength(2)

    // 4. TTL expiration clears deferred end so later token recovery sends nothing.
    accessToken = null
    expect(sender.send(activityEndJob)).toBe('deferred')
    currentNow += DEFERRED_END_TTL_MS + 1_000
    accessToken = 'recovered-token-3'
    sender.tokenChanged()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(requests).toHaveLength(2)
    expect(droppedDeferred).toContainEqual({
      type: 'activity',
      token: updateToken,
      reason: 'expired',
    })

    // 5. Explicit sign-out drops deferred ends and refuses deferring new ones.
    accessToken = null
    expect(sender.send(followEndJob)).toBe('deferred')
    signedOut = true
    sender.accountChanged()
    expect(droppedDeferred).toContainEqual({
      type: 'follow',
      token: followToken,
      reason: 'signed-out',
    })
    expect(sender.send(activityEndJob)).toBe('signed-out')
    signedOut = false
    accessToken = 'new-account-token'
    sender.tokenChanged()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(requests).toHaveLength(2)

    // 6. Count cap evicts oldest deferred ends beyond MAX_DEFERRED_ENDS.
    accessToken = null
    const extraFollows = Array.from({ length: MAX_DEFERRED_ENDS + 2 }, (_, idx) => ({
      token: idx.toString(16).padStart(64, 'e'),
      id: `s-cap-${idx}`,
    }))
    devicePush = makePushFor(extraFollows)
    const droppedBeforeCap = droppedDeferred.length
    for (const item of extraFollows) {
      expect(
        sender.send({
          deviceId: 'phone',
          subject: `follow:session:${item.id}`,
          type: 'follow',
          action: 'end',
          token: item.token,
          follow: { kind: 'session', sessionId: item.id },
          endPhase: 'done',
        }),
      ).toBe('deferred')
    }
    const evicted = droppedDeferred.slice(droppedBeforeCap)
    expect(evicted).toEqual([
      { type: 'follow', token: extraFollows[0]!.token, reason: 'evicted' },
      { type: 'follow', token: extraFollows[1]!.token, reason: 'evicted' },
    ])

    // 7. Logs never contain any access, device, activity, or follow tokens.
    const logged = logs.join('\n')
    expect(logged).not.toContain('recovered-access-token')
    expect(logged).not.toContain(updateToken)
    expect(logged).not.toContain(followToken)
    expect(logged).not.toContain(DEVICE_TOKEN)

    sender.stop()
  })
})
