import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ClientRequestConstructorOptions, Session } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseInlineCodeWebUrl } from '@shared/inline-code-url'
import {
  createNetIconFetch,
  linkIconUrl,
  linkIconUrls,
  MAX_ICON_BYTES,
  MAX_ICON_REDIRECTS,
  pickFavicon,
  SiteIcons,
  type IconFetch,
  type NetIconRequest,
  type NetIconResponse,
} from './site-icons'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function pngResponse(): Response {
  return new Response(TINY_PNG, {
    status: 200,
    headers: { 'content-type': 'image/png' },
  })
}

function redirectResponse(location: string | null, status = 302): Response {
  const headers = new Headers()
  if (location !== null) headers.set('location', location)
  return new Response(null, { status, headers })
}

async function openSiteIcons(fetcher: IconFetch) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-site-icons-'))
  tempDirs.push(dir)
  const events: unknown[] = []
  const siteIcons = SiteIcons.open(dir, {
    fetch: fetcher,
    changed: (event) => events.push(event),
  })
  await siteIcons.ready
  return { siteIcons, events }
}

describe('site icon private-network privacy boundary', () => {
  const privateInlineCodes = [
    'http://192.168.10.12',
    '192.168.10.12:8080',
    'http://10.0.0.5/admin',
    'http://172.16.0.1:9000',
    'http://127.0.0.1:4173',
    '127.0.0.1:4173',
    'http://localhost:5173',
    'localhost:3000',
    'http://app.localhost:3000',
    'http://[::1]:3000',
    '[::1]:3000',
    'http://[fd00::1]:8080',
    'http://[fe80::1]',
    'http://nas.local:5000',
    'http://router.lan',
    'http://intranet',
    'http://mybox.internal',
    'http://8.8.8.8',
  ]

  it('never builds external favicon service URLs for private, LAN, IP, or intranet inline-code URLs', () => {
    for (const raw of privateInlineCodes) {
      const parsed = parseInlineCodeWebUrl(raw)
      expect(parsed, raw).not.toBeNull()
      expect(linkIconUrls(parsed!), `${raw} -> ${parsed}`).toEqual([])
      expect(linkIconUrl(parsed!), `${raw} -> ${parsed}`).toBeNull()
    }
  })

  it('resolves external favicon service URLs only for public ICANN domains', () => {
    const parsed = parseInlineCodeWebUrl('https://docs.example.com/guide')
    expect(parsed).toBe('https://docs.example.com/guide')
    expect(linkIconUrls(parsed!)).toEqual([
      'https://www.google.com/s2/favicons?domain=docs.example.com&sz=64',
      'https://www.google.com/s2/favicons?domain=example.com&sz=64',
    ])
  })
})

