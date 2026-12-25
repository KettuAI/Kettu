import { describe, expect, it, vi } from 'vitest'
import { AccountNetworkError, type AccountFetch } from './account-api'
import { guardKettuFetch, isKettuServiceUrl, isPublicMarketplaceRequest } from './kettu-hosts'

describe("Kettu's service hosts", () => {
  it('names the domains and every subdomain of them', () => {
    for (const url of [
      'https://kettu.sh/pair',
      'https://www.kettu.sh/api/v1/me',
      'https://relay.kettu.sh/v1',
      'wss://eu.relay.kettu.sh/v1/host/abc',
      'https://push.kettu.sh/v1/push',
      'https://kettu.page/',
      'https://a1b2c3d4e5.kettu.page/index.html',
      'https://WWW.KETTU.SH/api/v1/shares',
      'https://www.kettu.sh./api/v1/me',
      'https://www.kettu.sh:8443/api',
      'https://user@www.kettu.sh/api',
    ]) {
      expect(isKettuServiceUrl(url), url).toBe(true)
    }
  })

  it('leaves out look-alikes and every other host', () => {
    for (const url of [
      'https://evilkettu.sh/',
      'https://kettu.sh.evil.com/',
      'https://www.kettu.sh@evil.com/',
      'https://evilkettu.page/',
      'https://kettu.pages.dev/',
      'https://kettu.show/',
      'https://api.cloudflare.com/client/v4/accounts',
      'https://my-page.example.workers.dev/',
      'https://avatars.githubusercontent.com/u/1',
      'file:///Users/me/kettu.sh',
      'not a url',
    ]) {
      expect(isKettuServiceUrl(url), url).toBe(false)
    }
  })

  it('also names the origins it is given, and only them', () => {
    const origins = ['http://localhost:8787']
    expect(isKettuServiceUrl('http://localhost:8787/api/v1/me', origins)).toBe(true)
    expect(isKettuServiceUrl('http://localhost:8788/api/v1/me', origins)).toBe(false)
    expect(isKettuServiceUrl('https://localhost:8787/api/v1/me', origins)).toBe(false)
    expect(isKettuServiceUrl('file:///tmp/x', ['not a url'])).toBe(false)
  })
})

