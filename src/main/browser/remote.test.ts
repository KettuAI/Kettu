import { describe, expect, it, vi } from 'vitest'
import type { BrowserCallAnswer, BrowserForward } from '@shared/browser'
import { sessionKey } from '@shared/session-keys'
import { forwardedUrl, parseDeviceCall, RemoteBrowser, unmapped } from './remote'

const HOST_ID = '0123456789abcdef0123456789abcdef'
const HOST_B = 'fedcba9876543210fedcba9876543210'

function makeRemote(
  forwardImpl: (
    hostId: string,
    sessionId: string,
    forward: BrowserForward,
  ) => Promise<number | null>,
) {
  const run = vi.fn(
    async (
      _callId,
      _sessionId,
      _tool,
      args: Record<string, unknown>,
    ): Promise<BrowserCallAnswer> => ({
      result: {
        text: `Opened ${String(args.url ?? '')}`,
        value: { url: String(args.url ?? '') },
      },
    }),
  )
  const forward = vi.fn(forwardImpl)
  const closeForwards = vi.fn()
  const request = vi.fn<(hostId: string, method: string, params: unknown) => boolean>(() => true)
  const remote = new RemoteBrowser({
    run,
    forward,
    closeForwards,
    answerOrigin: vi.fn(),
    request,
    turnEnded: vi.fn(),
    askAnswered: vi.fn(),
    log: vi.fn(),
  })
  return { remote, run, forward, closeForwards, request }
}

describe('parseDeviceCall', () => {
  it('accepts valid companion forwards and rejects malformed or excessive ones', () => {
    const valid = parseDeviceCall({
      callId: 1,
      sessionId: 's1',
      tool: 'browser_navigate',
      args: { url: 'http://localhost:3100/', forward_ports: [8080, 9000] },
      projectPath: '/proj',
      forward: { host: 'localhost', port: 3100 },
      forwards: [
        { host: 'localhost', port: 8080 },
        { host: 'localhost', port: 9000 },
      ],
    })
    expect(valid?.forwards).toEqual([
      { host: 'localhost', port: 8080 },
      { host: 'localhost', port: 9000 },
    ])

    // Rejects invalid port or non-loopback host in forwards.
    expect(
      parseDeviceCall({
        callId: 1,
        sessionId: 's1',
        tool: 'browser_navigate',
        args: { url: 'http://localhost:3100/' },
        projectPath: '/proj',
        forward: { host: 'localhost', port: 3100 },
        forwards: [{ host: 'example.com', port: 8080 }],
      }),
    ).toBeNull()

    // Rejects more than MAX_COMPANION_FORWARDS entries.
    expect(
      parseDeviceCall({
        callId: 1,
        sessionId: 's1',
        tool: 'browser_navigate',
        args: { url: 'http://localhost:3100/' },
        projectPath: '/proj',
        forward: { host: 'localhost', port: 3100 },
        forwards: Array.from({ length: 9 }, (_, i) => ({ host: 'localhost', port: 8000 + i })),
      }),
    ).toBeNull()

    // 正确解析 allowTarget 与 isolated 字段，并拒绝非法类型。
    const selectCall = parseDeviceCall({
      callId: 2,
      sessionId: 's1',
      tool: 'browser_select_target',
      args: { target: 'test2' },
      projectPath: '/proj',
      allowTarget: 'prof-test2',
      isolated: true,
    })
    expect(selectCall).toMatchObject({
      tool: 'browser_select_target',
      allowTarget: 'prof-test2',
      isolated: true,
    })
    expect(
      parseDeviceCall({
        callId: 3,
        sessionId: 's1',
        tool: 'browser_select_target',
        args: { target: 'test2' },
        projectPath: '/proj',
        isolated: 'yes',
      }),
    ).toBeNull()
  })
})

describe('forwardedUrl and unmapped', () => {
  it('keeps the original origin when bound on the same port and rewrites [::1] to 127.0.0.1', () => {
    expect(forwardedUrl('http://localhost:3100/app', 3100)).toEqual({
      url: 'http://localhost:3100/app',
      mapping: { local: 'http://localhost:3100', remote: 'http://localhost:3100' },
    })
    expect(forwardedUrl('http://[::1]:3100/app', 3100)).toEqual({
      url: 'http://127.0.0.1:3100/app',
      mapping: { local: 'http://127.0.0.1:3100', remote: 'http://[::1]:3100' },
    })
    expect(
      unmapped('fetch http://localhost:61237/api and http://localhost:612370/x', [
        { local: 'http://localhost:61237', remote: 'http://localhost:3100' },
      ]),
    ).toBe('fetch http://localhost:3100/api and http://localhost:612370/x')
  })
})

