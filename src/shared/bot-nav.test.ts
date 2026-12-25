import { describe, expect, it } from 'vitest'
import { resolveBotSessionTargetId, resolveBotUnavailableKind } from './bot-nav'

const HOST_B = 'host-remote-b'
const HOST_C = 'host-remote-c'
const DEVICE_B = 'd'.repeat(32)

describe('resolveBotSessionTargetId', () => {
  it('restores kettu-host:<hostId>: prefix when a remote work session carries a bare botId', () => {
    expect(
      resolveBotSessionTargetId({
        bot: { botId: 'bot-1', homeHostId: null },
        sessionHostId: HOST_B,
      }),
    ).toBe(`kettu-host:${HOST_B}:bot-1`)
  })

  it('preserves an already host-scoped remote botId', () => {
    expect(
      resolveBotSessionTargetId({
        bot: { botId: `kettu-host:${HOST_B}:bot-1`, homeHostId: null },
        sessionHostId: HOST_B,
      }),
    ).toBe(`kettu-host:${HOST_B}:bot-1`)
  })

  it('prefers the authoritative requestBotId when the work request is known', () => {
    expect(
      resolveBotSessionTargetId({
        bot: { botId: 'bot-1', requestId: 'req-1', homeHostId: DEVICE_B },
        sessionHostId: HOST_C,
        requestBotId: `kettu-host:${HOST_B}:bot-1`,
      }),
    ).toBe(`kettu-host:${HOST_B}:bot-1`)

    // Also upgrades a raw device-prefixed botId once requestHostId is learned.
    expect(
      resolveBotSessionTargetId({
        bot: { botId: `kettu-host:${DEVICE_B}:bot-1`, requestId: 'req-1', homeHostId: DEVICE_B },
        sessionHostId: null,
        requestHostId: HOST_B,
      }),
    ).toBe(`kettu-host:${HOST_B}:bot-1`)
  })

  it('keeps local Bot work on a remote host bare when homeHostId points to this computer', () => {
    expect(
      resolveBotSessionTargetId({
        bot: { botId: 'bot-local', homeHostId: 'self-id-on-remote' },
        sessionHostId: HOST_B,
        isKnownRemoteHost: (id) => id === HOST_B,
      }),
    ).toBe('bot-local')
  })

  it('uses homeHostId when a remote session belongs to another known paired host', () => {
    expect(
      resolveBotSessionTargetId({
        bot: { botId: 'bot-on-b', homeHostId: HOST_B },
        sessionHostId: HOST_C,
        isKnownRemoteHost: (id) => id === HOST_B || id === HOST_C,
      }),
    ).toBe(`kettu-host:${HOST_B}:bot-on-b`)
  })
})

describe('resolveBotUnavailableKind', () => {
  it('returns offline when the Bot home host is away', () => {
    expect(
      resolveBotUnavailableKind({
        hostId: HOST_B,
        hostOffline: true,
        hostLoading: true,
        botsLoaded: true,
      }),
    ).toBe('offline')
  })

  it('returns loading while the owning host Bot list has not loaded yet', () => {
    expect(
      resolveBotUnavailableKind({
        hostId: HOST_B,
        hostOffline: false,
        hostLoading: true,
        botsLoaded: true,
      }),
    ).toBe('loading')
    expect(
      resolveBotUnavailableKind({
        hostId: null,
        hostOffline: false,
        hostLoading: false,
        botsLoaded: false,
      }),
    ).toBe('loading')
  })

  it('returns unavailable once loading completes without finding the Bot', () => {
    expect(
      resolveBotUnavailableKind({
        hostId: HOST_B,
        hostOffline: false,
        hostLoading: false,
        botsLoaded: true,
      }),
    ).toBe('unavailable')
    expect(
      resolveBotUnavailableKind({
        hostId: null,
        hostOffline: false,
        hostLoading: false,
        botsLoaded: true,
      }),
    ).toBe('unavailable')
  })
})