describe('SiteIcons SSRF redirect guard', () => {
  it('blocks private and loopback favicon URLs from public pages including IPv4-mapped IPv6 and trailing-dot forms', () => {
    const blocked = [
      'http://127.0.0.1:8080/icon.png',
      'http://127.0.0.2/icon.png',
      'http://127.1/icon.png',
      'http://localhost/icon.png',
      'http://localhost./icon.png',
      'http://sub.localhost./icon.png',
      'http://0.0.0.0/icon.png',
      'http://[::1]/icon.png',
      'http://[0:0:0:0:0:0:0:1]/icon.png',
      'http://[::ffff:127.0.0.1]/icon.png',
      'http://[::ffff:192.168.1.1]/icon.png',
      'http://[::ffff:169.254.169.254]/icon.png',
      'http://192.168.1.1/icon.png',
      'http://10.0.0.1/icon.png',
      'http://172.16.0.1/icon.png',
      'http://169.254.169.254/latest/meta-data',
      'http://100.100.100.200/latest/meta-data',
      'http://[fd00::1]/icon.png',
      'http://[fe80::1]/icon.png',
    ]

    for (const candidate of blocked) {
      expect(pickFavicon([candidate], 'https://public.example/'), candidate).toBeNull()
    }

    // Local pages may still pick icons on private/local hosts.
    expect(pickFavicon(['http://127.0.0.1:3000/favicon.ico'], 'http://localhost:3000/')).toBe(
      'http://127.0.0.1:3000/favicon.ico',
    )
  })

  it('loads direct public favicons and follows public-to-public redirect chains including relative Location', async () => {
    const seen: Array<{ url: string; redirect: RequestInit['redirect'] }> = []
    const fetcher = vi.fn<IconFetch>(async (url, init) => {
      seen.push({ url, redirect: init.redirect })
      if (url === 'https://public.example/icon') {
        return redirectResponse('/assets/favicon.png', 302)
      }
      if (url === 'https://public.example/assets/favicon.png') {
        return redirectResponse('https://cdn.public.example/icons/site.png', 301)
      }
      return pngResponse()
    })

    const { siteIcons } = await openSiteIcons(fetcher)
    await siteIcons.favicons('https://public.example/page', ['https://public.example/icon'])

    const icons = await siteIcons.all()
    expect(icons['https://public.example']).toMatch(/^data:image\/png;base64,/)
    expect(seen).toEqual([
      { url: 'https://public.example/icon', redirect: 'manual' },
      { url: 'https://public.example/assets/favicon.png', redirect: 'manual' },
      { url: 'https://cdn.public.example/icons/site.png', redirect: 'manual' },
    ])
    await siteIcons.clear()
  })

  it('rejects redirects from public favicons to private, loopback, or metadata targets before dispatching the hop', async () => {
    const ssrfTargets = [
      'http://127.0.0.1:41234/secret.png',
      'http://127.0.0.2/secret.png',
      'http://127.1/secret.png',
      'http://localhost:41234/secret.png',
      'http://localhost.:41234/secret.png',
      'http://sub.localhost/secret.png',
      'http://0.0.0.0/secret.png',
      'http://192.168.1.1/router.png',
      'http://10.0.0.1/internal.png',
      'http://172.16.0.1/internal.png',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://[::1]:41234/secret.png',
      'http://[0:0:0:0:0:0:0:1]/secret.png',
      'http://[::]/secret.png',
      'http://[::ffff:127.0.0.1]/secret.png',
      'http://[::ffff:192.168.1.1]/secret.png',
      'http://[::ffff:169.254.169.254]/secret.png',
      'http://[fd00::1]/secret.png',
      'http://[fe80::1]/secret.png',
      '//127.0.0.1:41234/scheme-relative.png',
    ]

    for (const target of ssrfTargets) {
      const fetcher = vi.fn<IconFetch>().mockResolvedValueOnce(redirectResponse(target, 302))
      const { siteIcons } = await openSiteIcons(fetcher)

      await siteIcons.favicons('https://public.example/', ['https://public.example/icon'])

      expect(fetcher, `must not follow redirect to ${target}`).toHaveBeenCalledTimes(1)
      expect((await siteIcons.all())['https://public.example'], target).toBeNull()
      await siteIcons.clear()
    }
  })

  it('rejects private redirects when loading link icons from the favicon service', async () => {
    const fetcher = vi
      .fn<IconFetch>()
      .mockResolvedValueOnce(redirectResponse('http://127.0.0.1:8080/internal.png', 302))
    const { siteIcons, events } = await openSiteIcons(fetcher)

    await siteIcons.link('https://example.com/docs')

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(events).toEqual([])
    await siteIcons.clear()
  })

  it('allows relative/local redirects for local pages while still rejecting non-HTTP redirect schemes', async () => {
    const localFetcher = vi
      .fn<IconFetch>()
      .mockResolvedValueOnce(redirectResponse('/static/logo.png', 302))
      .mockResolvedValueOnce(pngResponse())
    const localIcons = await openSiteIcons(localFetcher)
    await localIcons.siteIcons.favicons('http://localhost:3000/', [
      'http://localhost:3000/favicon.ico',
    ])
    expect((await localIcons.siteIcons.all())['http://localhost:3000']).toMatch(
      /^data:image\/png;base64,/,
    )
    expect(localFetcher).toHaveBeenCalledTimes(2)
    await localIcons.siteIcons.clear()

    const fileRedirectFetcher = vi
      .fn<IconFetch>()
      .mockResolvedValueOnce(redirectResponse('file:///etc/passwd', 302))
    const fileIcons = await openSiteIcons(fileRedirectFetcher)
    await fileIcons.siteIcons.favicons('http://localhost:3000/', [
      'http://localhost:3000/favicon.ico',
    ])
    expect(fileRedirectFetcher).toHaveBeenCalledTimes(1)
    expect((await fileIcons.siteIcons.all())['http://localhost:3000']).toBeNull()
    await fileIcons.siteIcons.clear()
  })

  it('rejects malformed Location headers, non-HTTP schemes, redirect loops, excess hops, and signal cancellation', async () => {
    const badLocations: Array<string | null> = [
      null,
      '',
      '   ',
      'http://[invalid',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:image/png;base64,AAAA',
      'kettu-app://icon.png',
    ]

    for (const loc of badLocations) {
      const fetcher = vi.fn<IconFetch>().mockResolvedValueOnce(redirectResponse(loc, 302))
      const { siteIcons } = await openSiteIcons(fetcher)
      await siteIcons.favicons('https://public.example/', ['https://public.example/icon'])
      expect(fetcher, `bad location ${String(loc)}`).toHaveBeenCalledTimes(1)
      expect((await siteIcons.all())['https://public.example']).toBeNull()
      await siteIcons.clear()
    }

    // Redirect loop (A -> B -> A) stops once A is seen again.
    const loopFetcher = vi
      .fn<IconFetch>()
      .mockResolvedValueOnce(redirectResponse('https://public.example/hop-b', 302))
      .mockResolvedValueOnce(redirectResponse('https://public.example/icon', 302))
    const loopIcons = await openSiteIcons(loopFetcher)
    await loopIcons.siteIcons.favicons('https://public.example/', ['https://public.example/icon'])
    expect(loopFetcher).toHaveBeenCalledTimes(2)
    expect((await loopIcons.siteIcons.all())['https://public.example']).toBeNull()
    await loopIcons.siteIcons.clear()

    // Exceeding MAX_ICON_REDIRECTS hops is rejected cleanly.
    let hop = 0
    const excessFetcher = vi.fn<IconFetch>(async () => {
      hop += 1
      return redirectResponse(`https://public.example/hop-${hop}`, 302)
    })
    const excessIcons = await openSiteIcons(excessFetcher)
    await excessIcons.siteIcons.favicons('https://public.example/', ['https://public.example/icon'])
    expect(excessFetcher).toHaveBeenCalledTimes(MAX_ICON_REDIRECTS + 1)
    expect((await excessIcons.siteIcons.all())['https://public.example']).toBeNull()
    await excessIcons.siteIcons.clear()

    // Signal cancellation via clear() aborts an in-flight redirect chain without following further hops.
    let releaseFirstHop!: () => void
    const firstHopStarted = new Promise<void>((resolve) => {
      releaseFirstHop = resolve
    })
    let aborted = false
    const abortFetcher = vi.fn<IconFetch>(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            aborted = true
            reject(new DOMException('Aborted', 'AbortError'))
          })
          releaseFirstHop()
        }),
    )
    const cancelIcons = await openSiteIcons(abortFetcher)
    const loadPromise = cancelIcons.siteIcons.favicons('https://public.example/', [
      'https://public.example/slow-icon',
    ])
    await firstHopStarted
    await cancelIcons.siteIcons.clear()
    await loadPromise
    expect(aborted).toBe(true)
    expect(abortFetcher).toHaveBeenCalledTimes(1)
  })
})

