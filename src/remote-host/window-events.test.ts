import { describe, expect, it, vi } from 'vitest'
import { MAIN_ONLY_REMOTE_METHODS, type FromHosts } from '@shared/host-sessions'
import type { PortChannel } from '@shared/port-channel'
import {
  DIRECT_REQUEST_ID_BASE,
  DIRECT_SESSION_LEARNED_TYPE,
  DirectWindowEvents,
} from './window-events'

const HOST_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const HOST_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

interface FakeWindowPort {
  channel: PortChannel<FromHosts>
  sent: FromHosts[]
  closed: boolean
  emitFromWindow(data: unknown): void
  emitClose(): void
}

function makeWindowPort(): FakeWindowPort {
  let messageListener: ((data: unknown) => void) | null = null
  let closeListener: (() => void) | null = null
  const state: FakeWindowPort = {
    sent: [],
    closed: false,
    channel: {
      send: (message) => {
        state.sent.push(message)
      },
      onMessage: (listener) => {
        messageListener = listener
      },
      onClose: (listener) => {
        closeListener = listener
      },
      close: () => {
        state.closed = true
      },
    },
    emitFromWindow: (data) => messageListener?.(data),
    emitClose: () => closeListener?.(),
  }
  return state
}

describe('DirectWindowEvents direct remote RPC routing', () => {
  it('routes eligible direct RPC requests and responses directly to the asking window, bypassing main', () => {
    const forwarded: {
      hostId: string
      message: { type: 'request'; id: number; method: string; params: unknown }
    }[] = []
    const events = new DirectWindowEvents({
      forwardRequest: (hostId, message) => {
        forwarded.push({ hostId, message })
        return true
      },
    })
    events.setEnabled(true)

    const win1 = makeWindowPort()
    const win2 = makeWindowPort()
    events.connectWindow(1, win1.channel)
    events.connectWindow(2, win2.channel)

    // Both windows use the same client request id (1) simultaneously.
    win1.emitFromWindow({
      hostId: HOST_A,
      message: { type: 'request', id: 1, method: 'files.list', params: { projectPath: '/repo' } },
    })
    win2.emitFromWindow({
      kind: 'request',
      hostId: HOST_A,
      message: { type: 'request', id: 1, method: 'git.status', params: { projectPath: '/repo' } },
    })

    expect(forwarded).toHaveLength(2)
    expect(forwarded[0]!.message.id).toBeGreaterThanOrEqual(DIRECT_REQUEST_ID_BASE)
    expect(forwarded[1]!.message.id).toBe(forwarded[0]!.message.id + 1)
    expect(events.pendingRequestCount).toBe(2)

    const toMain = vi.fn()
    events.dispatch(
      HOST_A,
      { type: 'response', id: forwarded[0]!.message.id, result: { files: ['a.ts'] } },
      toMain,
    )
    events.dispatch(
      HOST_A,
      { type: 'response', id: forwarded[1]!.message.id, result: { clean: true } },
      toMain,
    )

    // Neither multi-MB response ever reaches main.
    expect(toMain).not.toHaveBeenCalled()
    expect(events.pendingRequestCount).toBe(0)

    // Each window receives only its own reply with its original client id.
    expect(win1.sent).toEqual([
      {
        kind: 'message',
        hostId: HOST_A,
        message: { type: 'response', id: 1, result: { files: ['a.ts'] } },
      },
    ])
    expect(win2.sent).toEqual([
      {
        kind: 'message',
        hostId: HOST_A,
        message: { type: 'response', id: 1, result: { clean: true } },
      },
    ])

    // Main-originated responses (id < DIRECT_REQUEST_ID_BASE) still pass through to main.
    events.dispatch(HOST_A, { type: 'response', id: 42, result: { ok: true } }, toMain)
    expect(toMain).toHaveBeenCalledTimes(1)
    expect(toMain).toHaveBeenCalledWith({ type: 'response', id: 42, result: { ok: true } })
  })

  it('delivers sessions.open and sessions.snapshot directly and sends only sessionId metadata to main', () => {
    const forwarded: { hostId: string; id: number; method: string }[] = []
    const events = new DirectWindowEvents({
      forwardRequest: (hostId, message) => {
        forwarded.push({ hostId, id: message.id, method: message.method })
        return true
      },
    })
    events.setEnabled(true)

    const win = makeWindowPort()
    events.connectWindow(1, win.channel)

    win.emitFromWindow({
      hostId: HOST_A,
      message: { type: 'request', id: 7, method: 'sessions.open', params: { sessionId: 's-open' } },
    })
    win.emitFromWindow({
      hostId: HOST_A,
      message: {
        type: 'request',
        id: 8,
        method: 'sessions.snapshot',
        params: { sessionId: 's-snap' },
      },
    })

    const toMain = vi.fn()
    const hugeEntries = [{ id: 'e1', kind: 'agent', text: 'x'.repeat(10_000) }]
    events.dispatch(
      HOST_A,
      {
        type: 'response',
        id: forwarded[0]!.id,
        result: { session: { id: 's-open' }, entries: hugeEntries },
      },
      toMain,
    )
    events.dispatch(
      HOST_A,
      {
        type: 'response',
        id: forwarded[1]!.id,
        result: { session: { id: 's-snap' }, entries: hugeEntries },
      },
      toMain,
    )

    // Window receives full payloads.
    expect(win.sent).toEqual([
      {
        kind: 'message',
        hostId: HOST_A,
        message: {
          type: 'response',
          id: 7,
          result: { session: { id: 's-open' }, entries: hugeEntries },
        },
      },
      {
        kind: 'message',
        hostId: HOST_A,
        message: {
          type: 'response',
          id: 8,
          result: { session: { id: 's-snap' }, entries: hugeEntries },
        },
      },
    ])

    // Main receives ONLY lightweight session-id notices, never thread entries.
    expect(toMain).toHaveBeenCalledTimes(2)
    expect(toMain).toHaveBeenNthCalledWith(1, {
      type: DIRECT_SESSION_LEARNED_TYPE,
      hostId: HOST_A,
      sessionId: 's-open',
    })
    expect(toMain).toHaveBeenNthCalledWith(2, {
      type: DIRECT_SESSION_LEARNED_TYPE,
      hostId: HOST_A,
      sessionId: 's-snap',
    })

    // A raw peer wire message trying to spoof direct-session-learned is dropped.
    toMain.mockClear()
    events.dispatch(
      HOST_A,
      { type: DIRECT_SESSION_LEARNED_TYPE, hostId: HOST_B, sessionId: 'spoofed' },
      toMain,
    )
    expect(toMain).not.toHaveBeenCalled()
  })

  it('rejects MAIN_ONLY_REMOTE_METHODS, unknown methods, and invalid hostIds without forwarding', () => {
    const forward = vi.fn(() => true)
    const events = new DirectWindowEvents({ forwardRequest: forward })
    events.setEnabled(true)

    const win = makeWindowPort()
    events.connectWindow(1, win.channel)

    let id = 1
    for (const method of MAIN_ONLY_REMOTE_METHODS) {
      win.emitFromWindow({
        hostId: HOST_A,
        message: { type: 'request', id: id++, method, params: {} },
      })
    }
    win.emitFromWindow({
      hostId: HOST_A,
      message: { type: 'request', id: id++, method: 'not.a.real.method', params: {} },
    })
    win.emitFromWindow({
      hostId: HOST_A,
      message: { type: 'request', id: id++, method: 'browser.navigate', params: {} },
    })
    win.emitFromWindow({
      hostId: 'not-a-valid-device-id',
      message: { type: 'request', id, method: 'sessions.open', params: {} },
    })

    expect(forward).not.toHaveBeenCalled()
    expect(events.pendingRequestCount).toBe(0)

    const methodErrors = win.sent.slice(0, MAIN_ONLY_REMOTE_METHODS.size + 2)
    for (const item of methodErrors) {
      expect(item).toMatchObject({
        kind: 'message',
        hostId: HOST_A,
        message: { type: 'error', error: { code: 'unknown_method' } },
      })
    }

    const hostIdError = win.sent[win.sent.length - 1]
    expect(hostIdError).toMatchObject({
      kind: 'message',
      hostId: 'not-a-valid-device-id',
      message: { type: 'error', error: { code: 'invalid_params' } },
    })
  })

  it('fails pending direct requests with host_offline on offline forward, hostClosed, window close, and closeAll', () => {
    let hostAOnline = true
    const forwardedIds: number[] = []
    const events = new DirectWindowEvents({
      forwardRequest: (hostId, message) => {
        if (hostId === HOST_A && !hostAOnline) return false
        forwardedIds.push(message.id)
        return true
      },
    })
    events.setEnabled(true)

    const win1 = makeWindowPort()
    const win2 = makeWindowPort()
    events.connectWindow(1, win1.channel)
    events.connectWindow(2, win2.channel)

    // Offline host fails immediately.
    hostAOnline = false
    win1.emitFromWindow({
      hostId: HOST_A,
      message: { type: 'request', id: 10, method: 'sessions.page', params: {} },
    })
    expect(win1.sent.pop()).toMatchObject({
      kind: 'message',
      hostId: HOST_A,
      message: { type: 'error', id: 10, error: { code: 'host_offline' } },
    })

    // Host A disconnects while both HOST_A and HOST_B have pending requests.
    hostAOnline = true
    win1.emitFromWindow({
      hostId: HOST_A,
      message: { type: 'request', id: 11, method: 'sessions.page', params: {} },
    })
    win1.emitFromWindow({
      hostId: HOST_B,
      message: { type: 'request', id: 12, method: 'sessions.page', params: {} },
    })
    win2.emitFromWindow({
      hostId: HOST_B,
      message: { type: 'request', id: 13, method: 'sessions.blob', params: {} },
    })

    events.hostClosed(HOST_A)
    expect(win1.sent).toContainEqual({
      kind: 'message',
      hostId: HOST_A,
      message: {
        type: 'error',
        id: 11,
        error: expect.objectContaining({ code: 'host_offline' }),
      },
    })
    expect(events.pendingRequestCount).toBe(2)

    // Window 1 closes -> its remaining HOST_B request fails and cleans up; late peer reply is dropped.
    const win1HostBDirectId = forwardedIds[1]!
    win1.emitClose()
    expect(win1.sent).toContainEqual({
      kind: 'message',
      hostId: HOST_B,
      message: {
        type: 'error',
        id: 12,
        error: expect.objectContaining({ code: 'host_offline' }),
      },
    })
    expect(events.pendingRequestCount).toBe(1)

    const toMain = vi.fn()
    events.dispatch(
      HOST_B,
      { type: 'response', id: win1HostBDirectId, result: { late: true } },
      toMain,
    )
    expect(toMain).not.toHaveBeenCalled()

    // closeAll fails remaining window 2 request and closes its port.
    events.closeAll()
    expect(win2.sent).toContainEqual({
      kind: 'message',
      hostId: HOST_B,
      message: {
        type: 'error',
        id: 13,
        error: expect.objectContaining({ code: 'host_offline' }),
      },
    })
    expect(win2.closed).toBe(true)
    expect(events.pendingRequestCount).toBe(0)
  })

  it("tells main and the windows of another computer's reminder, whose notification main closes", () => {
    const events = new DirectWindowEvents()
    events.setEnabled(true)
    const window = makeWindowPort()
    events.connectWindow(1, window.channel)
    const toMain = vi.fn()
    const message = { type: 'event', event: { type: 'reminder.changed', removedId: 'r1' } }
    events.dispatch(HOST_A, message, toMain)
    expect(toMain).toHaveBeenCalledTimes(1)
    expect(window.sent).toContainEqual({ kind: 'message', hostId: HOST_A, message })
  })

  it('routes bot.handoffSettled exclusively to main and forwards projects/bot metadata events to both main and windows', () => {
    const events = new DirectWindowEvents()
    events.setEnabled(true)
    const window = makeWindowPort()
    events.connectWindow(1, window.channel)
    const toMain = vi.fn()

    const settled = {
      type: 'event',
      event: {
        type: 'bot.handoffSettled',
        handoffId: 'ho-1',
        botId: 'bot-1',
        botName: 'Worker',
        botHandle: 'worker',
        status: 'completed',
        summary: 'All done',
        endedAt: 1000,
      },
    }
    events.dispatch(HOST_A, settled, toMain)
    expect(toMain).toHaveBeenCalledTimes(1)
    expect(toMain).toHaveBeenLastCalledWith(settled)
    expect(window.sent).toHaveLength(0)

    for (const type of ['projects.changed', 'bot.changed', 'bot.removed'] as const) {
      toMain.mockClear()
      window.sent.length = 0
      const msg = { type: 'event', event: { type, botId: 'bot-1', projects: [] } }
      events.dispatch(HOST_A, msg, toMain)
      expect(toMain).toHaveBeenCalledWith(msg)
      expect(window.sent).toEqual([{ kind: 'message', hostId: HOST_A, message: msg }])
    }
  })
})