describe('the fetch guard', () => {
  const answered = () => vi.fn<AccountFetch>(async () => new Response('ok'))

  it("refuses Kettu's services while they are off, without asking the network", async () => {
    const fetch = answered()
    const guarded = guardKettuFetch(fetch, () => false, ['http://localhost:8787'])
    for (const url of [
      'https://www.kettu.sh/api/oauth/token',
      'https://www.kettu.sh/api/v1/shares',
      'https://relay.kettu.sh/v1',
      'https://x.kettu.page/',
      'http://localhost:8787/api/v1/me',
    ]) {
      await expect(guarded(url, {}), url).rejects.toBeInstanceOf(AccountNetworkError)
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('lets every other host through while they are off', async () => {
    const fetch = answered()
    const guarded = guardKettuFetch(fetch, () => false)
    await guarded('https://api.cloudflare.com/client/v4/accounts', {})
    await guarded('https://evilkettu.sh/', {})
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://api.cloudflare.com/client/v4/accounts',
      'https://evilkettu.sh/',
    ])
  })

  it('lets Kettu through while they are on, reading the switch on each request', async () => {
    let cloud = true
    const fetch = answered()
    const guarded = guardKettuFetch(fetch, () => cloud)
    await guarded('https://www.kettu.sh/api/v1/me', {})
    expect(fetch).toHaveBeenCalledTimes(1)
    cloud = false
    await expect(guarded('https://www.kettu.sh/api/v1/me', {})).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('keeps accountFetch (without publicMarketplace) closed even for public Marketplace URLs in Local mode', async () => {
    const fetch = answered()
    const accountFetch = guardKettuFetch(fetch, () => false, ['https://www.kettu.sh'])
    await expect(
      accountFetch('https://www.kettu.sh/api/v1/marketplace/directory', { method: 'GET' }),
    ).rejects.toBeInstanceOf(AccountNetworkError)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('allows only anonymous read-only public Marketplace calls in Local mode when publicMarketplace is on', async () => {
    let catalogOn = false
    const fetch = answered()
    const guarded = guardKettuFetch(fetch, () => false, ['https://www.kettu.sh'], {
      publicMarketplace: () => catalogOn,
    })

    const publicRequests: Array<[string, RequestInit]> = [
      [
        'https://www.kettu.sh/api/v1/marketplace/plugin-recalls',
        { method: 'GET', headers: { accept: 'application/json', 'if-none-match': '"v1"' } },
      ],
      [
        'https://www.kettu.sh/api/v1/marketplace/directory?kind=workflow&sort=popular',
        { method: 'GET', headers: { accept: 'application/json' } },
      ],
      [
        'https://www.kettu.sh/api/v1/marketplace/listings/abcdefgh23',
        { method: 'GET', headers: { accept: 'application/json' } },
      ],
      [
        'https://www.kettu.sh/api/v1/marketplace/listings/standings',
        {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: '{"ids":["abcdefgh23"]}',
        },
      ],
      [
        'https://www.kettu.sh/api/v1/marketplace/listings/abcdefgh23/versions/1.0.0',
        { method: 'GET' },
      ],
      [
        'https://www.kettu.sh/api/v1/marketplace/listings/abcdefgh23/versions/1.0.0/files/docs/a%20b.md',
        { method: 'GET' },
      ],
      [
        'https://www.kettu.sh/api/v1/marketplace/listings/abcdefgh23/versions/1.0.0/icon',
        { method: 'GET', headers: { accept: 'image/png' } },
      ],
      [
        'https://www.kettu.sh/api/v1/marketplace/listings/abcdefgh23/versions/1.0.0/preview',
        { method: 'GET' },
      ],
      ['https://www.kettu.sh/api/v1/marketplace/icons/a.png', { method: 'GET' }],
      [
        'https://www.kettu.sh/api/v1/marketplace/share/@alex/weekly-report',
        { method: 'GET', headers: { accept: 'application/json' } },
      ],
      ['https://www.kettu.sh/api/v1/marketplace/share/s/8hQ2mK7xLpRt', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/listings/abcdefgh23/history', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/listings/abcdefgh23/issues', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/listings/abcdefgh23/tips', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/issues/i_4f', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/authors/miyuu', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/authors/miyuu/avatar?v=3', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/counts', { method: 'GET' }],
    ]

    // With catalog off in Local mode, even public Marketplace calls are blocked.
    for (const [url, init] of publicRequests) {
      await expect(guarded(url, init), `off: ${url}`).rejects.toBeInstanceOf(AccountNetworkError)
    }
    expect(fetch).not.toHaveBeenCalled()

    // With catalog on in Local mode, all public read-only calls pass with credentials omitted.
    catalogOn = true
    for (const [url, init] of publicRequests) {
      await guarded(url, init)
    }
    expect(fetch).toHaveBeenCalledTimes(publicRequests.length)
    for (const [, init] of fetch.mock.calls) {
      expect(init.credentials).toBe('omit')
      expect(init.redirect).toBe('error')
    }

    // Everything else to Kettu's services stays blocked even while publicMarketplace is on.
    fetch.mockClear()
    const blockedRequests: Array<[string, RequestInit]> = [
      ['https://www.kettu.sh/api/v1/marketplace/publisher', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/publisher', { method: 'PUT' }],
      ['https://www.kettu.sh/api/v1/marketplace/mine', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/versions', { method: 'POST' }],
      ['https://www.kettu.sh/api/v1/marketplace/listings/abcdefgh23', { method: 'PATCH' }],
      ['https://www.kettu.sh/api/v1/marketplace/listings/abcdefgh23', { method: 'DELETE' }],
      [
        'https://www.kettu.sh/api/v1/marketplace/listings/abcdefgh23/versions/1.0.0/withdraw',
        { method: 'POST' },
      ],
      ['https://www.kettu.sh/api/v1/marketplace/listings/abcdefgh23/installs', { method: 'POST' }],
      ['https://www.kettu.sh/api/v1/marketplace/listings/abcdefgh23/reports', { method: 'POST' }],
      ['https://www.kettu.sh/api/v1/marketplace/directory', { method: 'POST' }],
      ['https://www.kettu.sh/api/v1/marketplace/plugin-recalls', { method: 'POST' }],
      ['https://www.kettu.sh/api/v1/marketplace/plugin-reports', { method: 'POST' }],
      [
        'https://www.kettu.sh/api/v1/marketplace/plugin-recalls',
        { method: 'GET', headers: { authorization: 'Bearer tok' } },
      ],
      ['https://www.kettu.sh/api/v1/marketplace/listings/standings', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/share/s/8hQ2mK7xLpRt', { method: 'POST' }],
      ['https://www.kettu.sh/api/v1/marketplace/share/s/8hQ2mK7xLpRt?v=1', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/share/s/short', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/share/@alex/report/files', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/share/@alex%2Freport', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/listings/abcdefgh23/issues', { method: 'POST' }],
      ['https://www.kettu.sh/api/v1/marketplace/listings/abcdefgh23/tips', { method: 'POST' }],
      ['https://www.kettu.sh/api/v1/marketplace/listings/abcdefgh23/tips?all=1', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/issues/i_4f', { method: 'PATCH' }],
      ['https://www.kettu.sh/api/v1/marketplace/issues/i_4f/log', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/issues/i_4f/replies', { method: 'POST' }],
      ['https://www.kettu.sh/api/v1/marketplace/authors/miyuu/reports', { method: 'POST' }],
      ['https://www.kettu.sh/api/v1/marketplace/authors/miyuu/avatar?v=3&by=me', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/counts', { method: 'POST' }],
      ['https://www.kettu.sh/api/v1/marketplace/points', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/heard', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/tips/received', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/marketplace/publisher/issues', { method: 'GET' }],
      ['https://www.kettu.sh/api/v1/me', { method: 'GET' }],
      ['https://www.kettu.sh/api/oauth/token', { method: 'POST' }],
      ['https://www.kettu.sh/api/v1/shares', { method: 'POST' }],
      ['https://relay.kettu.sh/api/v1/marketplace/directory', { method: 'GET' }],
      ['https://push.kettu.sh/api/v1/marketplace/directory', { method: 'GET' }],
      ['https://x.kettu.page/api/v1/marketplace/directory', { method: 'GET' }],
      [
        'https://www.kettu.sh/api/v1/marketplace/listings/abcdefgh23/versions/1.0.0/files/..%2Fsecret',
        { method: 'GET' },
      ],
      [
        'https://www.kettu.sh/api/v1/marketplace/listings/abcdefgh23/versions/1.0.0/files/../../me',
        { method: 'GET' },
      ],
      [
        'https://www.kettu.sh/api/v1/marketplace/directory',
        { method: 'GET', headers: { authorization: 'Bearer tok' } },
      ],
      [
        'https://www.kettu.sh/api/v1/marketplace/directory',
        { method: 'GET', headers: { cookie: 'sid=1' } },
      ],
      [
        'https://www.kettu.sh/api/v1/marketplace/directory',
        { method: 'GET', headers: { 'x-kettu-device-id': 'dev-1' } },
      ],
      [
        'https://www.kettu.sh/api/v1/marketplace/directory',
        { method: 'GET', credentials: 'include' },
      ],
    ]
    for (const [url, init] of blockedRequests) {
      expect(isPublicMarketplaceRequest(url, init, ['https://www.kettu.sh']), url).toBe(false)
      await expect(guarded(url, init), `blocked: ${url}`).rejects.toBeInstanceOf(
        AccountNetworkError,
      )
    }
    expect(fetch).not.toHaveBeenCalled()
  })
})