type FakeNetStep =
  | {
      kind: 'redirect'
      statusCode: number
      redirectUrl: string
      responseHeaders?: Record<string, string[]>
    }
  | {
      kind: 'response'
      statusCode: number
      headers: Record<string, string | string[]>
      chunks: Buffer[]
      /** If true, keeps the response open after initial chunks until aborted or manually finished. */
      holdOpen?: boolean
    }
  | {
      kind: 'error'
      error: Error
    }

class FakeNetResponse extends EventEmitter implements NetIconResponse {
  constructor(
    public statusCode: number,
    public headers: Record<string, string | string[]>,
  ) {
    super()
  }
}

/**
 * Models Electron `net.request(..., { redirect: 'manual' })` behavior faithfully:
 * if `followRedirect()` is NOT invoked synchronously inside the `'redirect'` event handler,
 * Chromium's SimpleURLLoaderWrapper cancels the redirect and emits `Error('Redirect was cancelled')`.
 */
class FakeNetRequest extends EventEmitter implements NetIconRequest {
  aborted = false
  closed = false
  followCount = 0
  private readonly steps: FakeNetStep[]
  private stepIndex = 0
  private activeResponse: FakeNetResponse | null = null

  constructor(steps: readonly FakeNetStep[]) {
    super()
    this.steps = [...steps]
  }

