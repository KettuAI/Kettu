import { describe, expect, it } from 'vitest'
import { currentPrimitives } from './primitives'
import {
  DEFAULT_CHOICES,
  LIVE_ACTIVITY_V1,
  LIVE_ACTIVITY_V2,
  LIVE_ACTIVITY_V3,
  LIVE_ACTIVITY_V4,
  encodeSealed,
  openPush,
  parseChoices,
  parseDevicePush,
  parseNotificationsUpdate,
  parsePushRequest,
  parsePushTarget,
  pushRequestHeaders,
  pushRequestText,
  pushTag,
  pushUrlFrom,
  sealPush,
  supportsRichLiveActivity,
  supportsRunningRowsActivity,
  type PushContent,
} from './push'
import vectors from './push-vectors.json'
import { decodeRelayBytes, importRelayKey, relayHostId, verifyRelaySignature } from './relay'

const bytes = (text: string): Uint8Array => decodeRelayBytes(text)!

async function keys() {
  const primitives = currentPrimitives()
  const host = await importRelayKey(bytes(vectors.keys.hostSeed))
  const device = await primitives.importKeyPair(bytes(vectors.keys.devicePrivateKey), false)
  const ephemeral = await primitives.importKeyPair(bytes(vectors.keys.ephemeralPrivateKey), false)
  return { host, device, ephemeral }
}

describe('the sealed envelope', () => {
  it('uses the keys the vectors name', async () => {
    const { host, device, ephemeral } = await keys()
    expect(encodeSealed(host.publicKey)).toBe(vectors.keys.hostPublicKey)
    expect(await relayHostId(host.publicKey)).toBe(vectors.keys.hostId)
    expect(encodeSealed(device.publicKey)).toBe(vectors.keys.devicePublicKey)
    expect(encodeSealed(ephemeral.publicKey)).toBe(vectors.keys.ephemeralPublicKey)
    // RFC 7748's shared secret of the two.
    const shared = await currentPrimitives().dh(ephemeral.privateKey, device.publicKey)
    expect(Buffer.from(shared).toString('hex')).toBe(
      '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742',
    )
  })

  for (const vector of vectors.sealed) {
    it(`seals the ${vector.name} vector byte for byte, and its device opens and checks it`, async () => {
      const { host, device, ephemeral } = await keys()
      const content = vector.content as PushContent
      expect(JSON.stringify(content)).toBe(vector.body)
      const envelope = await sealPush(content, device.publicKey, host, ephemeral)
      expect(encodeSealed(envelope)).toBe(vector.envelope)

      const opened = (await openPush(envelope, device))!
      expect(new TextDecoder().decode(opened.body)).toBe(vector.body)
      expect(encodeSealed(opened.signed)).toBe(vector.signed)
      expect(encodeSealed(opened.signature)).toBe(vector.signature)
      expect(await verifyRelaySignature(host.publicKey, opened.signature, opened.signed)).toBe(true)
    })
  }

  it('gives a fresh ephemeral key each time, which only the device opens', async () => {
    const { host, device } = await keys()
    const content = vectors.sealed[0]!.content as PushContent
    const first = await sealPush(content, device.publicKey, host)
    const second = await sealPush(content, device.publicKey, host)
    expect(encodeSealed(first.subarray(1, 33))).not.toBe(encodeSealed(second.subarray(1, 33)))
    const opened = (await openPush(first, device))!
    expect(await verifyRelaySignature(host.publicKey, opened.signature, opened.signed)).toBe(true)

    const other = await currentPrimitives().generateKeyPair(false)
    expect(await openPush(first, other)).toBeNull()
  })

  it('seals half a character as U+FFFD', async () => {
    const { host, device } = await keys()
    const content = { ...vectors.sealed[0]!.content, title: 'Done \ud83e' } as PushContent
    const opened = (await openPush(await sealPush(content, device.publicKey, host), device))!
    expect(JSON.parse(new TextDecoder().decode(opened.body))).toEqual({
      ...content,
      title: 'Done \ufffd',
    })
  })

  it('refuses an envelope changed anywhere', async () => {
    const { device } = await keys()
    const envelope = bytes(vectors.sealed[0]!.envelope)
    for (const at of [0, 1, 40, envelope.length - 1]) {
      const changed = envelope.slice()
      changed[at]! ^= 1
      expect(await openPush(changed, device)).toBeNull()
    }
    expect(await openPush(envelope.subarray(0, 100), device)).toBeNull()
  })

  it('signs for one device and one envelope, so it cannot be passed on', async () => {
    const { host, device } = await keys()
    const opened = (await openPush(bytes(vectors.sealed[0]!.envelope), device))!
    const other = await currentPrimitives().generateKeyPair(false)
    const elsewhere = opened.signed.slice()
    elsewhere.set(other.publicKey, 'kettu-push-content/1\n'.length)
    expect(await verifyRelaySignature(host.publicKey, opened.signature, elsewhere)).toBe(false)
  })

  it("tags a device's notifications by subject", async () => {
    const { device } = await keys()
    for (const [subject, tag] of Object.entries(vectors.tags)) {
      expect(await pushTag(device.publicKey, vectors.keys.hostId, subject)).toBe(tag)
    }
  })
})

