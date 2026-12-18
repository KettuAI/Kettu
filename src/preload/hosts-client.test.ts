import { describe, expect, it, vi } from 'vitest'
import { MAIN_ONLY_REMOTE_METHODS } from '@shared/host-sessions'
import { HostsClient } from './hosts-client'
import type { ClientPort } from './port-client'

const HOST_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const HOST_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

interface MockPort extends ClientPort {
  posted: unknown[]
  closed: boolean
  emit(data: unknown): void
  triggerClose(): void
}

function makePort(): MockPort {
  const port: MockPort = {
    posted: [],
    closed: false,
    onmessage: null,
    onclose: null,
    postMessage(message: unknown) {
      this.posted.push(message)
    },
    start: vi.fn(),
    close() {
      this.closed = true
    },
    emit(data: unknown) {
      this.onmessage?.({ data })
    },
    triggerClose() {
      this.onclose?.()
    },
  }
  return port
}

function makeHarness(withEventPort = true, limitMs?: (method: string) => number | null) {
  let onPort: ((port: ClientPort) => void) | null = null
  let onEventPort: ((port: ClientPort) => void) | null = null
  const requestPort = vi.fn()
  const client = new HostsClient({
    requestPort,
    onPort: (listener) => {
      onPort = listener
    },
    ...(withEventPort
      ? {
          onEventPort: (listener) => {
            onEventPort = listener
          },
        }
      : {}),
    ...(limitMs ? { limitMs } : {}),
  })
  return {
    client,
    requestPort,
    attachMain: () => {
      const port = makePort()
      onPort?.(port)
      return port
    },
    attachDirect: () => {
      const port = makePort()
      onEventPort?.(port)
      return port
    },
  }
}

