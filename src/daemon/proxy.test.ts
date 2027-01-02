import http, { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyDaemonProcessProxy,
  daemonProcessProxyFallback,
  proxiedFetch,
  resetDaemonProcessProxyForTests,
} from './proxy'

const servers: Server[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  resetDaemonProcessProxyForTests()
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))))
})

describe("the daemon's own requests", () => {
  it.each(['http', 'https'])('applies %s custom credentials with literal percents', (scheme) => {
    const url = `${scheme}://u%:p%2f%25%%@127.0.0.1:18080`
    const expected = `${scheme}://u%25:p%2f%25%25%25@127.0.0.1:18080`
    const proxy = { mode: 'custom' as const, url, noProxy: '' }
    expect(applyDaemonProcessProxy(proxy, {}).HTTP_PROXY).toBe(expected)
    expect(daemonProcessProxyFallback()).toEqual({ direct: false, reason: null })
  })

  it('goes direct to an address in a range of the list, and through the proxy elsewhere', async () => {
    const seen: string[] = []
    const server = createServer((req, res) => {
      seen.push(req.url ?? '')
      res.end('from the proxy')
    })
    servers.push(server)
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const send = proxiedFetch(() => ({ mode: 'custom', url, noProxy: '10.0.0.0/8' }), {})

    expect(await (await send('http://outside.test/a', {})).text()).toBe('from the proxy')
    expect(seen).toEqual(['http://outside.test/a'])

    const request = vi.spyOn(http, 'request').mockImplementation(() => {
      throw new Error('asked for directly')
    })
    await expect(send('http://10.1.2.3/b', {})).rejects.toThrow('asked for directly')
    expect(request.mock.calls[0]?.[1]).toMatchObject({ agent: false })
    expect(seen).toHaveLength(1)
  })

  it('ignores an invalid saved custom proxy URL without crashing or leaking credentials', () => {
    const warnings: string[] = []
    const vars = applyDaemonProcessProxy(
      {
        mode: 'custom',
        url: 'http://alice:s3cr3t@127.0.0.1:18080/some/path',
        noProxy: '',
      },
      { HTTPS_PROXY: 'http://127.0.0.1:7890', PATH: '/usr/bin' },
      null,
      'linux',
      (message) => warnings.push(message),
    )
    expect(vars.HTTP_PROXY).toBeUndefined()
    expect(vars.HTTPS_PROXY).toBeUndefined()
    expect(vars.http_proxy).toBeUndefined()
    expect(vars.https_proxy).toBeUndefined()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('proxy.url')
    expect(warnings[0]).toContain('kettu proxy clear')
    expect(warnings[0]).not.toContain('alice')
    expect(warnings[0]).not.toContain('s3cr3t')

    // Calling again with the same invalid saved URL keeps returning direct without re-warning.
    const second = applyDaemonProcessProxy(
      {
        mode: 'custom',
        url: 'http://alice:s3cr3t@127.0.0.1:18080/some/path',
        noProxy: '',
      },
      { HTTPS_PROXY: 'http://127.0.0.1:7890', PATH: '/usr/bin' },
      null,
      'linux',
      (message) => warnings.push(message),
    )
    expect(second.HTTPS_PROXY).toBeUndefined()
    expect(warnings).toHaveLength(1)

    // Protocols unsupported by Node's global proxy (such as socks4) also fall back cleanly.
    const socks4Warnings: string[] = []
    const socks4Vars = applyDaemonProcessProxy(
      {
        mode: 'custom',
        url: 'socks4://127.0.0.1:1080',
        noProxy: '',
      },
      { HTTPS_PROXY: 'http://127.0.0.1:7890' },
      null,
      'linux',
      (message) => socks4Warnings.push(message),
    )
    expect(socks4Vars.HTTPS_PROXY).toBeUndefined()
    expect(socks4Warnings).toHaveLength(1)
    expect(socks4Warnings[0]).toContain('proxy.url')
    expect(socks4Warnings[0]).toContain('kettu proxy clear')
  })

  it('normalizes scheme-less environment proxies and ignores unparseable ones without crashing', () => {
    const warnings: string[] = []
    const normalized = applyDaemonProcessProxy(
      { mode: 'environment' },
      {
        HTTP_PROXY: 'proxy.corp:8080',
        HTTPS_PROXY: '127.0.0.1:7890',
        https_proxy: '127.0.0.1:7890/',
      },
      null,
      'linux',
      (message) => warnings.push(message),
    )
    expect(warnings).toEqual([])
    expect(normalized.HTTP_PROXY).toBe('http://proxy.corp:8080')
    expect(normalized.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(normalized.https_proxy).toBe('http://127.0.0.1:7890')

    resetDaemonProcessProxyForTests()
    const badWarnings: string[] = []
    const afterBad = applyDaemonProcessProxy(
      { mode: 'environment' },
      {
        HTTP_PROXY: 'http://127.0.0.1:7890',
        HTTPS_PROXY: 'http://bob:topsecret@127.0.0.1:18080/bad',
        ALL_PROXY: 'bob:topsecret@not a proxy',
      },
      null,
      'linux',
      (message) => badWarnings.push(message),
    )
    expect(afterBad.HTTP_PROXY).toBe('http://127.0.0.1:7890')
    expect(afterBad.HTTPS_PROXY).toBeUndefined()
    expect(afterBad.ALL_PROXY).toBeUndefined()
    expect(badWarnings.length).toBe(2)
    expect(badWarnings.join('\n')).toContain('HTTPS_PROXY')
    expect(badWarnings.join('\n')).toContain('ALL_PROXY')
    expect(badWarnings.join('\n')).not.toContain('bob')
    expect(badWarnings.join('\n')).not.toContain('topsecret')

    // Even when process.env itself holds an invalid HTTP_PROXY alongside a valid bare HTTPS_PROXY,
    // dropping the invalid HTTP_PROXY must keep the valid HTTPS_PROXY working without falling back
    // to process.env inside Node's EnvHttpProxyAgent.
    resetDaemonProcessProxyForTests()
    const prevHttp = process.env.HTTP_PROXY
    const prevHttps = process.env.HTTPS_PROXY
    process.env.HTTP_PROXY = 'bob:topsecret@127.0.0.1:18080/bad'
    process.env.HTTPS_PROXY = '127.0.0.1:7890'
    try {
      const mixedWarnings: string[] = []
      const mixed = applyDaemonProcessProxy(
        { mode: 'environment' },
        process.env,
        null,
        'linux',
        (message) => mixedWarnings.push(message),
      )
      expect(mixed.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
      expect(mixed.HTTP_PROXY).toBeUndefined()
      expect(mixedWarnings).toHaveLength(1)
      expect(mixedWarnings[0]).toContain('HTTP_PROXY')
      expect(mixedWarnings[0]).not.toContain('bob')
      expect(mixedWarnings[0]).not.toContain('topsecret')
    } finally {
      if (prevHttp === undefined) delete process.env.HTTP_PROXY
      else process.env.HTTP_PROXY = prevHttp
      if (prevHttps === undefined) delete process.env.HTTPS_PROXY
      else process.env.HTTPS_PROXY = prevHttps
    }
  })

  it('falls back to direct with redacted status when all environment proxy vars are invalid (#11718)', () => {
    for (const [env, expectedPattern] of [
      [{ HTTPS_PROXY: 'not a url', NO_PROXY: '.corp.local' }, /http.*https.*socks5/i],
      [
        { HTTP_PROXY: 'http://alice:s3cr3t@127.0.0.1:3128/path', NO_PROXY: '.corp.local' },
        /path, query, or fragment/i,
      ],
      [{ HTTP_PROXY: 'http://alice:s3cr3t@127.0.0.1:99999' }, /1 to 65535/i],
      [{ HTTPS_PROXY: 'socks4://127.0.0.1:1080' }, /not supported/i],
      [{ HTTP_PROXY: 'http://alice:p/w@127.0.0.1:3128' }, /path, query, or fragment|http/i],
      [{ HTTPS_PROXY: 'http://alice:p#ss@proxy.test:8' }, /http.*https.*socks5/i],
      [{ HTTPS_PROXY: 'http://alice:123#p#ss@proxy.test:8' }, /path, query, or fragment/i],
    ] as Array<[NodeJS.ProcessEnv, RegExp]>) {
      resetDaemonProcessProxyForTests()
      const warnings: string[] = []
      const result = applyDaemonProcessProxy(
        { mode: 'environment' },
        env,
        null,
        'linux',
        (message) => warnings.push(message),
      )
      expect(result.HTTP_PROXY).toBeUndefined()
      expect(result.HTTPS_PROXY).toBeUndefined()
      expect(result.ALL_PROXY).toBeUndefined()
      expect(result.NO_PROXY).toBe(env.NO_PROXY)
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toMatch(expectedPattern)
      expect(warnings[0]).not.toContain('alice')
      expect(warnings[0]).not.toContain('s3cr3t')
      expect(warnings[0]).not.toContain('p/w')
      expect(warnings[0]).not.toContain('p#ss')

      const fallback = daemonProcessProxyFallback()
      expect(fallback.direct).toBe(true)
      expect(fallback.reason).toMatch(expectedPattern)
      expect(fallback.reason).not.toContain('alice')
      expect(fallback.reason).not.toContain('s3cr3t')

      // Repeated calls with the same invalid env do not spam duplicate warnings.
      applyDaemonProcessProxy({ mode: 'environment' }, env, null, 'linux', (message) =>
        warnings.push(message),
      )
      expect(warnings).toHaveLength(1)
    }
  })
})
