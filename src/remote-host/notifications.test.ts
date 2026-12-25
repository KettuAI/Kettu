import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { HostActivitySnapshot } from '@shared/host-control'
import { currentPrimitives } from '@shared/remote/primitives'
import {
  LIVE_ACTIVITY_V2,
  LIVE_ACTIVITY_V4,
  decodeSealed,
  openPush,
  parsePushRequest,
  type PushContent,
} from '@shared/remote/push'
import { importRelayKey, newRelaySeed, relayHostId } from '@shared/remote/relay'
import { DeviceStore } from './devices'
import { DeviceNotifications } from './notifications'
import { FOLLOW_DONE_END_MS } from './notifier'
import { DEFERRED_END_TTL_MS } from './push-sender'

const APNS_TOKEN = 'a1'.repeat(32)
const START_TOKEN = 'b2'.repeat(32)
const OLD_UPDATE_TOKEN = 'c3'.repeat(32)
const NEW_UPDATE_TOKEN = 'd4'.repeat(32)

const EMPTY_ACTIVITY: HostActivitySnapshot = {
  running: [],
  error: [],
  ended: [],
  limit: null,
  waitingMeta: {},
}

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

async function setup(fetchImpl: typeof fetch) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kettu-notif-'))
  dirs.push(dir)
  const devices = await DeviceStore.load(dir, () => {})
  const hostKey = await importRelayKey(await newRelaySeed())
  const hostId = await relayHostId(hostKey.publicKey)
  const deviceKey = await currentPrimitives().generateKeyPair(false)
  const paired = (await devices.add({
    publicKey: Buffer.from(deviceKey.publicKey).toString('base64'),
    name: 'iPhone',
    kind: 'ios',
    platform: 'ios',
    model: 'iPhone 17 Pro',
  }))!
  const notifications = new DeviceNotifications({
    devices,
    key: hostKey,
    hostId,
    url: 'https://push.example.test',
    hostName: () => 'Studio',
    token: () => 'access-token',
    showing: () => false,
    foreground: () => false,
    tell: () => {},
    storeKey: crypto.randomBytes(32),
    log: () => {},
    fetch: fetchImpl,
    mergeMs: 5,
    retry: { firstMs: 5, maxMs: 10, attempts: 2 },
  })
  return { dir, devices, paired, deviceKey, notifications }
}

async function decodeActivity(
  body: string,
  deviceKey: Awaited<ReturnType<ReturnType<typeof currentPrimitives>['generateKeyPair']>>,
) {
  const parsed = parsePushRequest(body)!
  const envelope = decodeSealed(parsed.push.sealed)!
  const opened = (await openPush(envelope, deviceKey))!
  const content = JSON.parse(new TextDecoder().decode(opened.body)) as PushContent
  return { parsed, content }
}

