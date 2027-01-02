import type dns from 'node:dns'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { ClientRequestConstructorOptions, Session } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseInlineCodeWebUrl } from '@shared/inline-code-url'
import {
  createNetIconFetch,
  createPublicIconLookup,
  linkIconUrl,
  linkIconUrls,
  MAX_ICON_BYTES,
  MAX_ICON_REDIRECTS,
  pickFavicon,
  SiteIcons,
  type IconDnsLookup,
  type IconFetch,
  type NetIconRequest,
  type NetIconResponse,
} from './site-icons'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

const tempDirs: string[] = []
const activeServers: http.Server[] = []

afterEach(async () => {
  for (const server of activeServers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function startLocalServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ port: number; requests: string[] }> {
  const requests: string[] = []
  const server = http.createServer((req, res) => {
    requests.push(req.url ?? '')
    handler(req, res)
  })
  activeServers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  return { port, requests }
}

function staticLookup(
  table: Record<string, dns.LookupAddress[] | NodeJS.ErrnoException>,
): IconDnsLookup {
  return (hostname, _options, callback) => {
    const entry = table[hostname.toLowerCase()]
    if (!entry) {
      const err = new Error(`ENOTFOUND ${hostname}`) as NodeJS.ErrnoException
      err.code = 'ENOTFOUND'
      callback(err, [])
      return
    }
    if (entry instanceof Error) {
      callback(entry, [])
      return
    }
    callback(null, entry)
  }
}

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

  it('leaves out a subdomain that seems to carry something', () => {
    for (const name of [`ghp_${'a1b2'.repeat(9)}`, `${'x'.repeat(40)}.${'y'.repeat(40)}`]) {
      expect(linkIconUrls(`https://${name}.example.com/`), name).toEqual([
        'https://www.google.com/s2/favicons?domain=example.com&sz=64',
      ])
    }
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
      'http://router.local/favicon.ico',
      'http://ROUTER.LOCAL./favicon.ico',
      'http://router\u3002local/favicon.ico',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://host.docker.internal:8080/icon.png',
      'http://localhost.localdomain/icon.png',
      'http://router.home.arpa/favicon.ico',
      'http://1.0.0.127.in-addr.arpa/icon.png',
      'http://1.0.0.0.ip6.arpa/icon.png',
      'http://router.lan/favicon.ico',
      'http://nas.home/favicon.ico',
      'http://git.corp/favicon.ico',
      'http://wiki.intranet/favicon.ico',
      'http://api.private/favicon.ico',
      'http://box.localnet/favicon.ico',
      'http://app.test/favicon.ico',
      'http://intranet/favicon.ico',
      'http://wpad/wpad.dat',
      'http://service.onion/favicon.ico',
      'http://foo.invalid/favicon.ico',
      'http://bar.alt/favicon.ico',
    ]

    for (const candidate of blocked) {
      expect(pickFavicon([candidate], 'https://public.example/'), candidate).toBeNull()
    }

    // Skips blocked private DNS candidates and picks a later public favicon when available.
    expect(
      pickFavicon(
        ['http://router.local/favicon.ico', 'https://public.example/favicon.png'],
        'https://public.example/page',
      ),
    ).toBe('https://public.example/favicon.png')

    // Local and private-LAN pages may still pick icons on private/local hosts.
    expect(pickFavicon(['http://127.0.0.1:3000/favicon.ico'], 'http://localhost:3000/')).toBe(
      'http://127.0.0.1:3000/favicon.ico',
    )
    expect(pickFavicon(['http://router.local/favicon.ico'], 'http://router.local/admin')).toBe(
      'http://router.local/favicon.ico',
    )
    expect(pickFavicon(['http://app.test/favicon.ico'], 'http://app.test/')).toBe(
      'http://app.test/favicon.ico',
    )
    expect(pickFavicon(['http://intranet/favicon.ico'], 'http://intranet/dashboard')).toBe(
      'http://intranet/favicon.ico',
    )

    // Special-use non-LAN origins must never be elevated to local trust.
    for (const untrustedOrigin of [
      'http://service.onion/',
      'http://foo.invalid/',
      'http://224.0.0.1/',
    ]) {
      expect(
        pickFavicon(['http://127.0.0.1/icon.png'], untrustedOrigin),
        untrustedOrigin,
      ).toBeNull()
      expect(
        pickFavicon(['http://router.local/favicon.ico'], untrustedOrigin),
        untrustedOrigin,
      ).toBeNull()
    }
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
      'http://router.local/favicon.ico',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://host.docker.internal/icon.png',
      'http://router.home.arpa/favicon.ico',
      'http://router.lan/favicon.ico',
      'http://app.test/favicon.ico',
      'http://intranet/favicon.ico',
      '//router.local/scheme-relative.png',
      '//intranet/scheme-relative.png',
      'http://service.onion/icon.png',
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
 * `'close'` is that of the request's write side: a GET has no body, so it comes right after `end()`,
 * before any redirect or response, and never again.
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
  }

  end(): this {
    queueMicrotask(() => {
      this.emit('close')
      this.advance()
    })
    return this
  }

  private advance(): void {
    if (this.aborted || this.closed) return
    const step = this.steps[this.stepIndex++]
    if (!step) return
    if (step.kind === 'error') {
      this.closed = true
      this.emit('error', step.error)
      return
    }
    if (step.kind === 'redirect') {
      this.followedThisHop = false
      this.emit('redirect', step.statusCode, 'GET', step.redirectUrl, step.responseHeaders ?? {})
      if (this.aborted || this.closed) return
      if (!this.followedThisHop) {
        this.closed = true
        this.emit('error', new Error('Redirect was cancelled'))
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
    }
  }
}

const FAKE_SESSION = {} as Session
const PROXIED_SESSION = {
  resolveProxy: async () => 'PROXY 127.0.0.1:7890',
} as unknown as Session
const PUBLIC_DNS = staticLookup({
  'www.google.com': [{ address: '142.250.190.4', family: 4 }],
  't0.gstatic.com': [{ address: '142.250.190.14', family: 4 }],
  'public.example': [{ address: '93.184.216.34', family: 4 }],
  'cdn.public.example': [{ address: '93.184.216.35', family: 4 }],
})

describe('createPublicIconLookup DNS and rebinding guard', () => {
  it('accepts public IPv4 and IPv6 answers and rejects private, loopback, special, and mixed records', async () => {
    const resolve = vi.fn<IconDnsLookup>(
      staticLookup({
        'public.example': [
          { address: '93.184.216.34', family: 4 },
          { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
        ],
        'loopback.public.example': [{ address: '127.0.0.1', family: 4 }],
        'lan.public.example': [{ address: '192.168.1.1', family: 4 }],
        'meta.public.example': [{ address: '169.254.169.254', family: 4 }],
        'cgnat.public.example': [{ address: '100.100.100.200', family: 4 }],
        'v6-loopback.public.example': [{ address: '::1', family: 6 }],
        'v6-mapped.public.example': [{ address: '::ffff:127.0.0.1', family: 6 }],
        'v6-ula.public.example': [{ address: 'fd00::1', family: 6 }],
        'v6-linklocal.public.example': [{ address: 'fe80::1', family: 6 }],
        'mixed.public.example': [
          { address: '93.184.216.34', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ],
        'empty.public.example': [],
      }),
    )
    const lookup = createPublicIconLookup(resolve)

    const runLookup = (hostname: string, all = false) =>
      new Promise<{ err: NodeJS.ErrnoException | null; res: unknown; family?: number }>((done) => {
        lookup(hostname, { all }, (err, address, family) => done({ err, res: address, family }))
      })

    const single = await runLookup('public.example', false)
    expect(single.err).toBeNull()
    expect(single.res).toBe('93.184.216.34')
    expect(single.family).toBe(4)

    const all = await runLookup('public.example', true)
    expect(all.err).toBeNull()
    expect(all.res).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ])

    // Private DNS suffixes are rejected before touching the underlying resolver.
    const callsBeforePrivateSuffix = resolve.mock.calls.length
    for (const privateName of [
      'router.local',
      'metadata.google.internal',
      'intranet',
      'app.test',
    ]) {
      const blocked = await runLookup(privateName)
      expect(blocked.err?.code, privateName).toBe('EACCES')
    }
    expect(resolve.mock.calls.length).toBe(callsBeforePrivateSuffix)

    for (const badHost of [
      'loopback.public.example',
      'lan.public.example',
      'meta.public.example',
      'cgnat.public.example',
      'v6-loopback.public.example',
      'v6-mapped.public.example',
      'v6-ula.public.example',
      'v6-linklocal.public.example',
      'mixed.public.example',
    ]) {
      const blocked = await runLookup(badHost)
      expect(blocked.err?.code, badHost).toBe('EACCES')
    }

    const empty = await runLookup('empty.public.example')
    expect(empty.err?.code).toBe('ENOTFOUND')
  })
})

describe('createNetIconFetch SSRF, private DNS, and transport guards', () => {
  it('blocks private DNS hostnames like router.local from public pages without dispatching any request or lookup', async () => {
    const netRequests = vi.fn<NetIconFetchDepsRequest>()
    const lookup = vi.fn<IconDnsLookup>(PUBLIC_DNS)
    const directRequest = vi.fn(async () => pngResponse())

    const netFetch = createNetIconFetch({
      session: FAKE_SESSION,
      request: netRequests,
      lookup,
      directRequest,
    })

    const { siteIcons } = await openSiteIcons(netFetch)
    await siteIcons.favicons('https://public.example/page', ['http://router.local/favicon.ico'])

    expect(netRequests).not.toHaveBeenCalled()
    expect(directRequest).not.toHaveBeenCalled()
    expect(lookup).not.toHaveBeenCalled()
    expect((await siteIcons.all())['https://public.example']).toBeUndefined()

    // Calling createNetIconFetch directly also fails closed before any network or DNS work.
    for (const privateUrl of [
      'http://router.local/favicon.ico',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://intranet/favicon.ico',
      'http://app.test/favicon.ico',
      'http://127.0.0.1/favicon.ico',
    ]) {
      await expect(netFetch(privateUrl, {})).rejects.toThrow(/blocked/i)
    }
    expect(netRequests).not.toHaveBeenCalled()
    expect(directRequest).not.toHaveBeenCalled()
    expect(lookup).not.toHaveBeenCalled()
    await siteIcons.clear()
  })

  it('prevents direct public favicon requests and redirects from reaching a real loopback server when DNS resolves to 127.0.0.1', async () => {
    const local = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(TINY_PNG)
    })

    const netRequests = vi.fn<NetIconFetchDepsRequest>()
    const lookup = vi.fn<IconDnsLookup>(
      staticLookup({
        'rebind.public.example': [{ address: '127.0.0.1', family: 4 }],
      }),
    )

    const netFetch = createNetIconFetch({
      session: FAKE_SESSION,
      request: netRequests,
      lookup,
    })

    const { siteIcons } = await openSiteIcons(netFetch)
    await siteIcons.favicons('https://public.example/page', [
      `http://rebind.public.example:${local.port}/favicon.ico`,
    ])

    expect(lookup).toHaveBeenCalledTimes(1)
    expect(netRequests).not.toHaveBeenCalled()
    expect(local.requests).toEqual([])
    expect((await siteIcons.all())['https://public.example']).toBeNull()
    await siteIcons.clear()
  })

  it('pins direct public lookups per hop so DNS rebinding on a redirect hop cannot reach loopback', async () => {
    const local = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(TINY_PNG)
    })

    let lookupCount = 0
    const rebindingLookup: IconDnsLookup = (_hostname, _options, callback) => {
      lookupCount += 1
      if (lookupCount === 1) {
        callback(null, [{ address: '93.184.216.34', family: 4 }])
      } else {
        callback(null, [{ address: '127.0.0.1', family: 4 }])
      }
    }

    const dialedIps: string[] = []
    const netFetch = createNetIconFetch({
      session: FAKE_SESSION,
      request: () => {
        throw new Error('Electron net.request must not be called for direct public icon loads')
      },
      lookup: rebindingLookup,
      directRequest: async (url, { lookup }) => {
        const resolved = await new Promise<string>((resolve, reject) => {
          lookup(url.hostname, {}, (err, address) => {
            if (err) reject(err)
            else resolve(typeof address === 'string' ? address : address[0]!.address)
          })
        })
        dialedIps.push(resolved)
        if (url.pathname === '/step1') {
          return redirectResponse(`http://rebind.public.example:${local.port}/step2`, 302)
        }
        return pngResponse()
      },
    })

    const { siteIcons } = await openSiteIcons(netFetch)
    await siteIcons.favicons('https://public.example/page', [
      `http://rebind.public.example:${local.port}/step1`,
    ])

    expect(lookupCount).toBe(2)
    expect(dialedIps).toEqual(['93.184.216.34'])
    expect(local.requests).toEqual([])
    expect((await siteIcons.all())['https://public.example']).toBeNull()
    await siteIcons.clear()
  })

  it('follows Google favicon 301 redirects via proxied net.request by re-validating every hop', async () => {
    const calls: ClientRequestConstructorOptions[] = []
    const requests: FakeNetRequest[] = []
    let proxyReadyCalls = 0
    const netFetch = createNetIconFetch({
      session: PROXIED_SESSION,
      lookup: PUBLIC_DNS,
      beforeRequest: async () => {
        proxyReadyCalls += 1
      },
      request: (options) => {
        calls.push(options)
        const req =
          calls.length === 1
            ? new FakeNetRequest([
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
              ])
            : new FakeNetRequest([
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

    expect(proxyReadyCalls).toBe(2)
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: 'https://www.google.com/s2/favicons?domain=example.com&sz=64',
      session: PROXIED_SESSION,
      credentials: 'omit',
      cache: 'force-cache',
      redirect: 'manual',
    })
    expect(calls[1]).toMatchObject({
      method: 'GET',
      url: 'https://t0.gstatic.com/faviconV2?client=SOCIAL&url=http://example.com&size=64',
      session: PROXIED_SESSION,
      credentials: 'omit',
      cache: 'force-cache',
      redirect: 'manual',
    })
    // Public proxied requests never call followRedirect() blindly; each hop is validated anew.
    expect(requests[0]!.followCount).toBe(0)
    expect(requests[0]!.aborted).toBe(true)
    expect(requests[1]!.aborted).toBe(false)
    expect(events).toEqual([
      {
        kind: 'link',
        origin: 'https://example.com',
        icon: expect.stringMatching(/^data:image\/png;base64,/),
      },
    ])
    await siteIcons.clear()
  })

  it('follows multi-hop public 302/301 redirect chains under a proxy and allows proxy-only public DNS', async () => {
    const calls: string[] = []
    const requests: FakeNetRequest[] = []
    const netFetch = createNetIconFetch({
      session: PROXIED_SESSION,
      // Simulate an airgapped corporate host where local DNS returns ENOTFOUND for public domains.
      lookup: staticLookup({}),
      request: (options) => {
        calls.push(options.url ?? '')
        const req =
          calls.length === 1
            ? new FakeNetRequest([
                {
                  kind: 'redirect',
                  statusCode: 302,
                  redirectUrl: 'https://public.example/assets/favicon.png',
                },
              ])
            : calls.length === 2
              ? new FakeNetRequest([
                  {
                    kind: 'redirect',
                    statusCode: 301,
                    redirectUrl: 'https://cdn.public.example/icons/site.png',
                  },
                ])
              : new FakeNetRequest([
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
    expect(calls).toEqual([
      'https://public.example/icon',
      'https://public.example/assets/favicon.png',
      'https://cdn.public.example/icons/site.png',
    ])
    expect(requests.every((req) => req.followCount === 0)).toBe(true)
    await siteIcons.clear()
  })

  it('blocks proxied public requests and redirect hops whose hostname resolves locally to a private IP', async () => {
    const calls: string[] = []
    const lookup = staticLookup({
      'public.example': [{ address: '93.184.216.34', family: 4 }],
      '127-0-0-1.nip.io': [{ address: '127.0.0.1', family: 4 }],
      'internal-split.example.com': [{ address: '10.0.0.15', family: 4 }],
    })

    // Direct initial request to a public-looking hostname resolving to 127.0.0.1 is blocked pre-dispatch.
    const directBlockedFetch = createNetIconFetch({
      session: PROXIED_SESSION,
      lookup,
      request: (options) => {
        calls.push(options.url ?? '')
        return new FakeNetRequest([
          {
            kind: 'response',
            statusCode: 200,
            headers: { 'content-type': 'image/png' },
            chunks: [TINY_PNG],
          },
        ])
      },
    })
    const blockedIcons = await openSiteIcons(directBlockedFetch)
    await blockedIcons.siteIcons.favicons('https://public.example/', [
      'https://127-0-0-1.nip.io/favicon.ico',
    ])
    expect(calls).toEqual([])
    expect((await blockedIcons.siteIcons.all())['https://public.example']).toBeNull()
    await blockedIcons.siteIcons.clear()

    // Redirect hop from public.example to internal-split.example.com is blocked before hop 2 dispatches.
    const hopCalls: string[] = []
    const redirectBlockedFetch = createNetIconFetch({
      session: PROXIED_SESSION,
      lookup,
      request: (options) => {
        hopCalls.push(options.url ?? '')
        return new FakeNetRequest([
          {
            kind: 'redirect',
            statusCode: 302,
            redirectUrl: 'https://internal-split.example.com/secret.png',
          },
        ])
      },
    })
    const redirectIcons = await openSiteIcons(redirectBlockedFetch)
    await redirectIcons.siteIcons.favicons('https://public.example/', [
      'https://public.example/icon',
    ])
    expect(hopCalls).toEqual(['https://public.example/icon'])
    expect((await redirectIcons.siteIcons.all())['https://public.example']).toBeNull()
    await redirectIcons.siteIcons.clear()
  })

  it('aborts SSRF redirect targets without calling followRedirect() or dispatching a second hop', async () => {
    const ssrfTargets = [
      'http://127.0.0.1:41234/secret.png',
      'http://localhost:41234/secret.png',
      'http://router.local/favicon.ico',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://intranet/secret.png',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://10.0.0.1/internal.png',
      'http://[::1]:41234/secret.png',
      'http://[::ffff:127.0.0.1]/secret.png',
      'file:///etc/passwd',
      'kettu-app://icon.png',
    ]

    for (const target of ssrfTargets) {
      const createdReqs: FakeNetRequest[] = []
      const netFetch = createNetIconFetch({
        session: PROXIED_SESSION,
        lookup: PUBLIC_DNS,
        request: () => {
          const req = new FakeNetRequest([
            { kind: 'redirect', statusCode: 302, redirectUrl: target },
            {
              kind: 'response',
              statusCode: 200,
              headers: { 'content-type': 'image/png' },
              chunks: [TINY_PNG],
            },
          ])
          createdReqs.push(req)
          return req
        },
      })

      const { siteIcons } = await openSiteIcons(netFetch)
      await siteIcons.favicons('https://public.example/', ['https://public.example/icon'])

      expect(createdReqs, `must not dispatch hop for ${target}`).toHaveLength(1)
      expect(createdReqs[0]!.followCount, `must never follow ${target}`).toBe(0)
      expect(createdReqs[0]!.aborted, `must abort ${target}`).toBe(true)
      expect((await siteIcons.all())['https://public.example'], target).toBeNull()
      await siteIcons.clear()
    }
  })

  it('blocks redirect loops and bounds total hops to MAX_ICON_REDIRECTS', async () => {
    const loopCalls: string[] = []
    const loopFetch = createNetIconFetch({
      session: PROXIED_SESSION,
      lookup: PUBLIC_DNS,
      request: (options) => {
        loopCalls.push(options.url ?? '')
        return new FakeNetRequest([
          {
            kind: 'redirect',
            statusCode: 302,
            redirectUrl:
              loopCalls.length === 1
                ? 'https://public.example/hop-b'
                : 'https://public.example/icon',
          },
        ])
      },
    })
    const loopIcons = await openSiteIcons(loopFetch)
    await loopIcons.siteIcons.favicons('https://public.example/', ['https://public.example/icon'])
    expect(loopCalls).toEqual(['https://public.example/icon', 'https://public.example/hop-b'])
    expect((await loopIcons.siteIcons.all())['https://public.example']).toBeNull()
    await loopIcons.siteIcons.clear()

    let excessCalls = 0
    const excessFetch = createNetIconFetch({
      session: PROXIED_SESSION,
      lookup: PUBLIC_DNS,
      request: () => {
        excessCalls += 1
        return new FakeNetRequest([
          {
            kind: 'redirect',
            statusCode: 302,
            redirectUrl: `https://public.example/hop-${excessCalls}`,
          },
        ])
      },
    })
    const excessIcons = await openSiteIcons(excessFetch)
    await excessIcons.siteIcons.favicons('https://public.example/', ['https://public.example/icon'])
    expect(excessCalls).toBe(MAX_ICON_REDIRECTS + 1)
    expect((await excessIcons.siteIcons.all())['https://public.example']).toBeNull()
    await excessIcons.siteIcons.clear()
  })

  it('allows local and private-LAN pages to load icons via Electron net.request while still blocking non-HTTP redirects', async () => {
    let localReq!: FakeNetRequest
    const localFetch = createNetIconFetch({
      session: FAKE_SESSION,
      request: () => {
        localReq = new FakeNetRequest([
          { kind: 'redirect', statusCode: 302, redirectUrl: 'http://router.local/static/logo.png' },
          {
            kind: 'response',
            statusCode: 200,
            headers: { 'content-type': 'image/png' },
            chunks: [TINY_PNG],
          },
        ])
        return localReq
      },
    })
    const localIcons = await openSiteIcons(localFetch)
    await localIcons.siteIcons.favicons('http://router.local/admin', [
      'http://router.local/favicon.ico',
    ])
    expect(localReq.followCount).toBe(1)
    expect(localReq.aborted).toBe(false)
    expect((await localIcons.siteIcons.all())['http://router.local']).toMatch(
      /^data:image\/png;base64,/,
    )
    await localIcons.siteIcons.clear()

    let badSchemeReq!: FakeNetRequest
    const badSchemeFetch = createNetIconFetch({
      session: FAKE_SESSION,
      request: () => {
        badSchemeReq = new FakeNetRequest([
          { kind: 'redirect', statusCode: 302, redirectUrl: 'file:///etc/passwd' },
        ])
        return badSchemeReq
      },
    })
    const badSchemeIcons = await openSiteIcons(badSchemeFetch)
    await badSchemeIcons.siteIcons.favicons('http://router.local/admin', [
      'http://router.local/favicon.ico',
    ])
    expect(badSchemeReq.followCount).toBe(0)
    expect(badSchemeReq.aborted).toBe(true)
    expect((await badSchemeIcons.siteIcons.all())['http://router.local']).toBeNull()
    await badSchemeIcons.siteIcons.clear()
  })

  it('fails closed when redirect is not manual, aborts oversized/cancelled bodies, and handles null-body statuses', async () => {
    let noGateReq!: FakeNetRequest
    const noGateFetch = createNetIconFetch({
      session: PROXIED_SESSION,
      lookup: PUBLIC_DNS,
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
      session: PROXIED_SESSION,
      lookup: PUBLIC_DNS,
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
      session: PROXIED_SESSION,
      lookup: PUBLIC_DNS,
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
      session: PROXIED_SESSION,
      lookup: PUBLIC_DNS,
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

type NetIconFetchDepsRequest = (options: ClientRequestConstructorOptions) => NetIconRequest