describe('RemoteBrowser forwarding', () => {
  it('forwards main and companion ports, preserving exact ports when locally free', async () => {
    const { remote, run, forward, request } = makeRemote(async (_h, _s, fwd) => fwd.port)

    await remote.call(HOST_ID, {
      callId: 10,
      sessionId: 's1',
      tool: 'browser_navigate',
      args: { url: 'http://localhost:3100/app', forward_ports: [8080] },
      projectPath: '/proj',
      forward: { host: 'localhost', port: 3100 },
      forwards: [{ host: 'localhost', port: 8080 }],
    })

    expect(forward).toHaveBeenCalledTimes(2)
    expect(forward).toHaveBeenNthCalledWith(1, HOST_ID, 's1', { host: 'localhost', port: 3100 })
    expect(forward).toHaveBeenNthCalledWith(2, HOST_ID, 's1', { host: 'localhost', port: 8080 })
    expect(run.mock.calls[0]?.[3]).toMatchObject({ url: 'http://localhost:3100/app' })
    expect(request).toHaveBeenCalledWith(HOST_ID, 'browser.answer', {
      callId: 10,
      answer: {
        result: {
          text: 'Opened http://localhost:3100/app',
          value: { url: 'http://localhost:3100/app' },
        },
      },
    })
  })

  it('unmaps fallback ports and notes when a companion port had to fall back locally', async () => {
    const { remote, request } = makeRemote(async (_h, _s, fwd) =>
      fwd.port === 3100 ? 61237 : 54321,
    )

    await remote.call(HOST_ID, {
      callId: 11,
      sessionId: 's1',
      tool: 'browser_navigate',
      args: { url: 'http://localhost:3100/', forward_ports: [8080] },
      projectPath: '/proj',
      forward: { host: 'localhost', port: 3100 },
      forwards: [{ host: 'localhost', port: 8080 }],
    })

    const answer = request.mock.calls[0]?.[2] as {
      answer: { result: { text: string; value: { url: string } } }
    }
    expect(answer.answer.result.value.url).toBe('http://localhost:3100/')
    expect(answer.answer.result.text).toContain('Opened http://localhost:3100/')
    expect(answer.answer.result.text).toContain(
      'local port 8080 was busy, so remote port 8080 is forwarded on 127.0.0.1:54321',
    )
  })

  it('rejects companion forwards that were not declared in forward_ports or mismatch host', async () => {
    const { remote, forward, request } = makeRemote(async (_h, _s, fwd) => fwd.port)

    await remote.call(HOST_ID, {
      callId: 12,
      sessionId: 's1',
      tool: 'browser_navigate',
      args: { url: 'http://localhost:3100/', forward_ports: [8080] },
      projectPath: '/proj',
      forward: { host: 'localhost', port: 3100 },
      forwards: [{ host: 'localhost', port: 9999 }],
    })

    expect(forward).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledWith(HOST_ID, 'browser.answer', {
      callId: 12,
      answer: { error: { code: 'invalid', message: expect.stringMatching(/companion forwards/i) } },
    })
  })

  it('closes forwards when the browser pane closes while preserving host ownership until removal', async () => {
    const { remote, closeForwards } = makeRemote(async (_h, _s, fwd) => fwd.port)

    await remote.call(HOST_ID, {
      callId: 13,
      sessionId: 's1',
      tool: 'browser_navigate',
      args: { url: 'http://localhost:3100/' },
      projectPath: '/proj',
      forward: { host: 'localhost', port: 3100 },
    })

    const scopedS1 = sessionKey(HOST_ID, 's1')
    remote.pageClosed(scopedS1)
    expect(closeForwards).toHaveBeenCalledWith(HOST_ID, 's1')
    expect(remote.hostOf(scopedS1)).toBe(HOST_ID)

    remote.pageRemoved(scopedS1)
    expect(remote.hostOf(scopedS1)).toBe(HOST_ID)
    expect(remote.sessionsOf(HOST_ID)).toEqual([])
  })

  it('forwards allowTarget and isolated flags for browser_select_target calls', async () => {
    const { remote, run } = makeRemote(async (_h, _s, fwd) => fwd.port)

    await remote.call(HOST_ID, {
      callId: 14,
      sessionId: 'bot-work-1',
      tool: 'browser_select_target',
      args: { target: 'test2' },
      projectPath: '/proj',
      allowTarget: 'prof-test2',
      isolated: true,
    })

    expect(run).toHaveBeenCalledWith(
      14,
      sessionKey(HOST_ID, 'bot-work-1'),
      'browser_select_target',
      { target: 'test2' },
      expect.any(String),
      expect.any(Function),
      undefined,
      { allowTarget: 'prof-test2', isolated: true },
    )
  })

  it('rejects cross-host browser_upload_file with unavailable guidance to browser_ask_user (#4602)', async () => {
    const { remote, run, request } = makeRemote(async (_h, _s, fwd) => fwd.port)

    await remote.call(HOST_ID, {
      callId: 15,
      sessionId: 's-remote',
      tool: 'browser_upload_file',
      args: { selector: 'input[type="file"]', paths: ['/etc/hosts'] },
      projectPath: '/proj',
    })

    expect(run).not.toHaveBeenCalled()
    expect(request).toHaveBeenLastCalledWith(HOST_ID, 'browser.answer', {
      callId: 15,
      answer: {
        error: {
          code: 'unavailable',
          message: expect.stringContaining('browser_ask_user'),
        },
      },
    })
  })

  it('preserves image and imageMimeType when unmapping forwarded URLs on screenshots', async () => {
    const { remote, run, request } = makeRemote(async () => 61237)
    const jpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64')

    await remote.call(HOST_ID, {
      callId: 16,
      sessionId: 's-shot',
      tool: 'browser_navigate',
      args: { url: 'http://localhost:3100/' },
      projectPath: '/proj',
      forward: { host: 'localhost', port: 3100 },
    })

    run.mockResolvedValueOnce({
      result: {
        text: 'Took a screenshot of the page at http://localhost:61237/app.',
        value: { url: 'http://localhost:61237/app', title: 'App' },
        image: jpegBase64,
        imageMimeType: 'image/jpeg',
      },
    })

    await remote.call(HOST_ID, {
      callId: 17,
      sessionId: 's-shot',
      tool: 'browser_take_screenshot',
      args: {},
      projectPath: '/proj',
    })

    expect(request).toHaveBeenLastCalledWith(HOST_ID, 'browser.answer', {
      callId: 17,
      answer: {
        result: {
          text: 'Took a screenshot of the page at http://localhost:3100/app.',
          value: { url: 'http://localhost:3100/app', title: 'App' },
          image: jpegBase64,
          imageMimeType: 'image/jpeg',
        },
      },
    })
  })

  it('isolates duplicate sessionIds across paired remote hosts and strips scope on wire (#11158)', async () => {
    const answerOrigin = vi.fn()
    const turnEnded = vi.fn()
    const askAnswered = vi.fn()
    const run = vi.fn(
      async (
        _callId: number,
        sessionId: string,
        _tool: string,
        args: Record<string, unknown>,
      ): Promise<BrowserCallAnswer> => ({
        result: {
          text: `Opened ${String(args.url ?? '')} for ${sessionId}`,
          value: { url: String(args.url ?? '') },
        },
      }),
    )
    const forward = vi.fn(async (hostId: string) => (hostId === HOST_ID ? 61111 : 62222))
    const closeForwards = vi.fn()
    const request = vi.fn<(hostId: string, method: string, params: unknown) => boolean>(() => true)
    const remote = new RemoteBrowser({
      run,
      forward,
      closeForwards,
      answerOrigin,
      request,
      turnEnded,
      askAnswered,
      log: vi.fn(),
    })

    const scopedA = sessionKey(HOST_ID, 'shared-sess-1')
    const scopedB = sessionKey(HOST_B, 'shared-sess-1')

    // Local + HOST_ID + HOST_B all use identical raw sessionId 'shared-sess-1'.
    expect(remote.claimLocal('shared-sess-1')).toBe(true)

    await remote.call(HOST_ID, {
      callId: 101,
      sessionId: 'shared-sess-1',
      tool: 'browser_navigate',
      args: { url: 'http://localhost:3000/' },
      projectPath: '/repo-a',
      forward: { host: 'localhost', port: 3000 },
    })
    await remote.call(HOST_B, {
      callId: 102,
      sessionId: 'shared-sess-1',
      tool: 'browser_navigate',
      args: { url: 'http://localhost:4000/' },
      projectPath: '/repo-b',
      forward: { host: 'localhost', port: 4000 },
    })

    // Both remote hosts ran with distinct host-scoped keys and neither collided with local.
    expect(run.mock.calls[0]?.[1]).toBe(scopedA)
    expect(run.mock.calls[1]?.[1]).toBe(scopedB)
    expect(remote.hostOf(scopedA)).toBe(HOST_ID)
    expect(remote.hostOf(scopedB)).toBe(HOST_B)
    expect(remote.hostOf('shared-sess-1')).toBeNull()

    // Wire calls back to remote hosts carry raw sessionId without kettu-host prefix.
    expect(remote.originAsked({ id: 7, sessionId: scopedB, origin: 'https://example.com' })).toBe(
      true,
    )
    expect(request).toHaveBeenLastCalledWith(HOST_B, 'browser.origin', {
      sessionId: 'shared-sess-1',
      requestId: 7,
      origin: 'https://example.com',
    })

    expect(remote.handedBack(scopedA, 1500)).toBe(true)
    expect(request).toHaveBeenLastCalledWith(HOST_ID, 'browser.handedBack', {
      sessionId: 'shared-sess-1',
      durationMs: 1500,
    })

    // Inbound host events route strictly to that host's scoped browser page.
    remote.originDecided(HOST_B, {
      sessionId: 'shared-sess-1',
      requestId: 7,
      decision: 'session',
    })
    expect(answerOrigin).toHaveBeenCalledWith(scopedB, 7, 'session')

    remote.browserEvent(HOST_A_OR_ID(), {
      type: 'browser.turnEnded',
      sessionId: 'shared-sess-1',
    })
    expect(turnEnded).toHaveBeenCalledWith(scopedA)

    remote.pageRemoved(scopedA)
    expect(closeForwards).toHaveBeenCalledWith(HOST_ID, 'shared-sess-1')
    expect(remote.hostOf(scopedB)).toBe(HOST_B)

    function HOST_A_OR_ID(): string {
      return HOST_ID
    }
  })
})