  private followedThisHop = false

  followRedirect(): void {
    if (this.aborted || this.closed) return
    this.followedThisHop = true
    this.followCount += 1
  }

  abort(): void {
    if (this.aborted || this.closed) return
    this.aborted = true
    this.closed = true
    if (this.activeResponse) {
      this.activeResponse.emit('aborted')
    }
    this.emit('abort')
    this.emit('close')
  }

  end(): this {
    queueMicrotask(() => this.advance())
    return this
  }

  private advance(): void {
    if (this.aborted || this.closed) return
    const step = this.steps[this.stepIndex++]
    if (!step) return
    if (step.kind === 'error') {
      this.closed = true
      this.emit('error', step.error)
      this.emit('close')
      return
    }
    if (step.kind === 'redirect') {
      this.followedThisHop = false
      this.emit('redirect', step.statusCode, 'GET', step.redirectUrl, step.responseHeaders ?? {})
      if (this.aborted || this.closed) return
      if (!this.followedThisHop) {
        this.closed = true
        this.emit('error', new Error('Redirect was cancelled'))
        this.emit('close')
        return
      }
      queueMicrotask(() => this.advance())
      return
    }
    const res = new FakeNetResponse(step.statusCode, step.headers)
    this.activeResponse = res
    this.emit('response', res)
    if (this.aborted || this.closed) return
    for (const chunk of step.chunks) {
      if (this.aborted || this.closed) return
      res.emit('data', chunk)
    }
    if (!step.holdOpen && !this.aborted && !this.closed) {
      res.emit('end')
      this.closed = true
      this.emit('close')
    }
  }
}

const FAKE_SESSION = {} as Session

