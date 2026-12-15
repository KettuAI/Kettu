import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseInlineCodeWebUrl } from '@shared/inline-code-url'
import {
  linkIconUrl,
  linkIconUrls,
  MAX_ICON_REDIRECTS,
  pickFavicon,
  SiteIcons,
  type IconFetch,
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