describe('DeviceNotifications Live Activity compatibility and lifecycle races', () => {
  it('preserves activity.version across end cleanup and delivers end before subsequent start without aborting', async () => {
    const delivered: { token: string; event: string; kind: string; aborted: boolean }[] = []
    let releaseEnd: () => void = () => {}
    const endGate = new Promise<void>((resolve) => {
      releaseEnd = resolve
    })
    let endStarted: () => void = () => {}
    const waitEndStarted = new Promise<void>((resolve) => {
      endStarted = resolve
    })
    let startSent: () => void = () => {}
    const waitStartSent = new Promise<void>((resolve) => {
      startSent = resolve
    })

    let env: Awaited<ReturnType<typeof setup>> | null = null
    env = await setup(async (_input, init) => {
      const { parsed, content } = await decodeActivity(init!.body as string, env!.deviceKey)
      const event = parsed.push.type === 'liveactivity' ? parsed.push.event : parsed.push.type
      if (event === 'end') {
        endStarted()
        await endGate
        delivered.push({
          token: parsed.token,
          event,
          kind: content.kind,
          aborted: init!.signal!.aborted,
        })
        return Response.json({ ok: true }, { status: 200 })
      }
      delivered.push({
        token: parsed.token,
        event,
        kind: content.kind,
        aborted: init!.signal!.aborted,
      })
      startSent()
      return Response.json({ ok: true }, { status: 200 })
    })

    const state = await env.notifications.update(env.paired.id, {
      target: {
        apns: { token: APNS_TOKEN, environment: 'production' },
        activity: { start: START_TOKEN, update: OLD_UPDATE_TOKEN, version: LIVE_ACTIVITY_V2 },
      },
      choices: { onlyAway: false },
    })
    expect(state).toMatchObject({
      target: {
        apns: true,
        activityStart: true,
        activityUpdate: true,
        activityVersion: LIVE_ACTIVITY_V2,
      },
    })

    // Empty activity ends the existing Live Activity and clears only the spent update token.
    env.notifications.setActivity(EMPTY_ACTIVITY)
    await waitEndStarted

    // While `end` is still in flight to the gateway, `version` must remain intact.
    expect(env.devices.push(env.paired.id)?.target?.activity).toEqual({
      start: START_TOKEN,
      version: LIVE_ACTIVITY_V2,
    })

    // A new waiting permission request arrives while `end` is still in flight.
    env.notifications.setWaiting({ 's-next': ['req-1'] })
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(delivered).toEqual([])

    releaseEnd()
    await waitStartSent
    env.notifications.stop()

    expect(delivered).toEqual([
      { token: OLD_UPDATE_TOKEN, event: 'end', kind: 'waiting', aborted: false },
      { token: START_TOKEN, event: 'start', kind: 'waiting', aborted: false },
    ])
  })

  it('never sends running push-to-start to legacy iOS devices and still sends waiting and end', async () => {
    const delivered: { token: string; event: string; content: PushContent }[] = []
    let env: Awaited<ReturnType<typeof setup>> | null = null
    env = await setup(async (_input, init) => {
      const { parsed, content } = await decodeActivity(init!.body as string, env!.deviceKey)
      const event = parsed.push.type === 'liveactivity' ? parsed.push.event : parsed.push.type
      delivered.push({ token: parsed.token, event, content })
      return Response.json({ ok: true }, { status: 200 })
    })

    const state = await env.notifications.update(env.paired.id, {
      target: {
        apns: { token: APNS_TOKEN, environment: 'production' },
        activity: { start: START_TOKEN },
      },
      choices: { onlyAway: false },
    })
    expect(state).toMatchObject({
      target: { apns: true, activityStart: true, activityUpdate: false },
    })
    expect((state as { target: Record<string, unknown> }).target).not.toHaveProperty(
      'activityVersion',
    )

    // Running session sends zero activity pushes to a legacy device.
    env.notifications.setActivity({
      ...EMPTY_ACTIVITY,
      running: [
        {
          sessionId: 's-run',
          agentId: 'codex',
          title: 'Background build',
          turnStartedAt: Date.now(),
          parentId: null,
        },
      ],
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(delivered).toEqual([])

    // Waiting permission request sends a legacy-compatible waiting start with count.
    env.notifications.setWaiting({ 's-run': ['req-1'] })
    await expect.poll(() => delivered.length).toBe(1)
    expect(delivered[0]).toMatchObject({
      token: START_TOKEN,
      event: 'start',
      content: { kind: 'waiting', count: 1, sessionId: 's-run' },
    })

    // Device reports its update token; clearing waiting ends the activity even while still running.
    await env.notifications.update(env.paired.id, {
      target: {
        apns: { token: APNS_TOKEN, environment: 'production' },
        activity: { start: START_TOKEN, update: OLD_UPDATE_TOKEN },
      },
    })
    env.notifications.setWaiting({})
    await expect.poll(() => delivered.length).toBe(2)
    expect(delivered[1]).toMatchObject({
      token: OLD_UPDATE_TOKEN,
      event: 'end',
      content: { kind: 'waiting', count: 0 },
    })
    env.notifications.stop()
  })

  it('ignores a stale 410 unregistered response for an older activity update token', async () => {
    let releaseEnd: () => void = () => {}
    const endGate = new Promise<void>((resolve) => {
      releaseEnd = resolve
    })
    let endStarted: () => void = () => {}
    const waitEndStarted = new Promise<void>((resolve) => {
      endStarted = resolve
    })

    const seenTokens: string[] = []
    const env = await setup(async (_input, init) => {
      const parsed = parsePushRequest(init!.body as string)!
      seenTokens.push(parsed.token)
      if (parsed.token === OLD_UPDATE_TOKEN) {
        endStarted()
        await endGate
        return Response.json({ error: 'unregistered' }, { status: 410 })
      }
      return Response.json({ ok: true }, { status: 200 })
    })

    await env.notifications.update(env.paired.id, {
      target: {
        apns: { token: APNS_TOKEN, environment: 'production' },
        activity: { start: START_TOKEN, update: OLD_UPDATE_TOKEN, version: LIVE_ACTIVITY_V2 },
      },
      choices: { onlyAway: false },
    })

    // Trigger `end` for OLD_UPDATE_TOKEN.
    env.notifications.setActivity(EMPTY_ACTIVITY)
    await waitEndStarted

    // While the old `end` is still in flight, a new session starts and the device reports a new update token.
    env.notifications.setActivity({
      ...EMPTY_ACTIVITY,
      running: [
        {
          sessionId: 's-new',
          agentId: 'claude-code',
          title: 'Active session',
          turnStartedAt: Date.now(),
          parentId: null,
        },
      ],
    })
    await env.notifications.update(env.paired.id, {
      target: {
        apns: { token: APNS_TOKEN, environment: 'production' },
        activity: { start: START_TOKEN, update: NEW_UPDATE_TOKEN, version: LIVE_ACTIVITY_V2 },
      },
    })

    releaseEnd()
    await expect.poll(() => seenTokens).toContain(NEW_UPDATE_TOKEN)
    await new Promise((resolve) => setTimeout(resolve, 25))

    // The stale 410 for OLD_UPDATE_TOKEN must not wipe NEW_UPDATE_TOKEN.
    expect(env.devices.push(env.paired.id)?.target?.activity).toEqual({
      start: START_TOKEN,
      update: NEW_UPDATE_TOKEN,
      version: LIVE_ACTIVITY_V2,
    })
    env.notifications.stop()
  })

  it('reports activityFollows count, replaces follows wholesale, and drops only an unregistered follow token', async () => {
    const follow1 = '11'.repeat(32)
    const follow2 = '22'.repeat(32)
    const seen: { token: string; event: string; content: PushContent }[] = []
    let env: Awaited<ReturnType<typeof setup>> | null = null
    env = await setup(async (_input, init) => {
      const { parsed, content } = await decodeActivity(init!.body as string, env!.deviceKey)
      const event = parsed.push.type === 'liveactivity' ? parsed.push.event : parsed.push.type
      seen.push({ token: parsed.token, event, content })
      if (parsed.token === follow1) {
        return Response.json({ error: 'unregistered' }, { status: 410 })
      }
      return Response.json({ ok: true }, { status: 200 })
    })

    const s1 = await env.notifications.update(env.paired.id, {
      target: {
        apns: { token: APNS_TOKEN, environment: 'production' },
        activity: {
          start: START_TOKEN,
          update: OLD_UPDATE_TOKEN,
          version: LIVE_ACTIVITY_V4,
          follows: [
            { token: follow1, subject: { kind: 'session', sessionId: 's-1' } },
            { token: follow2, subject: { kind: 'session', sessionId: 's-2' } },
          ],
        },
      },
      choices: { onlyAway: false },
    })
    expect(s1).toMatchObject({ target: { activityFollows: 2 } })

    env.notifications.setActivity({
      ...EMPTY_ACTIVITY,
      running: [
        {
          sessionId: 's-1',
          agentId: 'claude-code',
          title: 'One',
          turnStartedAt: Date.now(),
          parentId: null,
        },
        {
          sessionId: 's-2',
          agentId: 'codex',
          title: 'Two',
          turnStartedAt: Date.now(),
          parentId: null,
        },
      ],
      follow: { bySession: {}, sessions: ['s-1', 's-2'] },
    })
    await expect.poll(() => seen.some((entry) => entry.token === follow2)).toBe(true)
    await expect
      .poll(() => env!.devices.push(env!.paired.id)?.target?.activity?.follows?.length)
      .toBe(1)

    // 410 on follow1 dropped ONLY follow1; apns, start, update, and follow2 remain untouched.
    expect(env.devices.push(env.paired.id)?.target).toEqual({
      apns: { token: APNS_TOKEN, environment: 'production' },
      activity: {
        start: START_TOKEN,
        update: OLD_UPDATE_TOKEN,
        version: LIVE_ACTIVITY_V4,
        follows: [{ token: follow2, subject: { kind: 'session', sessionId: 's-2' } }],
      },
    })
    expect(env.notifications.state(env.paired.id).target.activityFollows).toBe(1)

    // Sending a target without `follows` replaces the list with empty (0 follows).
    const cleared = await env.notifications.update(env.paired.id, {
      target: {
        apns: { token: APNS_TOKEN, environment: 'production' },
        activity: { start: START_TOKEN, update: OLD_UPDATE_TOKEN, version: LIVE_ACTIVITY_V4 },
      },
    })
    expect(cleared).toMatchObject({ target: { activityFollows: 0 } })
    env.notifications.stop()
  })

  it('persists follow post-completion end deadlines across host/daemon restart and still sends end', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kettu-notif-restart-'))
    dirs.push(dir)
    const hostKey = await importRelayKey(await newRelaySeed())
    const hostId = await relayHostId(hostKey.publicKey)
    const deviceKey = await currentPrimitives().generateKeyPair(false)
    const storeKey = crypto.randomBytes(32)
    const followToken = '55'.repeat(32)

    let currentNow = 1_762_560_000_000
    const delivered: { token: string; event: string; content: PushContent }[] = []
    const fetchImpl: typeof fetch = async (_input, init) => {
      const { parsed, content } = await decodeActivity(init!.body as string, deviceKey)
      const event = parsed.push.type === 'liveactivity' ? parsed.push.event : parsed.push.type
      delivered.push({ token: parsed.token, event, content })
      return Response.json({ ok: true }, { status: 200 })
    }

    // Instance 1: device follows s-restart, session works, then finishes (`done`).
    const devices1 = await DeviceStore.load(
      dir,
      () => {},
      () => currentNow,
    )
    const paired = (await devices1.add({
      publicKey: Buffer.from(deviceKey.publicKey).toString('base64'),
      name: 'iPhone',
      kind: 'ios',
      platform: 'ios',
      model: 'iPhone 17 Pro',
    }))!
    const notifications1 = new DeviceNotifications({
      devices: devices1,
      key: hostKey,
      hostId,
      url: 'https://push.example.test',
      hostName: () => 'Studio',
      token: () => 'access-token',
      showing: () => false,
      foreground: () => false,
      tell: () => {},
      storeKey,
      log: () => {},
      fetch: fetchImpl,
      now: () => currentNow,
      mergeMs: 5,
      retry: { firstMs: 5, maxMs: 10, attempts: 2 },
    })

    await notifications1.update(paired.id, {
      target: {
        apns: { token: APNS_TOKEN, environment: 'production' },
        activity: {
          version: LIVE_ACTIVITY_V4,
          follows: [{ token: followToken, subject: { kind: 'session', sessionId: 's-restart' } }],
        },
      },
      choices: { onlyAway: false },
    })

    notifications1.setActivity({
      ...EMPTY_ACTIVITY,
      running: [
        {
          sessionId: 's-restart',
          agentId: 'claude-code',
          title: 'Migrate',
          turnStartedAt: currentNow,
          parentId: null,
        },
      ],
      follow: { bySession: {}, sessions: ['s-restart'] },
    })
    await expect.poll(() => delivered.length).toBe(1)
    expect(delivered[0]).toMatchObject({
      token: followToken,
      event: 'update',
      content: { kind: 'follow', phase: 'working', count: 1 },
    })

    // Session completes -> host sends `done` and persists `followEnds` to devices.json.
    currentNow += 30_000
    notifications1.setActivity({
      ...EMPTY_ACTIVITY,
      ended: [
        {
          sessionId: 's-restart',
          agentId: 'claude-code',
          title: 'Migrate',
          body: 'Complete',
          endedAt: currentNow,
        },
      ],
      follow: { bySession: {}, sessions: ['s-restart'] },
    })
    await expect.poll(() => delivered.length).toBe(2)
    expect(delivered[1]).toMatchObject({
      token: followToken,
      event: 'update',
      content: { kind: 'follow', phase: 'done', count: 0, line: 'Complete' },
    })
    await devices1.flush()
    expect(devices1.push(paired.id)?.followEnds).toHaveLength(1)

    // Simulate host/daemon restart after the 10-minute grace window has elapsed!
    notifications1.stop()
    currentNow += FOLLOW_DONE_END_MS + 1_000

    const devices2 = await DeviceStore.load(
      dir,
      () => {},
      () => currentNow,
    )
    expect(devices2.push(paired.id)?.followEnds).toHaveLength(1)
    const notifications2 = new DeviceNotifications({
      devices: devices2,
      key: hostKey,
      hostId,
      url: 'https://push.example.test',
      hostName: () => 'Studio',
      token: () => 'access-token',
      showing: () => false,
      foreground: () => false,
      tell: () => {},
      storeKey,
      log: () => {},
      fetch: fetchImpl,
      now: () => currentNow,
      mergeMs: 5,
      retry: { firstMs: 5, maxMs: 10, attempts: 2 },
    })

    // Even with no new snapshot arriving, Instance 2 fires APNs `end` and cleans up storage.
    await expect.poll(() => delivered.length).toBe(3)
    expect(delivered[2]).toMatchObject({
      token: followToken,
      event: 'end',
      content: { kind: 'follow', phase: 'done', count: 0 },
    })
    await expect.poll(() => devices2.push(paired.id)?.target?.activity?.follows ?? []).toEqual([])
    expect(devices2.push(paired.id)?.followEnds).toBeUndefined()
    notifications2.stop()
  })

  it('cancels a persisted post-completion end if work resumes after host restart before the 10-minute window expires', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kettu-notif-resume-'))
    dirs.push(dir)
    const hostKey = await importRelayKey(await newRelaySeed())
    const hostId = await relayHostId(hostKey.publicKey)
    const deviceKey = await currentPrimitives().generateKeyPair(false)
    const storeKey = crypto.randomBytes(32)
    const followToken = '66'.repeat(32)

    let currentNow = 1_762_560_000_000
    const delivered: { token: string; event: string; content: PushContent }[] = []
    const fetchImpl: typeof fetch = async (_input, init) => {
      const { parsed, content } = await decodeActivity(init!.body as string, deviceKey)
      const event = parsed.push.type === 'liveactivity' ? parsed.push.event : parsed.push.type
      delivered.push({ token: parsed.token, event, content })
      return Response.json({ ok: true }, { status: 200 })
    }

    const devices1 = await DeviceStore.load(
      dir,
      () => {},
      () => currentNow,
    )
    const paired = (await devices1.add({
      publicKey: Buffer.from(deviceKey.publicKey).toString('base64'),
      name: 'iPhone',
      kind: 'ios',
      platform: 'ios',
      model: 'iPhone 17 Pro',
    }))!
    const notifications1 = new DeviceNotifications({
      devices: devices1,
      key: hostKey,
      hostId,
      url: 'https://push.example.test',
      hostName: () => 'Studio',
      token: () => 'access-token',
      showing: () => false,
      foreground: () => false,
      tell: () => {},
      storeKey,
      log: () => {},
      fetch: fetchImpl,
      now: () => currentNow,
      mergeMs: 5,
      retry: { firstMs: 5, maxMs: 10, attempts: 2 },
    })

    await notifications1.update(paired.id, {
      target: {
        apns: { token: APNS_TOKEN, environment: 'production' },
        activity: {
          version: LIVE_ACTIVITY_V4,
          follows: [{ token: followToken, subject: { kind: 'session', sessionId: 's-resume' } }],
        },
      },
      choices: { onlyAway: false },
    })

    notifications1.setActivity({
      ...EMPTY_ACTIVITY,
      running: [
        {
          sessionId: 's-resume',
          agentId: 'claude-code',
          title: 'Job',
          turnStartedAt: currentNow,
          parentId: null,
        },
      ],
      follow: { bySession: {}, sessions: ['s-resume'] },
    })
    await expect.poll(() => delivered.length).toBe(1)

    currentNow += 10_000
    notifications1.setActivity({
      ...EMPTY_ACTIVITY,
      follow: { bySession: {}, sessions: ['s-resume'] },
    })
    await expect.poll(() => delivered.length).toBe(2)
    expect(delivered[1]?.content).toMatchObject({ kind: 'follow', phase: 'done' })
    await devices1.flush()
    notifications1.stop()

    // Restart 4 minutes later (still inside the 10-minute grace window) and resume work.
    currentNow += 4 * 60_000
    const devices2 = await DeviceStore.load(
      dir,
      () => {},
      () => currentNow,
    )
    expect(devices2.push(paired.id)?.followEnds).toHaveLength(1)
    const notifications2 = new DeviceNotifications({
      devices: devices2,
      key: hostKey,
      hostId,
      url: 'https://push.example.test',
      hostName: () => 'Studio',
      token: () => 'access-token',
      showing: () => false,
      foreground: () => false,
      tell: () => {},
      storeKey,
      log: () => {},
      fetch: fetchImpl,
      now: () => currentNow,
      mergeMs: 5,
      retry: { firstMs: 5, maxMs: 10, attempts: 2 },
    })
    notifications2.setActivity({
      ...EMPTY_ACTIVITY,
      running: [
        {
          sessionId: 's-resume',
          agentId: 'claude-code',
          title: 'Job',
          turnStartedAt: currentNow,
          body: 'Resumed',
          parentId: null,
        },
      ],
      follow: { bySession: {}, sessions: ['s-resume'] },
    })
    await expect.poll(() => delivered.length).toBe(3)
    expect(delivered[2]).toMatchObject({
      token: followToken,
      event: 'update',
      content: { kind: 'follow', phase: 'working', count: 1, line: 'Resumed' },
    })
    await expect.poll(() => devices2.push(paired.id)?.followEnds).toBeUndefined()
    expect(devices2.push(paired.id)?.target?.activity?.follows).toHaveLength(1)
    notifications2.stop()
  })

  it('persists active follow state across restart: transitions stopped work to done+end, keeps running work active, and leaves initially-idle follows resting', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kettu-notif-active-restart-'))
    dirs.push(dir)
    const hostKey = await importRelayKey(await newRelaySeed())
    const hostId = await relayHostId(hostKey.publicKey)
    const deviceKey = await currentPrimitives().generateKeyPair(false)
    const storeKey = crypto.randomBytes(32)
    const tokStopped = '61'.repeat(32)
    const tokStillWorking = '62'.repeat(32)
    const tokAlwaysIdle = '63'.repeat(32)

    let currentNow = 1_762_560_000_000
    const delivered: { token: string; event: string; content: PushContent }[] = []
    const fetchImpl: typeof fetch = async (_input, init) => {
      const { parsed, content } = await decodeActivity(init!.body as string, deviceKey)
      const event = parsed.push.type === 'liveactivity' ? parsed.push.event : parsed.push.type
      delivered.push({ token: parsed.token, event, content })
      return Response.json({ ok: true }, { status: 200 })
    }

    // Instance 1: s-stopped and s-running work; s-idle is already resting from the start.
    const devices1 = await DeviceStore.load(
      dir,
      () => {},
      () => currentNow,
    )
    const paired = (await devices1.add({
      publicKey: Buffer.from(deviceKey.publicKey).toString('base64'),
      name: 'iPhone',
      kind: 'ios',
      platform: 'ios',
      model: 'iPhone 17 Pro',
    }))!
    const notifications1 = new DeviceNotifications({
      devices: devices1,
      key: hostKey,
      hostId,
      url: 'https://push.example.test',
      hostName: () => 'Studio',
      token: () => 'access-token',
      showing: () => false,
      foreground: () => false,
      tell: () => {},
      storeKey,
      log: () => {},
      fetch: fetchImpl,
      now: () => currentNow,
      mergeMs: 5,
      retry: { firstMs: 5, maxMs: 10, attempts: 2 },
    })

    await notifications1.update(paired.id, {
      target: {
        apns: { token: APNS_TOKEN, environment: 'production' },
        activity: {
          version: LIVE_ACTIVITY_V4,
          follows: [
            { token: tokStopped, subject: { kind: 'session', sessionId: 's-stopped' } },
            { token: tokStillWorking, subject: { kind: 'session', sessionId: 's-running' } },
            { token: tokAlwaysIdle, subject: { kind: 'session', sessionId: 's-idle' } },
          ],
        },
      },
      choices: { onlyAway: false },
    })

    notifications1.setActivity({
      ...EMPTY_ACTIVITY,
      running: [
        {
          sessionId: 's-stopped',
          agentId: 'claude-code',
          title: 'Build',
          turnStartedAt: currentNow,
          parentId: null,
        },
        {
          sessionId: 's-running',
          agentId: 'codex',
          title: 'Index',
          turnStartedAt: currentNow,
          parentId: null,
        },
      ],
      follow: { bySession: {}, sessions: ['s-stopped', 's-running', 's-idle'] },
    })
    await expect
      .poll(
        () =>
          delivered.some((d) => d.token === tokStopped) &&
          delivered.some((d) => d.token === tokStillWorking),
      )
      .toBe(true)
    await devices1.flush()

    // Persisted followActive tracks the two active cards, never the idle one.
    expect(devices1.push(paired.id)?.followActive).toEqual([
      { token: tokStopped, subject: { kind: 'session', sessionId: 's-stopped' } },
      { token: tokStillWorking, subject: { kind: 'session', sessionId: 's-running' } },
    ])
    expect(delivered.filter((d) => d.token === tokAlwaysIdle)).toEqual([])
    notifications1.stop()

    // Restart 2 minutes later: s-stopped is now idle, s-running is still working, s-idle is still idle.
    currentNow += 2 * 60_000
    const beforeRestartCount = delivered.length
    const devices2 = await DeviceStore.load(
      dir,
      () => {},
      () => currentNow,
    )
    const notifications2 = new DeviceNotifications({
      devices: devices2,
      key: hostKey,
      hostId,
      url: 'https://push.example.test',
      hostName: () => 'Studio',
      token: () => 'access-token',
      showing: () => false,
      foreground: () => false,
      tell: () => {},
      storeKey,
      log: () => {},
      fetch: fetchImpl,
      now: () => currentNow,
      mergeMs: 5,
      retry: { firstMs: 5, maxMs: 10, attempts: 2 },
    })

    notifications2.setActivity({
      ...EMPTY_ACTIVITY,
      running: [
        {
          sessionId: 's-running',
          agentId: 'codex',
          title: 'Index',
          turnStartedAt: currentNow - 120_000,
          body: 'Still indexing',
          parentId: null,
        },
      ],
      follow: {
        bySession: {
          's-stopped': {
            lastLine: 'Build finished cleanly',
            files: 4,
            endedAt: currentNow - 30_000,
          },
        },
        sessions: ['s-stopped', 's-running', 's-idle'],
      },
    })

    await expect.poll(() => delivered.slice(beforeRestartCount).length).toBeGreaterThanOrEqual(2)

    const afterRestart = delivered.slice(beforeRestartCount)
    // Stopped work transitions to `done` with its outcome and schedules a 10-minute end deadline.
    expect(afterRestart).toContainEqual(
      expect.objectContaining({
        token: tokStopped,
        event: 'update',
        content: expect.objectContaining({
          kind: 'follow',
          phase: 'done',
          count: 0,
          line: 'Build finished cleanly',
          files: 4,
        }),
      }),
    )
    // Still-working card stays `working` and does not enter followEnds.
    expect(afterRestart).toContainEqual(
      expect.objectContaining({
        token: tokStillWorking,
        event: 'update',
        content: expect.objectContaining({
          kind: 'follow',
          phase: 'working',
          count: 1,
          line: 'Still indexing',
        }),
      }),
    )
    // Initially-idle card is NEVER marked done or dismissed.
    expect(afterRestart.filter((d) => d.token === tokAlwaysIdle)).toEqual([])

    await expect.poll(() => devices2.push(paired.id)?.followEnds?.length).toBe(1)
    expect(devices2.push(paired.id)?.followEnds?.[0]).toMatchObject({
      token: tokStopped,
      endAt: currentNow + 10 * 60_000,
      phase: 'done',
    })
    expect(devices2.push(paired.id)?.followActive).toEqual([
      { token: tokStillWorking, subject: { kind: 'session', sessionId: 's-running' } },
    ])
    await devices2.flush()
    notifications2.stop()

    // Restart again after the 10-minute window passes: s-stopped finally sends `end` and drops its token,
    // while s-running (still working) and s-idle (still idle) stay registered.
    currentNow += 10 * 60_000 + 1_000
    const beforeEndCount = delivered.length
    const devices3 = await DeviceStore.load(
      dir,
      () => {},
      () => currentNow,
    )
    const notifications3 = new DeviceNotifications({
      devices: devices3,
      key: hostKey,
      hostId,
      url: 'https://push.example.test',
      hostName: () => 'Studio',
      token: () => 'access-token',
      showing: () => false,
      foreground: () => false,
      tell: () => {},
      storeKey,
      log: () => {},
      fetch: fetchImpl,
      now: () => currentNow,
      mergeMs: 5,
      retry: { firstMs: 5, maxMs: 10, attempts: 2 },
    })

    await expect
      .poll(() =>
        delivered.slice(beforeEndCount).some((d) => d.token === tokStopped && d.event === 'end'),
      )
      .toBe(true)
    await expect
      .poll(() => devices3.push(paired.id)?.target?.activity?.follows?.map((f) => f.token))
      .toEqual([tokStillWorking, tokAlwaysIdle])
    expect(delivered.slice(beforeEndCount).filter((d) => d.token === tokStillWorking)).toEqual([])
    expect(delivered.slice(beforeEndCount).filter((d) => d.token === tokAlwaysIdle)).toEqual([])
    notifications3.stop()
  })

  it('retains activity/follow tokens and followEnds while access token is missing and delivers end once after recovery', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kettu-notif-no-token-'))
    dirs.push(dir)
    const hostKey = await importRelayKey(await newRelaySeed())
    const hostId = await relayHostId(hostKey.publicKey)
    const deviceKey = await currentPrimitives().generateKeyPair(false)
    const storeKey = crypto.randomBytes(32)
    const followToken = '77'.repeat(32)

    let currentNow = 1_762_560_000_000
    let accessToken: string | null = 'access-token-1'
    const delivered: { token: string; event: string; content: PushContent }[] = []
    const fetchImpl: typeof fetch = async (_input, init) => {
      const { parsed, content } = await decodeActivity(init!.body as string, deviceKey)
      const event = parsed.push.type === 'liveactivity' ? parsed.push.event : parsed.push.type
      delivered.push({ token: parsed.token, event, content })
      return Response.json({ ok: true }, { status: 200 })
    }

    const devices = await DeviceStore.load(
      dir,
      () => {},
      () => currentNow,
    )
    const paired = (await devices.add({
      publicKey: Buffer.from(deviceKey.publicKey).toString('base64'),
      name: 'iPhone',
      kind: 'ios',
      platform: 'ios',
      model: 'iPhone 17 Pro',
    }))!
    const notifications = new DeviceNotifications({
      devices,
      key: hostKey,
      hostId,
      url: 'https://push.example.test',
      hostName: () => 'Studio',
      token: () => accessToken,
      showing: () => false,
      foreground: () => false,
      tell: () => {},
      storeKey,
      log: () => {},
      fetch: fetchImpl,
      now: () => currentNow,
      mergeMs: 5,
      retry: { firstMs: 5, maxMs: 10, attempts: 2 },
    })

    await notifications.update(paired.id, {
      target: {
        apns: { token: APNS_TOKEN, environment: 'production' },
        activity: {
          start: START_TOKEN,
          update: OLD_UPDATE_TOKEN,
          version: LIVE_ACTIVITY_V4,
          follows: [{ token: followToken, subject: { kind: 'session', sessionId: 's-1' } }],
        },
      },
      choices: { onlyAway: false },
    })

    // Start work so both automatic and followed cards are active.
    notifications.setActivity({
      ...EMPTY_ACTIVITY,
      running: [
        {
          sessionId: 's-1',
          agentId: 'claude-code',
          title: 'Build',
          turnStartedAt: currentNow,
          parentId: null,
        },
      ],
      follow: { bySession: {}, sessions: ['s-1'] },
    })
    await expect.poll(() => delivered.length).toBe(2)

    // Session finishes -> follow card enters 10-minute grace window (`followEnds` persisted).
    currentNow += 10_000
    notifications.setActivity({
      ...EMPTY_ACTIVITY,
      follow: { bySession: {}, sessions: ['s-1'] },
    })
    await expect.poll(() => delivered.filter((d) => d.token === followToken).length).toBe(2)
    await expect.poll(() => devices.push(paired.id)?.followEnds?.length).toBe(1)

    // Access token temporarily disappears before both cards send `end`.
    // Re-attach an automatic activity update token so we verify both activity end and follow end.
    await notifications.update(paired.id, {
      target: {
        apns: { token: APNS_TOKEN, environment: 'production' },
        activity: {
          start: START_TOKEN,
          update: NEW_UPDATE_TOKEN,
          version: LIVE_ACTIVITY_V4,
          follows: [{ token: followToken, subject: { kind: 'session', sessionId: 's-1' } }],
        },
      },
    })
    const beforeGapCount = delivered.length
    accessToken = null
    currentNow += FOLLOW_DONE_END_MS + 1_000
    notifications.setActivity({
      ...EMPTY_ACTIVITY,
      follow: { bySession: {}, sessions: ['s-1'] },
    })
    await new Promise((resolve) => setTimeout(resolve, 30))

    // Neither end push could be sent without an access token, so BOTH tokens AND followEnds must stay intact!
    expect(delivered.slice(beforeGapCount)).toEqual([])
    expect(devices.push(paired.id)?.target?.activity?.update).toBe(NEW_UPDATE_TOKEN)
    expect(devices.push(paired.id)?.target?.activity?.follows).toEqual([
      { token: followToken, subject: { kind: 'session', sessionId: 's-1' } },
    ])
    expect(devices.push(paired.id)?.followEnds).toHaveLength(1)

    // Once the access token recovers, BOTH deferred ends are delivered ONCE and tokens + followEnds are cleaned up.
    accessToken = 'access-token-2'
    notifications.tokenChanged()
    await expect.poll(() => delivered.slice(beforeGapCount).length).toBe(2)
    expect(delivered.slice(beforeGapCount)).toEqual([
      expect.objectContaining({ token: NEW_UPDATE_TOKEN, event: 'end' }),
      expect.objectContaining({
        token: followToken,
        event: 'end',
        content: expect.objectContaining({ kind: 'follow', phase: 'done', count: 0 }),
      }),
    ])
    await expect.poll(() => devices.push(paired.id)?.target?.activity?.update).toBeUndefined()
    await expect.poll(() => devices.push(paired.id)?.target?.activity?.follows).toBeUndefined()
    expect(devices.push(paired.id)?.followEnds).toBeUndefined()
    // Activity `start` and `version` metadata remain preserved.
    expect(devices.push(paired.id)?.target?.activity).toEqual({
      start: START_TOKEN,
      version: LIVE_ACTIVITY_V4,
    })

    // Repeated tokenChanged() or empty snapshots must NEVER send duplicate ends.
    notifications.tokenChanged()
    notifications.setActivity({
      ...EMPTY_ACTIVITY,
      follow: { bySession: {}, sessions: ['s-1'] },
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(delivered.slice(beforeGapCount)).toHaveLength(2)

    notifications.stop()
  })

  it('stops replaying deferred ends after account sign-out or TTL expiry and cancels them when work resumes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kettu-notif-defer-bounds-'))
    dirs.push(dir)
    const hostKey = await importRelayKey(await newRelaySeed())
    const hostId = await relayHostId(hostKey.publicKey)
    const deviceKey = await currentPrimitives().generateKeyPair(false)
    const storeKey = crypto.randomBytes(32)
    const followSignOut = '81'.repeat(32)
    const followExpired = '82'.repeat(32)
    const followResumed = '83'.repeat(32)

    let currentNow = 1_762_560_000_000
    let accessToken: string | null = 'access-token-1'
    let accountId: string | null = 'acct-1'
    const delivered: { token: string; event: string; content: PushContent }[] = []
    const fetchImpl: typeof fetch = async (_input, init) => {
      const { parsed, content } = await decodeActivity(init!.body as string, deviceKey)
      const event = parsed.push.type === 'liveactivity' ? parsed.push.event : parsed.push.type
      delivered.push({ token: parsed.token, event, content })
      return Response.json({ ok: true }, { status: 200 })
    }

    const devices = await DeviceStore.load(
      dir,
      () => {},
      () => currentNow,
    )
    const paired = (await devices.add({
      publicKey: Buffer.from(deviceKey.publicKey).toString('base64'),
      name: 'iPhone',
      kind: 'ios',
      platform: 'ios',
      model: 'iPhone 17 Pro',
    }))!
    const notifications = new DeviceNotifications({
      devices,
      key: hostKey,
      hostId,
      url: 'https://push.example.test',
      hostName: () => 'Studio',
      token: () => accessToken,
      account: () => accountId,
      showing: () => false,
      foreground: () => false,
      tell: () => {},
      storeKey,
      log: () => {},
      fetch: fetchImpl,
      now: () => currentNow,
      mergeMs: 5,
      retry: { firstMs: 5, maxMs: 10, attempts: 2 },
    })

    // Case A: Sign-out drops deferred ends so signing back in later never replays them.
    await notifications.update(paired.id, {
      target: {
        apns: { token: APNS_TOKEN, environment: 'production' },
        activity: {
          version: LIVE_ACTIVITY_V4,
          follows: [{ token: followSignOut, subject: { kind: 'session', sessionId: 's-out' } }],
        },
      },
      choices: { onlyAway: false },
    })
    notifications.setActivity({
      ...EMPTY_ACTIVITY,
      running: [
        {
          sessionId: 's-out',
          agentId: 'claude-code',
          title: 'Out',
          turnStartedAt: currentNow,
          parentId: null,
        },
      ],
      follow: { bySession: {}, sessions: ['s-out'] },
    })
    await expect.poll(() => delivered.length).toBe(1)
    currentNow += 5_000
    notifications.setActivity({ ...EMPTY_ACTIVITY, follow: { bySession: {}, sessions: ['s-out'] } })
    await expect.poll(() => delivered.length).toBe(2)

    accessToken = null
    currentNow += FOLLOW_DONE_END_MS + 1_000
    notifications.setActivity({ ...EMPTY_ACTIVITY, follow: { bySession: {}, sessions: ['s-out'] } })
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(devices.push(paired.id)?.followEnds).toHaveLength(1)

    // User signs out -> deferred end is cleared and cleaned up; signing back in sends nothing.
    accountId = null
    notifications.accountChanged()
    await expect.poll(() => devices.push(paired.id)?.target?.activity?.follows).toBeUndefined()
    expect(devices.push(paired.id)?.followEnds).toBeUndefined()

    accountId = 'acct-2'
    accessToken = 'access-token-acct-2'
    notifications.accountChanged()
    notifications.tokenChanged()
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(delivered).toHaveLength(2)

    // Case B: TTL expiry drops expired deferred end; work resuming cancels deferred end.
    await notifications.update(paired.id, {
      target: {
        apns: { token: APNS_TOKEN, environment: 'production' },
        activity: {
          version: LIVE_ACTIVITY_V4,
          follows: [
            { token: followExpired, subject: { kind: 'session', sessionId: 's-exp' } },
            { token: followResumed, subject: { kind: 'session', sessionId: 's-res' } },
          ],
        },
      },
    })
    notifications.setActivity({
      ...EMPTY_ACTIVITY,
      running: [
        {
          sessionId: 's-exp',
          agentId: 'claude-code',
          title: 'Exp',
          turnStartedAt: currentNow,
          parentId: null,
        },
        {
          sessionId: 's-res',
          agentId: 'codex',
          title: 'Res',
          turnStartedAt: currentNow,
          parentId: null,
        },
      ],
      follow: { bySession: {}, sessions: ['s-exp', 's-res'] },
    })
    await expect.poll(() => delivered.length).toBe(4)

    currentNow += 5_000
    notifications.setActivity({
      ...EMPTY_ACTIVITY,
      follow: { bySession: {}, sessions: ['s-exp', 's-res'] },
    })
    await expect.poll(() => delivered.length).toBe(6)

    accessToken = null
    currentNow += FOLLOW_DONE_END_MS + 1_000
    notifications.setActivity({
      ...EMPTY_ACTIVITY,
      follow: { bySession: {}, sessions: ['s-exp', 's-res'] },
    })
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(devices.push(paired.id)?.followEnds).toHaveLength(2)

    // s-res resumes work while token is still missing -> cancels its deferred end and clears followEnds.
    currentNow += 10_000
    notifications.setActivity({
      ...EMPTY_ACTIVITY,
      running: [
        {
          sessionId: 's-res',
          agentId: 'codex',
          title: 'Res',
          turnStartedAt: currentNow,
          body: 'Back to work',
          parentId: null,
        },
      ],
      follow: { bySession: {}, sessions: ['s-exp', 's-res'] },
    })
    await expect.poll(() => devices.push(paired.id)?.followEnds?.length).toBe(1)

    // s-exp sits past DEFERRED_END_TTL_MS -> pruned when token returns, zero `end` pushes sent.
    currentNow += DEFERRED_END_TTL_MS + 1_000
    accessToken = 'access-token-recovered'
    notifications.tokenChanged()
    await expect
      .poll(() => devices.push(paired.id)?.target?.activity?.follows?.map((f) => f.token))
      .toEqual([followResumed])
    expect(devices.push(paired.id)?.followEnds).toBeUndefined()
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(delivered).toHaveLength(6)

    notifications.stop()
  })
})