describe('createNetIconFetch Electron net.request transport', () => {
  it('follows Google favicon 301 redirects synchronously via net.request and loads link icons', async () => {
    const calls: ClientRequestConstructorOptions[] = []
    const requests: FakeNetRequest[] = []
    let proxyReadyCalls = 0
    const netFetch = createNetIconFetch({
      session: FAKE_SESSION,
      beforeRequest: async () => {
        proxyReadyCalls += 1
      },
      request: (options) => {
        calls.push(options)
        const req = new FakeNetRequest([
          {
            kind: 'redirect',
            statusCode: 301,
            redirectUrl:
              'https://t0.gstatic.com/faviconV2?client=SOCIAL&url=http://example.com&size=64',
            responseHeaders: {
              location: [
                'https://t0.gstatic.com/faviconV2?client=SOCIAL&url=http://example.com&size=64',
              ],
            },
          },
          {
            kind: 'response',
            statusCode: 200,
            headers: { 'content-type': 'image/png' },
            chunks: [TINY_PNG],
          },
        ])
        requests.push(req)
        return req
      },
    })

    const { siteIcons, events } = await openSiteIcons(netFetch)
    await siteIcons.link('https://example.com/docs')

    expect(proxyReadyCalls).toBe(1)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: 'https://www.google.com/s2/favicons?domain=example.com&sz=64',
      session: FAKE_SESSION,
      credentials: 'omit',
      cache: 'force-cache',
      redirect: 'manual',
    })
    expect(requests[0]!.followCount).toBe(1)
    expect(requests[0]!.aborted).toBe(false)
    expect(events).toEqual([
      {
        kind: 'link',
        origin: 'https://example.com',
        icon: expect.stringMatching(/^data:image\/png;base64,/),
      },
    ])
    await siteIcons.clear()
  })

  it('follows multi-hop public 302/301 redirect chains synchronously', async () => {
    const requests: FakeNetRequest[] = []
    const netFetch = createNetIconFetch({
      session: FAKE_SESSION,
      request: () => {
        const req = new FakeNetRequest([
          {
            kind: 'redirect',
            statusCode: 302,
            redirectUrl: 'https://public.example/assets/favicon.png',
          },
          {
            kind: 'redirect',
            statusCode: 301,
            redirectUrl: 'https://cdn.public.example/icons/site.png',
          },
          {
            kind: 'response',
            statusCode: 200,
            headers: { 'content-type': 'image/png' },
            chunks: [TINY_PNG],
          },
        ])
        requests.push(req)
        return req
      },
    })

    const { siteIcons } = await openSiteIcons(netFetch)
    await siteIcons.favicons('https://public.example/page', ['https://public.example/icon'])

    expect((await siteIcons.all())['https://public.example']).toMatch(/^data:image\/png;base64,/)
    expect(requests).toHaveLength(1)
    expect(requests[0]!.followCount).toBe(2)
    expect(requests[0]!.aborted).toBe(false)
    await siteIcons.clear()
  })

  it('synchronously aborts SSRF redirect targets without calling followRedirect()', async () => {
    const ssrfTargets = [
      'http://127.0.0.1:41234/secret.png',
      'http://localhost:41234/secret.png',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://10.0.0.1/internal.png',
      'http://[::1]:41234/secret.png',
      'http://[::ffff:127.0.0.1]/secret.png',
      'file:///etc/passwd',
      'kettu-app://icon.png',
    ]

    for (const target of ssrfTargets) {
      let createdReq!: FakeNetRequest
      const netFetch = createNetIconFetch({
        session: FAKE_SESSION,
        request: () => {
          createdReq = new FakeNetRequest([
            { kind: 'redirect', statusCode: 302, redirectUrl: target },
            {
              kind: 'response',
              statusCode: 200,
              headers: { 'content-type': 'image/png' },
              chunks: [TINY_PNG],
            },
          ])
          return createdReq
        },
      })

      const { siteIcons } = await openSiteIcons(netFetch)
      await siteIcons.favicons('https://public.example/', ['https://public.example/icon'])

      expect(createdReq.followCount, `must never follow ${target}`).toBe(0)
      expect(createdReq.aborted, `must abort ${target}`).toBe(true)
      expect((await siteIcons.all())['https://public.example'], target).toBeNull()
      await siteIcons.clear()
    }
  })

  it('blocks redirect loops and bounds total hops to MAX_ICON_REDIRECTS synchronously', async () => {
    let loopReq!: FakeNetRequest
    const loopFetch = createNetIconFetch({
      session: FAKE_SESSION,
      request: () => {
        loopReq = new FakeNetRequest([
          { kind: 'redirect', statusCode: 302, redirectUrl: 'https://public.example/hop-b' },
          { kind: 'redirect', statusCode: 302, redirectUrl: 'https://public.example/icon' },
        ])
        return loopReq
      },
    })
    const loopIcons = await openSiteIcons(loopFetch)
    await loopIcons.siteIcons.favicons('https://public.example/', ['https://public.example/icon'])
    expect(loopReq.followCount).toBe(1)
    expect(loopReq.aborted).toBe(true)
    expect((await loopIcons.siteIcons.all())['https://public.example']).toBeNull()
    await loopIcons.siteIcons.clear()

    let excessReq!: FakeNetRequest
    const excessSteps: FakeNetStep[] = Array.from({ length: MAX_ICON_REDIRECTS + 1 }, (_, i) => ({
      kind: 'redirect',
      statusCode: 302,
      redirectUrl: `https://public.example/hop-${i + 1}`,
    }))
    const excessFetch = createNetIconFetch({
      session: FAKE_SESSION,
      request: () => {
        excessReq = new FakeNetRequest(excessSteps)
        return excessReq
      },
    })
    const excessIcons = await openSiteIcons(excessFetch)
    await excessIcons.siteIcons.favicons('https://public.example/', ['https://public.example/icon'])
    expect(excessReq.followCount).toBe(MAX_ICON_REDIRECTS)
    expect(excessReq.aborted).toBe(true)
    expect((await excessIcons.siteIcons.all())['https://public.example']).toBeNull()
    await excessIcons.siteIcons.clear()
  })

  it('fails closed when onRedirect is omitted, aborts oversized/cancelled bodies, and handles null-body statuses', async () => {
    let noGateReq!: FakeNetRequest
    const noGateFetch = createNetIconFetch({
      session: FAKE_SESSION,
      request: () => {
        noGateReq = new FakeNetRequest([
          { kind: 'redirect', statusCode: 301, redirectUrl: 'https://cdn.public.example/a.png' },
        ])
        return noGateReq
      },
    })
    await expect(noGateFetch('https://public.example/icon', {})).rejects.toThrow(/Redirect blocked/)
    expect(noGateReq.followCount).toBe(0)
    expect(noGateReq.aborted).toBe(true)

    // Oversized icon body cancels the stream and aborts the underlying net.request immediately.
    let hugeReq!: FakeNetRequest
    const hugeFetch = createNetIconFetch({
      session: FAKE_SESSION,
      request: () => {
        hugeReq = new FakeNetRequest([
          {
            kind: 'response',
            statusCode: 200,
            headers: { 'content-type': 'image/png' },
            chunks: [Buffer.alloc(MAX_ICON_BYTES + 1)],
            holdOpen: true,
          },
        ])
        return hugeReq
      },
    })
    const hugeIcons = await openSiteIcons(hugeFetch)
    await hugeIcons.siteIcons.favicons('https://public.example/', ['https://public.example/big'])
    expect(hugeReq.aborted).toBe(true)
    expect((await hugeIcons.siteIcons.all())['https://public.example']).toBeNull()
    await hugeIcons.siteIcons.clear()

    // Null-body statuses like 204 / 304 do not throw in Response construction.
    const noContentFetch = createNetIconFetch({
      session: FAKE_SESSION,
      request: () =>
        new FakeNetRequest([{ kind: 'response', statusCode: 204, headers: {}, chunks: [] }]),
    })
    const noContentIcons = await openSiteIcons(noContentFetch)
    await noContentIcons.siteIcons.favicons('https://public.example/', [
      'https://public.example/empty',
    ])
    expect((await noContentIcons.siteIcons.all())['https://public.example']).toBeNull()
    await noContentIcons.siteIcons.clear()

    // Aborting mid-body stream via clear() aborts the underlying net.request cleanly.
    let slowReq!: FakeNetRequest
    let started!: () => void
    const responseStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    const slowFetch = createNetIconFetch({
      session: FAKE_SESSION,
      request: () => {
        slowReq = new FakeNetRequest([
          {
            kind: 'response',
            statusCode: 200,
            headers: { 'content-type': 'image/png' },
            chunks: [TINY_PNG.subarray(0, 4)],
            holdOpen: true,
          },
        ])
        slowReq.on('response', () => started())
        return slowReq
      },
    })
    const slowIcons = await openSiteIcons(slowFetch)
    const pending = slowIcons.siteIcons.favicons('https://public.example/', [
      'https://public.example/slow',
    ])
    await responseStarted
    await slowIcons.siteIcons.clear()
    await pending
    expect(slowReq.aborted).toBe(true)
  })
})