describe('HostsClient direct remote RPC routing', () => {
  it('routes eligible methods over the direct port when open and keeps MAIN_ONLY_REMOTE_METHODS on main', async () => {
    const h = makeHarness()
    h.client.onSession(() => {})
    const mainPort = h.attachMain()
    const directPort = h.attachDirect()

    mainPort.emit({ kind: 'open', hostId: HOST_A })

    // Eligible heavy RPCs go directly over eventPort, bypassing main.
    const openReq = h.client.request(HOST_A, 'sessions.open', { sessionId: 's1' })
    const listReq = h.client.request(HOST_A, 'files.list', { projectPath: '/repo' })

    expect(mainPort.posted).toHaveLength(0)
    expect(directPort.posted).toHaveLength(2)

    const first = directPort.posted[0] as {
      hostId: string
      message: { id: number; method: string }
    }
    const second = directPort.posted[1] as {
      hostId: string
      message: { id: number; method: string }
    }
    expect(first.message.method).toBe('sessions.open')
    expect(second.message.method).toBe('files.list')

    directPort.emit({
      kind: 'message',
      hostId: HOST_A,
      message: { type: 'response', id: first.message.id, result: { session: { id: 's1' } } },
    })
    directPort.emit({
      kind: 'message',
      hostId: HOST_A,
      message: { type: 'response', id: second.message.id, result: { entries: [] } },
    })

    await expect(openReq).resolves.toEqual({ session: { id: 's1' } })
    await expect(listReq).resolves.toEqual({ entries: [] })

    // Every MAIN_ONLY_REMOTE_METHODS call MUST go over mainPort even when directPort is connected.
    for (const method of MAIN_ONLY_REMOTE_METHODS) {
      mainPort.posted.length = 0
      directPort.posted.length = 0
      const req = h.client.request(HOST_A, method, {})
      expect(directPort.posted).toHaveLength(0)
      expect(mainPort.posted).toHaveLength(1)
      const sent = mainPort.posted[0] as { message: { id: number } }
      // A spoofed response on directPort for a main-port request is ignored.
      directPort.emit({
        kind: 'message',
        hostId: HOST_A,
        message: { type: 'response', id: sent.message.id, result: { spoofed: true } },
      })
      mainPort.emit({
        kind: 'message',
        hostId: HOST_A,
        message: { type: 'response', id: sent.message.id, result: { fromMain: true } },
      })
      await expect(req).resolves.toEqual({ fromMain: true })
    }
  })

  it('falls back to main when direct port is absent, closed, or host is not yet open', async () => {
    // 1. No onEventPort (web / test mode)
    const noDirect = makeHarness(false)
    noDirect.client.onSession(() => {})
    const mainOnly = noDirect.attachMain()
    mainOnly.emit({ kind: 'open', hostId: HOST_A })

    const fallbackReq = noDirect.client.request(HOST_A, 'sessions.open', { sessionId: 's1' })
    expect(mainOnly.posted).toHaveLength(1)
    const sent = mainOnly.posted[0] as { message: { id: number } }
    mainOnly.emit({
      kind: 'message',
      hostId: HOST_A,
      message: { type: 'response', id: sent.message.id, result: { ok: true } },
    })
    await expect(fallbackReq).resolves.toEqual({ ok: true })

    // 2. Host not yet open (e.g. connecting hold window in HostSessions) -> uses main port.
    const h = makeHarness(true)
    h.client.onSession(() => {})
    const mainPort = h.attachMain()
    const directPort = h.attachDirect()

    const connectingReq = h.client.request(HOST_A, 'sessions.open', { sessionId: 's-conn' })
    expect(directPort.posted).toHaveLength(0)
    expect(mainPort.posted).toHaveLength(1)
    const connSent = mainPort.posted[0] as { message: { id: number } }
    mainPort.emit({
      kind: 'message',
      hostId: HOST_A,
      message: { type: 'response', id: connSent.message.id, result: { held: true } },
    })
    await expect(connectingReq).resolves.toEqual({ held: true })

    // 3. After direct port closes, new requests seamlessly fall back to main.
    mainPort.emit({ kind: 'open', hostId: HOST_A })
    directPort.triggerClose()
    expect(directPort.closed).toBe(true)

    mainPort.posted.length = 0
    const afterCloseReq = h.client.request(HOST_A, 'sessions.page', { sessionId: 's1' })
    expect(mainPort.posted).toHaveLength(1)
    const afterSent = mainPort.posted[0] as { message: { id: number } }
    mainPort.emit({
      kind: 'message',
      hostId: HOST_A,
      message: { type: 'response', id: afterSent.message.id, result: { page: 1 } },
    })
    await expect(afterCloseReq).resolves.toEqual({ page: 1 })
  })

  it('rejects pending direct requests with host_offline on host close, direct port close, or replacement', async () => {
    const h = makeHarness()
    h.client.onSession(() => {})
    const mainPort = h.attachMain()
    const directPort = h.attachDirect()

    mainPort.emit({ kind: 'open', hostId: HOST_A })
    mainPort.emit({ kind: 'open', hostId: HOST_B })

    const reqA = h.client.request(HOST_A, 'sessions.page', {})
    const reqB = h.client.request(HOST_B, 'sessions.page', {})
    const mainReqA = h.client.request(HOST_A, 'sessions.list', {})

    // Host A closes -> only direct reqA rejects immediately; reqB stays pending.
    mainPort.emit({ kind: 'closed', hostId: HOST_A })
    await expect(reqA).rejects.toMatchObject({ code: 'host_offline' })

    // Replacing the direct port (e.g. remote-host restart) rejects remaining direct reqB, not mainReqA.
    const nextDirect = h.attachDirect()
    expect(directPort.closed).toBe(true)
    await expect(reqB).rejects.toMatchObject({ code: 'host_offline' })

    const mainSent = mainPort.posted[0] as { message: { id: number } }
    mainPort.emit({
      kind: 'message',
      hostId: HOST_A,
      message: { type: 'response', id: mainSent.message.id, result: [] },
    })
    await expect(mainReqA).resolves.toEqual([])

    // Subsequent open requests use the replacement direct port.
    const reqB2 = h.client.request(HOST_B, 'sessions.blob', { hash: 'abc' })
    expect(nextDirect.posted).toHaveLength(1)
    const sentB2 = nextDirect.posted[0] as { message: { id: number } }
    nextDirect.emit({
      kind: 'message',
      hostId: HOST_B,
      message: { type: 'response', id: sentB2.message.id, result: { ok: true } },
    })
    await expect(reqB2).resolves.toEqual({ ok: true })
  })

  it('rejects queued, direct, and main remote requests with timeout when limitMs elapses', async () => {
    vi.useFakeTimers()
    try {
      const h = makeHarness(true, (method) =>
        method === 'agents.update' ? null : method === 'permissions.respond' ? 30_000 : 120_000,
      )
      h.client.onSession(() => {})

      // 1. Queued request before main port arrives times out and is not posted when main attaches.
      const queuedReq = h.client.request(HOST_A, 'permissions.respond', {
        sessionId: 's1',
        requestId: 'r0',
        optionId: 'allow',
      })
      const queuedCheck = expect(queuedReq).rejects.toMatchObject({ code: 'timeout' })
      await vi.advanceTimersByTimeAsync(30_000)
      await queuedCheck

      const mainPort = h.attachMain()
      const directPort = h.attachDirect()
      expect(mainPort.posted).toHaveLength(0)

      mainPort.emit({ kind: 'open', hostId: HOST_A })

      // 2. Direct in-flight request times out and ignores any late response.
      const directReq = h.client.request(HOST_A, 'permissions.respond', {
        sessionId: 's1',
        requestId: 'r1',
        optionId: 'allow',
      })
      const directSent = directPort.posted[0] as { message: { id: number } }
      // 3. Main-only in-flight request times out at its own limit.
      const mainReq = h.client.request(HOST_A, 'sessions.list', {})
      // 4. Unlimited method (limitMs returns null) stays pending past all timers.
      const unlimitedReq = h.client.request(HOST_A, 'agents.update', { agentId: 'claude-code' })
      const unlimitedSent = directPort.posted[1] as { message: { id: number } }

      const directCheck = expect(directReq).rejects.toMatchObject({ code: 'timeout' })
      await vi.advanceTimersByTimeAsync(30_000)
      await directCheck

      // Late answer for the timed-out direct request is silently dropped.
      directPort.emit({
        kind: 'message',
        hostId: HOST_A,
        message: { type: 'response', id: directSent.message.id, result: { late: true } },
      })

      const mainCheck = expect(mainReq).rejects.toMatchObject({ code: 'timeout' })
      await vi.advanceTimersByTimeAsync(90_000)
      await mainCheck

      // Unlimited request is still alive and resolves once the host answers.
      directPort.emit({
        kind: 'message',
        hostId: HOST_A,
        message: { type: 'response', id: unlimitedSent.message.id, result: { updated: true } },
      })
      await expect(unlimitedReq).resolves.toEqual({ updated: true })
    } finally {
      vi.useRealTimers()
    }
  })
})