describe('a request to the gateway', () => {
  it('signs the context, the origin, the id and the body, one per line', async () => {
    const { host } = await keys()
    const { origin, id, body, text, signature, accessToken } = vectors.request
    expect(new TextDecoder().decode(pushRequestText(origin, id, body))).toBe(text)
    const headers = await pushRequestHeaders(host, origin, id, body, accessToken)
    expect(headers).toEqual({
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'Kettu-Host-Key': vectors.keys.hostPublicKey,
      'Kettu-Signature': signature,
    })
    const signed = pushRequestText(origin, id, body)
    expect(await verifyRelaySignature(host.publicKey, bytes(signature), signed)).toBe(true)
    const other = pushRequestText('https://push.example.com', id, body)
    expect(await verifyRelaySignature(host.publicKey, bytes(signature), other)).toBe(false)
  })

  it('is read when it is one and refused otherwise', () => {
    for (const text of vectors.requests.valid) expect(parsePushRequest(text)).not.toBeNull()
    for (const text of vectors.requests.invalid) expect(parsePushRequest(text)).toBeNull()
    expect(parsePushRequest('x'.repeat(9000))).toBeNull()
    const base = JSON.parse(vectors.request.body) as {
      time: number
      token: string
      environment: 'production'
      push: { type: 'alert'; sealed: string; collapse: string; ttl?: number }
    }
    expect(parsePushRequest(JSON.stringify({ ...base, push: { ...base.push, ttl: 600 } }))).toEqual(
      { ...base, push: { ...base.push, ttl: 600 } },
    )
    expect(
      parsePushRequest(JSON.stringify({ ...base, push: { ...base.push, ttl: 86_400 } })),
    ).toEqual({ ...base, push: { ...base.push, ttl: 86_400 } })
    for (const bad of [0, -1, 59, 86_401, 120.5, '600', null]) {
      expect(
        parsePushRequest(JSON.stringify({ ...base, push: { ...base.push, ttl: bad } })),
      ).toBeNull()
    }
  })

  it('goes to the project gateway unless a development run names another', () => {
    expect(pushUrlFrom(undefined)).toBe('https://push.kettu.sh')
    expect(pushUrlFrom('http://localhost:47901/')).toBe('http://localhost:47901')
    expect(() => pushUrlFrom('ftp://push')).toThrow()
  })
})

describe("a device's notifications", () => {
  it('take a target and choices that are ones, and refuse the rest', () => {
    for (const target of vectors.targets.valid) expect(parsePushTarget(target)).toEqual(target)
    for (const target of vectors.targets.invalid) expect(parsePushTarget(target)).toBeNull()
    for (const choices of vectors.choices.invalid) expect(parseChoices(choices)).toBeNull()
    expect(parseChoices({ permission: false, muted: ['a', 'b', 'a'] })).toEqual({
      permission: false,
      muted: ['a', 'b'],
    })
    expect(parseChoices({ muted: Array.from({ length: 501 }, (_, i) => `s${i}`) })).toBeNull()
  })

  it('read an update that clears the target, changes it or leaves it', () => {
    expect(parseNotificationsUpdate({ target: null })).toEqual({ target: null })
    expect(parseNotificationsUpdate({ choices: { routines: true } })).toEqual({
      choices: { routines: true },
    })
    expect(parseNotificationsUpdate({ target: { apns: {} } })).toBeNull()
    expect(parseNotificationsUpdate(null)).toBeNull()
  })

  it('are read back from storage with the defaults for what they leave out', () => {
    const target = vectors.targets.valid[1]!
    expect(parseDevicePush({ target, choices: { details: false } })).toEqual({
      target,
      choices: { ...DEFAULT_CHOICES, details: false },
    })
    expect(parseDevicePush({ target: null, choices: {} })).toEqual({
      target: null,
      choices: DEFAULT_CHOICES,
    })
    expect(parseDevicePush({ target: { apns: {} }, choices: {} })).toBeNull()
  })

  it('parses and gates Live Activity v2 capability and progress opt-in', () => {
    const apns = { token: 'a1'.repeat(32), environment: 'production' as const }
    const start = 'b2'.repeat(32)
    expect(parsePushTarget({ apns, activity: { start, version: LIVE_ACTIVITY_V2 } })).toEqual({
      apns,
      activity: { start, version: LIVE_ACTIVITY_V2 },
    })
    expect(parsePushTarget({ apns, activity: { version: LIVE_ACTIVITY_V2 } })).toEqual({
      apns,
      activity: { version: LIVE_ACTIVITY_V2 },
    })
    for (const bad of [0, -1, 1.5, 101, '2', true, null]) {
      expect(parsePushTarget({ apns, activity: { start, version: bad } })).toBeNull()
    }

    expect(parseChoices({ liveActivityProgress: true })).toEqual({ liveActivityProgress: true })
    expect(parseChoices({ liveActivityProgress: false })).toEqual({ liveActivityProgress: false })
    expect(parseChoices({ liveActivityProgress: 'yes' })).toBeNull()

    const parsed = parseDevicePush({
      target: { apns, activity: { start, version: LIVE_ACTIVITY_V2 } },
      choices: { liveActivityProgress: false },
    })
    expect(parsed).toEqual({
      target: { apns, activity: { start, version: LIVE_ACTIVITY_V2 } },
      choices: { ...DEFAULT_CHOICES, liveActivityProgress: false },
    })

    // Legacy devices (omitted or v1) never enable rich Live Activity payloads.
    expect(
      supportsRichLiveActivity({ target: { apns, activity: { start } }, choices: DEFAULT_CHOICES }),
    ).toBe(false)
    expect(
      supportsRichLiveActivity({
        target: { apns, activity: { start, version: LIVE_ACTIVITY_V1 } },
        choices: { ...DEFAULT_CHOICES, liveActivityProgress: true },
      }),
    ).toBe(false)
    // v2 devices enable rich Live Activity unless explicitly opted out via liveActivityProgress: false.
    expect(
      supportsRichLiveActivity({
        target: { apns, activity: { start, version: LIVE_ACTIVITY_V2 } },
        choices: DEFAULT_CHOICES,
      }),
    ).toBe(true)
    expect(
      supportsRichLiveActivity({
        target: { apns, activity: { start, version: LIVE_ACTIVITY_V2 } },
        choices: { ...DEFAULT_CHOICES, liveActivityProgress: true },
      }),
    ).toBe(true)
    expect(
      supportsRichLiveActivity({
        target: { apns, activity: { start, version: LIVE_ACTIVITY_V2 } },
        choices: { ...DEFAULT_CHOICES, liveActivityProgress: false },
      }),
    ).toBe(false)
  })

  it('validates optional staleAfter bounds on liveactivity start and update requests', () => {
    const base = {
      time: 1_762_560_000_000,
      token: 'a1'.repeat(32),
      environment: 'production',
    }
    expect(
      parsePushRequest(
        JSON.stringify({
          ...base,
          push: {
            type: 'liveactivity',
            event: 'start',
            sealed: 'abc',
            attributes: 'def',
            staleAfter: 1800,
          },
        }),
      ),
    ).toMatchObject({ push: { type: 'liveactivity', event: 'start', staleAfter: 1800 } })
    expect(
      parsePushRequest(
        JSON.stringify({
          ...base,
          push: { type: 'liveactivity', event: 'update', sealed: 'abc', staleAfter: 120 },
        }),
      ),
    ).toMatchObject({ push: { type: 'liveactivity', event: 'update', staleAfter: 120 } })
    for (const bad of [0, -1, 59, 28_801, 120.5, '120', null]) {
      expect(
        parsePushRequest(
          JSON.stringify({
            ...base,
            push: { type: 'liveactivity', event: 'update', sealed: 'abc', staleAfter: bad },
          }),
        ),
      ).toBeNull()
    }
  })

  it('validates optional dedicated Live Activity X25519 public key on push targets', async () => {
    const dedicated = await currentPrimitives().generateKeyPair(false)
    const key = encodeSealed(dedicated.publicKey)
    const apns = { token: 'a1'.repeat(32), environment: 'production' as const }
    expect(parsePushTarget({ apns, activity: { version: LIVE_ACTIVITY_V2, key } })).toEqual({
      apns,
      activity: { version: LIVE_ACTIVITY_V2, key },
    })
    for (const bad of ['', 'not-32-bytes', `${key}=`, 123, null]) {
      expect(parsePushTarget({ apns, activity: { key: bad } })).toBeNull()
    }
  })

  it('leniently parses activity.follows with cap, deduplication, and length bounds without rejecting target', () => {
    const apns = { token: 'a1'.repeat(32), environment: 'production' as const }
    const t1 = '11'.repeat(32)
    const t2 = '22'.repeat(32)
    const t3 = '33'.repeat(32)
    const t4 = '44'.repeat(32)
    const parsed = parsePushTarget({
      apns,
      activity: {
        version: 4,
        follows: [
          { token: 'not-hex', subject: { kind: 'session', sessionId: 's-bad' } },
          { token: t1, subject: { kind: 'bot', botId: 'bot-1' } },
          // Duplicate token is dropped.
          { token: t1, subject: { kind: 'session', sessionId: 's-dup-token' } },
          // Duplicate subject is dropped.
          { token: t2, subject: { kind: 'bot', botId: 'bot-1' } },
          // Over-length path is dropped without rejecting the whole target.
          { token: t2, subject: { kind: 'project', path: `/${'a'.repeat(1025)}` } },
          // Over-length id is dropped.
          { token: t2, subject: { kind: 'task', taskId: 't'.repeat(201) } },
          // Unknown subject kind is dropped.
          { token: t2, subject: { kind: 'future', id: 'x' } },
          { token: t2, subject: { kind: 'project', path: '/Users/dev/kettu' } },
          { token: t3, subject: { kind: 'session', sessionId: 's-1' } },
          // Fourth valid entry exceeds MAX_FOLLOWS (3) and is dropped.
          { token: t4, subject: { kind: 'task', taskId: 'task-1' } },
        ],
      },
    })
    expect(parsed).toEqual({
      apns,
      activity: {
        version: 4,
        follows: [
          { token: t1, subject: { kind: 'bot', botId: 'bot-1' } },
          { token: t2, subject: { kind: 'project', path: '/Users/dev/kettu' } },
          { token: t3, subject: { kind: 'session', sessionId: 's-1' } },
        ],
      },
    })
    // Non-array or all-invalid follows never rejects an otherwise valid target.
    expect(parsePushTarget({ apns, activity: { version: 4, follows: 'bad' } })).toEqual({
      apns,
      activity: { version: 4 },
    })
    expect(parsePushTarget({ apns, activity: { follows: [{ bad: true }] } })).toEqual({ apns })
  })

  it('keeps old/new phone and host compatibility in both directions for v4 and follows', () => {
    const apns = { token: 'a1'.repeat(32), environment: 'production' as const }
    const start = 'b2'.repeat(32)
    const update = 'c3'.repeat(32)
    const followToken = '11'.repeat(32)

    // Old phone (v1/v2/v3, no follows) -> new host: target valid, running rows disabled.
    for (const version of [undefined, LIVE_ACTIVITY_V1, LIVE_ACTIVITY_V2, LIVE_ACTIVITY_V3]) {
      const target = parsePushTarget({
        apns,
        activity: { start, update, ...(version === undefined ? {} : { version }) },
      })
      expect(target).toEqual({
        apns,
        activity: { start, update, ...(version === undefined ? {} : { version }) },
      })
      expect(supportsRunningRowsActivity({ target, choices: DEFAULT_CHOICES })).toBe(false)
    }

    // New phone (v4 + follows) -> new host: running rows enabled (unless opted out).
    const v4Wire = {
      apns,
      activity: {
        start,
        update,
        version: LIVE_ACTIVITY_V4,
        follows: [{ token: followToken, subject: { kind: 'session' as const, sessionId: 's-1' } }],
      },
    }
    const parsedV4 = parsePushTarget(v4Wire)!
    expect(parsedV4.activity?.follows).toHaveLength(1)
    expect(supportsRunningRowsActivity({ target: parsedV4, choices: DEFAULT_CHOICES })).toBe(true)
    expect(
      supportsRunningRowsActivity({
        target: parsedV4,
        choices: { ...DEFAULT_CHOICES, liveActivityProgress: false },
      }),
    ).toBe(false)

    // New phone -> old host (simulated v3 parser ignoring unknown `follows` field):
    // target remains valid with `apns`, `start`, `update`, and `version: 4` (<= MAX_ACTIVITY_VERSION).
    const oldHostView = {
      apns: v4Wire.apns,
      activity: {
        start: v4Wire.activity.start,
        update: v4Wire.activity.update,
        version: v4Wire.activity.version,
      },
    }
    expect(parsePushTarget(oldHostView)).toEqual(oldHostView)

    // Persisted followEnds only keep entries matching current follows, and drop bad entries leniently.
    const stored = parseDevicePush({
      target: parsedV4,
      choices: {},
      followEnds: [
        {
          token: followToken,
          subject: { kind: 'session', sessionId: 's-1' },
          endAt: 123456,
          phase: 'done',
        },
        {
          token: '99'.repeat(32),
          subject: { kind: 'session', sessionId: 'orphan' },
          endAt: 123456,
        },
        { token: followToken, subject: { kind: 'session', sessionId: 's-1' }, endAt: -1 },
      ],
    })
    expect(stored?.followEnds).toEqual([
      {
        token: followToken,
        subject: { kind: 'session', sessionId: 's-1' },
        endAt: 123456,
        phase: 'done',
      },
    ])

    // Persisted followActive keeps only matching active follows, drops orphans and entries already in followEnds.
    const followToken2 = '66'.repeat(32)
    const parsedTwo = parsePushTarget({
      ...v4Wire,
      activity: {
        ...v4Wire.activity,
        follows: [
          { token: followToken, subject: { kind: 'session', sessionId: 's-1' } },
          { token: followToken2, subject: { kind: 'bot', botId: 'bot-1' } },
        ],
      },
    })!
    const storedWithActive = parseDevicePush({
      target: parsedTwo,
      choices: {},
      followEnds: [
        {
          token: followToken,
          subject: { kind: 'session', sessionId: 's-1' },
          endAt: 123456,
          phase: 'done',
        },
      ],
      followActive: [
        { token: followToken, subject: { kind: 'session', sessionId: 's-1' } },
        { token: followToken2, subject: { kind: 'bot', botId: 'bot-1' } },
        { token: followToken2, subject: { kind: 'bot', botId: 'bot-1' } },
        { token: '99'.repeat(32), subject: { kind: 'session', sessionId: 'orphan' } },
      ],
    })
    expect(storedWithActive?.followActive).toEqual([
      { token: followToken2, subject: { kind: 'bot', botId: 'bot-1' } },
    ])
  })
})
