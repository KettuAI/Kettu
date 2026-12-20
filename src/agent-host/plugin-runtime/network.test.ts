import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import https from 'node:https'
import net, { type AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { domainCovers } from '@shared/plugins'
import { PLUGIN_SYNC_LIMITS } from '@shared/plugin-sync'
import type { ProxySettings } from '@shared/settings'
import type { Env } from '../find-command'
import { setLocale } from '../i18n'
import { createPublicFetch, McpEndpointError } from '../marketplace/mcp-fetch'
import { PluginsService } from '../plugins/service'
import { emptyPluginsFile } from '../plugins/store'
import { applyProxy } from '../shell-env'
import { PluginFiles } from './files'
import {
  FETCH_REQUEST_BYTES,
  FETCH_RESPONSE_BYTES,
  FETCH_SYNC_REQUEST_BYTES,
  FETCH_SYNC_RESPONSE_BYTES,
  createBinaryHttpsTransport,
  createCustomBinaryTransport,
  createCustomHttpTransport,
  createHttpsTransport,
  formatPluginNetworkError,
  httpsTransport,
  isPublicAddress,
  isPublicHost,
  networkDownload,
  networkFetch,
  publicLookup,
  type HttpRequest,
  type HttpTransport,
} from './network'

const PERMISSIONS = ['network:api.example.com', 'network:*.cdn.example.org', 'sessions.summary']

function setup() {
  const sent: HttpRequest[] = []
  const transport: HttpTransport = vi.fn(async (request) => {
    sent.push(request)
    return { status: 200, headers: { 'content-type': 'text/plain' }, body: 'ok' }
  })
  const run = (url: unknown, init?: unknown, permissions: string[] = PERMISSIONS) =>
    networkFetch(transport).run({ pluginId: 'p0123456789ab', permissions }, [url, init])
  return { run, sent, transport }
}

describe('the domains a network permission covers', () => {
  it('is the host itself, or what lies under it for a wildcard, and never a look-alike', () => {
    expect(domainCovers('api.example.com', 'api.example.com')).toBe(true)
    expect(domainCovers('api.example.com', 'v2.api.example.com')).toBe(false)
    expect(domainCovers('api.example.com', 'example.com')).toBe(false)
    expect(domainCovers('api.example.com', 'evilapi.example.com')).toBe(false)
    expect(domainCovers('*.cdn.example.org', 'a.cdn.example.org')).toBe(true)
    expect(domainCovers('*.cdn.example.org', 'a.b.cdn.example.org')).toBe(true)
    expect(domainCovers('*.cdn.example.org', 'cdn.example.org')).toBe(false)
    expect(domainCovers('*.cdn.example.org', 'acdn.example.org')).toBe(false)
    expect(domainCovers('*.cdn.example.org', 'cdn.example.org.evil.com')).toBe(false)
  })
})

describe('network.fetch', () => {
  it('reaches a granted host over https and hands back the response', async () => {
    const { run, sent } = setup()
    expect(await run('HTTPS://API.Example.com/v1/items?limit=2')).toEqual({
      status: 200,
      headers: { 'content-type': 'text/plain' },
      body: 'ok',
    })
    expect(sent[0]).toMatchObject({ method: 'GET', body: null })
    expect(sent[0]!.url.href).toBe('https://api.example.com/v1/items?limit=2')
    expect(sent[0]!.headers).toEqual({ 'user-agent': 'Kettu', 'accept-encoding': 'identity' })
    await run('https://a.b.cdn.example.org/x.js')
    expect(sent).toHaveLength(2)
  })

  it('refuses a host no permission names, saying which permission it would need', async () => {
    const { run, transport } = setup()
    const refused = [
      'https://evil.example.net/',
      'https://example.com/',
      'https://v2.api.example.com/',
      'https://cdn.example.org/',
      'https://api.example.com.evil.net/',
      // Trailing dot, an address and a name without a dot are not the host a permission names.
      'https://api.example.com./',
      'https://93.184.216.34/',
      'https://[::1]/',
      'https://localhost/',
    ]
    for (const url of refused) {
      await expect(run(url), url).rejects.toThrow(/not among the domains this plugin may reach/)
    }
    await expect(run('https://evil.example.net/x')).rejects.toThrow(
      'It needs the permission "network:evil.example.net"',
    )
    expect(transport).not.toHaveBeenCalled()
  })

  it('refuses a plugin with no network permission at all', async () => {
    const { run, transport } = setup()
    await expect(run('https://api.example.com/', undefined, ['sessions.summary'])).rejects.toThrow(
      'network:api.example.com',
    )
    expect(transport).not.toHaveBeenCalled()
  })

  it('refuses what is not a plain https address on the default port', async () => {
    const { run, transport } = setup()
    for (const url of [
      'http://api.example.com/',
      'ftp://api.example.com/',
      'https://api.example.com:8443/',
      'https://user:secret@api.example.com/',
      'file:///etc/passwd',
      'not a url',
      '//api.example.com/',
      42,
      undefined,
      `https://api.example.com/${'a'.repeat(3000)}`,
    ]) {
      await expect(run(url), String(url).slice(0, 40)).rejects.toThrow()
    }
    expect(transport).not.toHaveBeenCalled()
  })

  it('takes a method, headers and a body it can send, and no more', async () => {
    const { run, sent, transport } = setup()
    await run('https://api.example.com/', {
      method: 'post',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'My plugin' },
      body: '{}',
    })
    expect(sent[0]).toMatchObject({ method: 'POST', body: '{}' })
    expect(sent[0]!.headers).toEqual({
      'user-agent': 'My plugin',
      'accept-encoding': 'identity',
      'content-type': 'application/json',
    })
    const bad: unknown[] = [
      { method: 'TRACE' },
      { method: 'CONNECT' },
      { method: 5 },
      { body: 5 },
      { body: 'x' },
      { method: 'POST', body: 'x'.repeat(FETCH_REQUEST_BYTES + 1) },
      { headers: { Host: 'example.net' } },
      { headers: { 'Content-Length': '5' } },
      { headers: { 'Proxy-Authorization': 'Basic abc' } },
      { headers: { 'Proxy-Connection': 'keep-alive' } },
      { headers: { 'X Bad': 'x' } },
      { headers: { Accept: 5 } },
      { headers: 'text' },
      'POST',
      ['GET'],
    ]
    for (const init of bad) {
      await expect(
        run('https://api.example.com/', init),
        JSON.stringify(init)?.slice(0, 40),
      ).rejects.toThrow()
    }
    expect(transport).toHaveBeenCalledTimes(1)
  })

  it('refuses reserved local and internal hosts even when a permission names them', async () => {
    const { run, transport } = setup()
    const perms = [
      'network:app.localhost',
      'network:printer.local',
      'network:*.google.internal',
      'network:host.docker.internal',
      'network:box.localdomain',
      'network:*.home.arpa',
      'network:service.test',
      'network:*.service.test',
    ]
    for (const url of [
      'https://app.localhost/',
      'https://printer.local/',
      'https://metadata.google.internal/',
      'https://host.docker.internal/',
      'https://box.localdomain/',
      'https://router.home.arpa/',
      'https://service.test/',
      'https://api.service.test/',
    ]) {
      await expect(run(url, undefined, perms), url).rejects.toThrow(
        'is on this computer or a private network',
      )
    }
    expect(transport).not.toHaveBeenCalled()
  })

  it('放行 WebDAV 的 MKCOL 与 PROPFIND 方法（含 Depth 头与可选请求体）并沿用全部安全限制', async () => {
    const { run, sent, transport } = setup()
    const propfindBody =
      '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>'

    // 支持小写方法名规范化，MKCOL 可不带 body。
    await run('https://api.example.com/dav/vault/', { method: 'mkcol' })
    expect(sent[0]).toMatchObject({ method: 'MKCOL', body: null })

    // PROPFIND 支持透传 Depth 等 WebDAV 请求头以及 XML 请求体。
    await run('https://api.example.com/dav/vault/', {
      method: 'propfind',
      headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
      body: propfindBody,
    })
    expect(sent[1]).toMatchObject({ method: 'PROPFIND', body: propfindBody })
    expect(sent[1]!.headers).toEqual({
      'user-agent': 'Kettu',
      'accept-encoding': 'identity',
      depth: '1',
      'content-type': 'application/xml; charset=utf-8',
    })

    // 未在白名单内的其他 WebDAV/HTTP 方法仍应拒绝。
    for (const method of ['MOVE', 'COPY', 'LOCK', 'UNLOCK', 'PROPPATCH', 'OPTIONS']) {
      await expect(run('https://api.example.com/dav/vault/', { method }), method).rejects.toThrow(
        /The method must be one of/,
      )
    }

    // 请求体超过 256 KiB 上限时，MKCOL 与 PROPFIND 均应被拒绝。
    const oversized = 'x'.repeat(FETCH_REQUEST_BYTES + 1)
    for (const method of ['MKCOL', 'PROPFIND']) {
      await expect(
        run('https://api.example.com/dav/vault/', { method, body: oversized }),
        `${method} oversized body`,
      ).rejects.toThrow(/larger than 256 KB/)
    }

    // 连接与代理控制头在 WebDAV 方法下依然严格禁止。
    for (const headers of [
      { Host: 'evil.example.net', Depth: '1' },
      { 'Transfer-Encoding': 'chunked', Depth: '1' },
      { 'Proxy-Authorization': 'Basic abc', Depth: '0' },
    ]) {
      await expect(
        run('https://api.example.com/dav/vault/', { method: 'PROPFIND', headers }),
      ).rejects.toThrow(/is set by Kettu/)
    }

    // 未授权域名与私网/回环/保留内部地址在 MKCOL 与 PROPFIND 下均应被拦截。
    const internalPerms = [
      'network:api.example.com',
      'network:app.localhost',
      'network:printer.local',
      'network:*.google.internal',
    ]
    for (const method of ['MKCOL', 'PROPFIND']) {
      await expect(
        run('https://evil.example.net/dav/', { method }, internalPerms),
        `${method} unauthorized host`,
      ).rejects.toThrow(/not among the domains this plugin may reach/)
      for (const blockedUrl of [
        'https://127.0.0.1/dav/',
        'https://10.0.0.1/dav/',
        'https://169.254.169.254/dav/',
        'https://[::1]/dav/',
        'https://app.localhost/dav/',
        'https://printer.local/dav/',
        'https://metadata.google.internal/dav/',
      ]) {
        await expect(
          run(blockedUrl, { method, headers: { Depth: '1' } }, internalPerms),
          `${method} ${blockedUrl}`,
        ).rejects.toThrow()
      }
    }

    expect(transport).toHaveBeenCalledTimes(2)
  })

  it('在 network.custom 源下通过真实传输层放行 MKCOL / PROPFIND，并校验响应体上限与禁止重定向', async () => {
    const seen: Array<{
      method: string
      url: string
      headers: IncomingMessage['headers']
      body: string
    }> = []
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const entry = {
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }
        seen.push(entry)
        if (entry.method === 'MKCOL') {
          res.writeHead(201, { 'content-type': 'text/plain' })
          res.end('created')
          return
        }
        if (entry.url === '/dav/oversized') {
          res.writeHead(207, { 'content-type': 'application/xml' })
          res.end('x'.repeat(FETCH_RESPONSE_BYTES + 1))
          return
        }
        if (entry.url === '/dav/redirect') {
          res.writeHead(302, { location: 'https://evil.example.net/dav/' })
          res.end()
          return
        }
        res.writeHead(207, { 'content-type': 'application/xml; charset=utf-8' })
        res.end('<d:multistatus xmlns:d="DAV:"><d:response/></d:multistatus>')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const origin = `http://127.0.0.1:${port}`
    try {
      const call = networkFetch(httpsTransport, {
        customOrigins: (id) => (id === 'p-webdav' ? [origin] : []),
        customTransport: createCustomHttpTransport(),
      })
      const ctx = { pluginId: 'p-webdav', permissions: ['network.custom'] }

      const mkcolRes = await call.run(ctx, [`${origin}/dav/kettu/`, { method: 'MKCOL' }])
      expect(mkcolRes).toMatchObject({ status: 201, body: 'created' })

      const propfindXml = '<d:propfind xmlns:d="DAV:"><d:allprop/></d:propfind>'
      const propfindRes = await call.run(ctx, [
        `${origin}/dav/kettu/`,
        {
          method: 'PROPFIND',
          headers: { Depth: '1', 'Content-Type': 'application/xml' },
          body: propfindXml,
        },
      ])
      expect(propfindRes).toMatchObject({
        status: 207,
        body: '<d:multistatus xmlns:d="DAV:"><d:response/></d:multistatus>',
      })
      expect(seen[0]).toMatchObject({ method: 'MKCOL', url: '/dav/kettu/', body: '' })
      expect(seen[1]).toMatchObject({ method: 'PROPFIND', url: '/dav/kettu/', body: propfindXml })
      expect(seen[1]!.headers.depth).toBe('1')

      // PROPFIND 响应超过 256 KiB 时必须被拒绝。
      await expect(
        call.run(ctx, [`${origin}/dav/oversized`, { method: 'PROPFIND', headers: { Depth: '1' } }]),
      ).rejects.toThrow(/larger than 256 KB/)

      // 收到重定向时绝不自动跟随，原样返回 302 与 location。
      const redirectRes = (await call.run(ctx, [
        `${origin}/dav/redirect`,
        { method: 'PROPFIND', headers: { Depth: '0' } },
      ])) as { status: number; headers: Record<string, string> }
      expect(redirectRes.status).toBe(302)
      expect(redirectRes.headers.location).toBe('https://evil.example.net/dav/')

      // 未获该自定义源授权的其他插件即使拥有 network.custom 也会被拦截。
      await expect(
        call.run({ pluginId: 'p-other', permissions: ['network.custom'] }, [
          `${origin}/dav/kettu/`,
          { method: 'MKCOL' },
        ]),
      ).rejects.toThrow()
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('直连 HTTPS 传输层对解析到私网/回环 IP 的 MKCOL 与 PROPFIND 请求仍执行 SSRF 拦截', async () => {
    let connections = 0
    const server = createServer(() => {
      connections++
    })
    server.on('connection', () => connections++)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    try {
      const transport = createHttpsTransport({
        lookup: publicLookup((_hostname, _options, callback) =>
          callback(null, [{ address: '127.0.0.1', family: 4 }]),
        ),
      })
      const call = networkFetch(transport)
      const ctx = { pluginId: 'p0123456789ab', permissions: ['network:dav.example.com'] }

      for (const method of ['MKCOL', 'PROPFIND']) {
        await expect(
          call.run(ctx, [`https://dav.example.com/vault/`, { method, headers: { Depth: '1' } }]),
          `${method} via networkFetch`,
        ).rejects.toThrow('resolves to an address on this computer')
        await expect(
          httpsTransport({
            url: new URL(`https://localhost:${port}/vault/`),
            method,
            headers: { depth: '1' },
            body: null,
            signal: AbortSignal.timeout(5000),
          }),
          `${method} direct localhost`,
        ).rejects.toThrow('resolves to an address on this computer')
      }
      expect(connections).toBe(0)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('the addresses a plugin may connect to', () => {
  it('are public ones: not this computer, a private network or a link-local address', () => {
    for (const address of [
      '127.0.0.1',
      '0.0.0.0',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      'fe80::1',
      'fc00::1',
      'fd12:3456::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      'not an address',
    ]) {
      expect(isPublicAddress(address), address).toBe(false)
    }
    for (const address of [
      '8.8.8.8',
      '93.184.216.34',
      '172.32.0.1',
      '2606:4700:4700::1111',
      '::ffff:8.8.8.8',
      // What a proxy tool in fake-IP mode answers with.
      '198.18.0.12',
    ]) {
      expect(isPublicAddress(address), address).toBe(true)
    }
  })

  it('are filtered out of a name that resolves to several', async () => {
    const lookup = publicLookup((_, __, callback) =>
      callback(null, [
        { address: '10.0.0.5', family: 4 },
        { address: '93.184.216.34', family: 4 },
      ]),
    )
    const answers = await new Promise<unknown[]>((resolve) => {
      lookup('api.example.com', { all: true }, (error, address) => resolve([error, address]))
    })
    expect(answers).toEqual([null, [{ address: '93.184.216.34', family: 4 }]])
    const one = await new Promise<unknown[]>((resolve) => {
      lookup('api.example.com', {}, (error, address, family) => resolve([error, address, family]))
    })
    expect(one).toEqual([null, '93.184.216.34', 4])
  })

  it('fail a name that resolves only to this computer or a private network', async () => {
    const lookup = publicLookup((_, __, callback) =>
      callback(null, [
        { address: '127.0.0.1', family: 4 },
        { address: '::1', family: 6 },
      ]),
    )
    const error = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      lookup('rebinding.example.com', { all: true }, (failure) => resolve(failure))
    })
    expect(error?.message).toContain('resolves to an address on this computer')
  })

  it('keep the request away from a server on this computer even under a granted name', async () => {
    let connections = 0
    const server = createServer(() => {
      connections++
    })
    server.on('connection', () => connections++)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    try {
      // `localhost` resolves to this computer as a name under a permission would.
      await expect(
        httpsTransport({
          url: new URL(`https://localhost:${port}/`),
          method: 'GET',
          headers: {},
          body: null,
          signal: AbortSignal.timeout(5000),
        }),
      ).rejects.toThrow('resolves to an address on this computer')
      expect(connections).toBe(0)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('recognizes public hostnames versus loopback, private IPs, and reserved local/internal names', () => {
    for (const host of [
      '',
      '127.0.0.1',
      '127.9.8.7',
      '0.0.0.0',
      '10.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '192.168.1.1',
      '::1',
      '[::1]',
      '[::]',
      '[::ffff:127.0.0.1]',
      '[::ffff:7f00:1]',
      '[::ffff:a00:1]',
      '[fe80::1]',
      'fe80::1%eth0',
      '[fc00::1]',
      'localhost',
      'LOCALHOST.',
      'app.localhost',
      'a.b.localhost',
      'local',
      'printer.local',
      'PRINTER.LOCAL.',
      'internal',
      'metadata.google.internal',
      'host.docker.internal',
      'localdomain',
      'localhost.localdomain',
      'home.arpa',
      'router.home.arpa',
      '1.0.0.127.in-addr.arpa',
      '1.0.0.0.ip6.arpa',
      'resolver.arpa',
      'test',
      'service.test',
      'SERVICE.TEST.',
      'sub.service.test',
      'router.lan',
      'nas.home',
      'git.corp',
      'wiki.intranet',
      'api.private',
      'box.localnet',
      'intranet',
      'service.onion',
      'api.proxy-only.invalid',
      'bar.alt',
      '127.1',
      '2606:4700:4700::1111%en0',
      '::ffff:0:127.0.0.1',
    ]) {
      expect(isPublicHost(host), host).toBe(false)
    }
    for (const host of [
      'api.example.com',
      'a.b.cdn.example.org',
      'localhost.example.com',
      'local.example.com',
      'internal.example.com',
      'test.example.com',
      'api.proxy-only.example',
      '8.8.8.8',
    ]) {
      expect(isPublicHost(host), host).toBe(true)
    }
  })

  it('rejects reserved .test hosts in publicLookup before invoking DNS resolution', async () => {
    const resolve = vi.fn((_hostname, _options, callback) =>
      callback(null, [{ address: '198.18.0.12', family: 4 }]),
    )
    const lookup = publicLookup(resolve)
    const error = await new Promise<NodeJS.ErrnoException | null>((resolvePromise) => {
      lookup('service.test', { all: true }, (failure) => resolvePromise(failure))
    })
    expect(error?.code).toBe('EACCES')
    expect(error?.message).toContain('this computer or a private network')
    expect(resolve).not.toHaveBeenCalled()
  })
})

// Minimal self-signed P-256 certificate with a SAN DNS entry, constructed directly in DER so
// proxy TLS tests verify real server identity without committing static keys or shelling out.
function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts)
  const length =
    body.length < 0x80
      ? Buffer.from([body.length])
      : body.length < 0x100
        ? Buffer.from([0x81, body.length])
        : Buffer.from([0x82, body.length >> 8, body.length & 0xff])
  return Buffer.concat([Buffer.from([tag]), length, body])
}

function selfSignedCert(dnsName: string): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const ecdsaSha256 = der(0x30, der(0x06, Buffer.from('2a8648ce3d040302', 'hex')))
  const name = der(
    0x30,
    der(0x31, der(0x30, der(0x06, Buffer.from('550403', 'hex')), der(0x0c, Buffer.from(dnsName)))),
  )
  const validity = der(
    0x30,
    der(0x17, Buffer.from('250101000000Z')),
    der(0x17, Buffer.from('350101000000Z')),
  )
  const sanValue = der(0x30, der(0x82, Buffer.from(dnsName, 'ascii')))
  const sanExt = der(0x30, der(0x06, Buffer.from('551d11', 'hex')), der(0x04, sanValue))
  const bcExt = der(
    0x30,
    der(0x06, Buffer.from('551d13', 'hex')),
    der(0x01, Buffer.from([0xff])),
    der(0x04, der(0x30, der(0x01, Buffer.from([0xff])))),
  )
  const extensions = der(0xa3, der(0x30, bcExt, sanExt))
  const tbs = der(
    0x30,
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1])),
    ecdsaSha256,
    name,
    validity,
    name,
    spki,
    extensions,
  )
  const signature = sign('sha256', tbs, privateKey)
  const certificate = der(0x30, tbs, ecdsaSha256, der(0x03, Buffer.from([0]), signature))
  const cert = `-----BEGIN CERTIFICATE-----\n${certificate.toString('base64').replace(/(.{64})/g, '$1\n')}\n-----END CERTIFICATE-----\n`
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, cert }
}

describe('network.fetch through a proxy', () => {
  const servers: Array<Server | https.Server> = []
  const openSockets = new Set<Duplex>()

  afterEach(async () => {
    for (const socket of openSockets) socket.destroy()
    openSockets.clear()
    await Promise.all(
      servers
        .splice(0)
        .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    )
  })

  interface SeenUpstream {
    method: string
    url: string
    headers: IncomingMessage['headers']
    body: string
  }

  async function startHttpsUpstream(
    dnsName: string,
    handler: (seen: SeenUpstream, res: import('node:http').ServerResponse) => void,
    creds: { key: string; cert: string } = selfSignedCert(dnsName),
  ): Promise<{ port: number; cert: string; seen: SeenUpstream[] }> {
    const seen: SeenUpstream[] = []
    const server = https.createServer(creds, (req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const entry: SeenUpstream = {
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }
        seen.push(entry)
        handler(entry, res)
      })
    })
    server.on('connection', (socket) => {
      openSockets.add(socket)
      socket.on('close', () => openSockets.delete(socket))
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return { port: (server.address() as AddressInfo).port, cert: creds.cert, seen }
  }

  interface MockProxy {
    url: string
    port: number
    tunnels: string[]
    proxyAuthHeaders: Array<string | undefined>
  }

  async function startConnectProxy(options: {
    forwardPort?: number
    stall?: boolean
  }): Promise<MockProxy> {
    const tunnels: string[] = []
    const proxyAuthHeaders: Array<string | undefined> = []
    const server = createServer((_req, res) => {
      res.writeHead(405)
      res.end()
    })
    server.on('connection', (socket) => {
      openSockets.add(socket)
      socket.on('close', () => openSockets.delete(socket))
    })
    server.on('connect', (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
      openSockets.add(clientSocket)
      clientSocket.on('close', () => openSockets.delete(clientSocket))
      tunnels.push(req.url ?? '')
      proxyAuthHeaders.push(req.headers['proxy-authorization'])
      if (options.stall) return
      if (options.forwardPort === undefined) {
        clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
        return
      }
      const upstreamSocket = net.connect(options.forwardPort, '127.0.0.1', () => {
        openSockets.add(upstreamSocket)
        upstreamSocket.on('close', () => openSockets.delete(upstreamSocket))
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) upstreamSocket.write(head)
        upstreamSocket.pipe(clientSocket)
        clientSocket.pipe(upstreamSocket)
      })
      upstreamSocket.on('error', () => clientSocket.destroy())
      clientSocket.on('error', () => upstreamSocket.destroy())
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    return { url: `http://127.0.0.1:${port}`, port, tunnels, proxyAuthHeaders }
  }

  it('reaches an allowed domain through the proxy without requiring local DNS resolution', async () => {
    const host = 'api.proxy-only.example'
    const upstream = await startHttpsUpstream(host, (_seen, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-via': 'upstream' })
      res.end('{"ok":true}')
    })
    const proxy = await startConnectProxy({ forwardPort: upstream.port })
    const localLookups: string[] = []
    const transport = createHttpsTransport({
      env: () => ({ HTTPS_PROXY: proxy.url }),
      platform: 'darwin',
      ca: upstream.cert,
      lookup: (hostname, _options, callback) => {
        localLookups.push(hostname)
        const error = new Error(`ENOTFOUND ${hostname}`) as NodeJS.ErrnoException
        error.code = 'ENOTFOUND'
        callback(error, '', 0)
      },
    })
    const call = networkFetch(transport)
    const answer = await call.run({ pluginId: 'p0123456789ab', permissions: [`network:${host}`] }, [
      `https://${host}/v1/items`,
      { method: 'POST', headers: { 'x-token': 'abc' }, body: '{"q":1}' },
    ])
    expect(answer).toEqual({
      status: 200,
      headers: expect.objectContaining({
        'content-type': 'application/json',
        'x-via': 'upstream',
      }),
      body: '{"ok":true}',
    })
    expect(localLookups).toEqual([])
    expect(proxy.tunnels).toEqual([`${host}:443`])
    expect(upstream.seen).toHaveLength(1)
    expect(upstream.seen[0]).toMatchObject({
      method: 'POST',
      url: '/v1/items',
      body: '{"q":1}',
    })
    expect(upstream.seen[0]!.headers['x-token']).toBe('abc')
  })

  it('sends proxy credentials only to the proxy and supports lowercase proxy env vars', async () => {
    const host = 'api.proxy-only.example'
    const upstream = await startHttpsUpstream(host, (_seen, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('authed')
    })
    const proxy = await startConnectProxy({ forwardPort: upstream.port })
    const transport = createHttpsTransport({
      env: () => ({ https_proxy: `http://alice:secret@127.0.0.1:${proxy.port}` }),
      platform: 'linux',
      ca: upstream.cert,
    })
    const call = networkFetch(transport)
    const answer = await call.run({ pluginId: 'p0123456789ab', permissions: [`network:${host}`] }, [
      `https://${host}/auth`,
    ])
    expect(answer).toMatchObject({ status: 200, body: 'authed' })
    expect(proxy.proxyAuthHeaders).toEqual([
      `Basic ${Buffer.from('alice:secret').toString('base64')}`,
    ])
    expect(upstream.seen[0]!.headers['proxy-authorization']).toBeUndefined()
  })

  it('honors NO_PROXY by falling back to the direct path with the private-IP DNS guard', async () => {
    const proxiedHost = 'api.proxy-only.example'
    const bypassedHost = 'bypass.proxy-only.example'
    const bypassedSubdomain = 'sub.direct.example.org'
    const upstream = await startHttpsUpstream(proxiedHost, (_seen, res) => {
      res.writeHead(200)
      res.end('proxied')
    })
    const proxy = await startConnectProxy({ forwardPort: upstream.port })
    const resolvedLocally: string[] = []
    const transport = createHttpsTransport({
      env: () => ({
        HTTPS_PROXY: proxy.url,
        NO_PROXY: `${bypassedHost}, .direct.example.org`,
      }),
      platform: 'darwin',
      ca: upstream.cert,
      lookup: publicLookup((hostname, _options, callback) => {
        resolvedLocally.push(hostname)
        callback(null, [{ address: '127.0.0.1', family: 4 }])
      }),
    })
    const call = networkFetch(transport)
    const permissions = [
      `network:${proxiedHost}`,
      `network:${bypassedHost}`,
      'network:*.direct.example.org',
    ]

    await expect(
      call.run({ pluginId: 'p0123456789ab', permissions }, [`https://${bypassedHost}/`]),
    ).rejects.toThrow('resolves to an address on this computer or a private network')
    await expect(
      call.run({ pluginId: 'p0123456789ab', permissions }, [`https://${bypassedSubdomain}/`]),
    ).rejects.toThrow('resolves to an address on this computer or a private network')
    expect(resolvedLocally).toEqual([bypassedHost, bypassedSubdomain])
    expect(proxy.tunnels).toEqual([])

    const answer = await call.run({ pluginId: 'p0123456789ab', permissions }, [
      `https://${proxiedHost}/`,
    ])
    expect(answer).toMatchObject({ status: 200, body: 'proxied' })
    expect(proxy.tunnels).toEqual([`${proxiedHost}:443`])
    expect(resolvedLocally).toEqual([bypassedHost, bypassedSubdomain])
  })

  it('blocks undeclared domains, literal loopback/private IPs, and local/internal hosts in proxy mode', async () => {
    const proxy = await startConnectProxy({})
    const transport = createHttpsTransport({
      env: () => ({ HTTPS_PROXY: proxy.url }),
      platform: 'darwin',
    })
    const call = networkFetch(transport)
    const permissions = [
      'network:api.example.com',
      'network:app.localhost',
      'network:printer.local',
      'network:*.google.internal',
      'network:*.home.arpa',
      'network:service.test',
      'network:router.lan',
      'network:service.invalid',
    ]

    for (const url of [
      'https://evil.example.net/',
      'https://127.0.0.1/',
      'https://[::1]/',
      'https://10.0.0.1/',
      'https://169.254.169.254/',
      'https://[::ffff:127.0.0.1]/',
      'https://localhost/',
      'https://app.localhost/',
      'https://printer.local/',
      'https://metadata.google.internal/',
      'https://router.home.arpa/',
      'https://service.test/private',
      'https://router.lan/',
      'https://service.invalid/',
    ]) {
      await expect(
        call.run({ pluginId: 'p0123456789ab', permissions }, [url]),
        url,
      ).rejects.toThrow()
    }

    // Direct transport calls also refuse loopback, private IPs, and reserved local/internal hosts
    // without touching the proxy.
    for (const url of [
      'https://127.0.0.1/',
      'https://[::1]/',
      'https://10.0.0.1/',
      'https://169.254.169.254/',
      'https://[fc00::1]/',
      'https://localhost/',
      'https://app.localhost/',
      'https://printer.local/',
      'https://metadata.google.internal/',
      'https://service.test/private',
      'https://service.test./private',
      'https://router.lan/',
      'https://service.invalid/',
    ]) {
      await expect(
        transport({
          url: new URL(url),
          method: 'GET',
          headers: {},
          body: null,
          signal: AbortSignal.timeout(5000),
        }),
        url,
      ).rejects.toThrow(/this computer or a private network/)
    }

    expect(proxy.tunnels).toEqual([])
  })

  it('never follows redirects automatically and re-checks any redirect target on follow-up calls', async () => {
    const host = 'api.proxy-only.example'
    const bypassedHost = 'bypass.proxy-only.example'
    let nextLocation = 'https://evil.example.net/secret'
    const upstream = await startHttpsUpstream(host, (_seen, res) => {
      res.writeHead(302, { location: nextLocation })
      res.end()
    })
    const proxy = await startConnectProxy({ forwardPort: upstream.port })
    const directLookups: string[] = []
    const transport = createHttpsTransport({
      env: () => ({ HTTPS_PROXY: proxy.url, NO_PROXY: bypassedHost }),
      platform: 'darwin',
      ca: upstream.cert,
      lookup: publicLookup((hostname, _options, callback) => {
        directLookups.push(hostname)
        callback(null, [{ address: '10.0.0.9', family: 4 }])
      }),
    })
    const call = networkFetch(transport)
    const permissions = [`network:${host}`, `network:${bypassedHost}`, 'network:*.google.internal']

    for (const target of [
      'https://evil.example.net/secret',
      'https://127.0.0.1/admin',
      'https://169.254.169.254/latest/meta-data/',
      'https://metadata.google.internal/computeMetadata/v1/',
    ]) {
      nextLocation = target
      const redirect = (await call.run({ pluginId: 'p0123456789ab', permissions }, [
        `https://${host}/go`,
      ])) as { status: number; headers: Record<string, string> }
      expect(redirect.status).toBe(302)
      expect(redirect.headers.location).toBe(target)
      await expect(
        call.run({ pluginId: 'p0123456789ab', permissions }, [redirect.headers.location]),
        target,
      ).rejects.toThrow()
    }

    // A redirect to an allowed domain that matches NO_PROXY falls back to direct + publicLookup.
    nextLocation = `https://${bypassedHost}/next`
    const bypassedRedirect = (await call.run({ pluginId: 'p0123456789ab', permissions }, [
      `https://${host}/go`,
    ])) as { status: number; headers: Record<string, string> }
    expect(bypassedRedirect.status).toBe(302)
    await expect(
      call.run({ pluginId: 'p0123456789ab', permissions }, [bypassedRedirect.headers.location]),
    ).rejects.toThrow('resolves to an address on this computer or a private network')
    expect(directLookups).toEqual([bypassedHost])

    // Only the initial hops to `host` ever went through the proxy.
    expect(proxy.tunnels).toEqual(Array(5).fill(`${host}:443`))
  })

  it('applies dynamic Settings › Advanced proxy updates to subsequent calls', async () => {
    const host = 'api.proxy-only.example'
    const creds = selfSignedCert(host)
    const upstreamFirst = await startHttpsUpstream(
      host,
      (_seen, res) => {
        res.writeHead(200)
        res.end('from-first-proxy')
      },
      creds,
    )
    const upstreamSecond = await startHttpsUpstream(
      host,
      (_seen, res) => {
        res.writeHead(200)
        res.end('from-second-proxy')
      },
      creds,
    )
    const firstProxy = await startConnectProxy({ forwardPort: upstreamFirst.port })
    const secondProxy = await startConnectProxy({ forwardPort: upstreamSecond.port })

    const baseEnv: Env = {}
    let proxySetting: ProxySettings = { mode: 'custom', url: firstProxy.url, noProxy: '' }
    const transport = createHttpsTransport({
      env: () => applyProxy(baseEnv, proxySetting, 'darwin'),
      platform: 'darwin',
      ca: creds.cert,
      lookup: publicLookup((_hostname, _options, callback) =>
        callback(null, [{ address: '127.0.0.1', family: 4 }]),
      ),
    })
    const call = networkFetch(transport)
    const ctx = { pluginId: 'p0123456789ab', permissions: [`network:${host}`] }

    expect(await call.run(ctx, [`https://${host}/a`])).toMatchObject({
      status: 200,
      body: 'from-first-proxy',
    })
    expect(firstProxy.tunnels).toEqual([`${host}:443`])
    expect(secondProxy.tunnels).toEqual([])

    proxySetting = { mode: 'custom', url: secondProxy.url, noProxy: '' }
    expect(await call.run(ctx, [`https://${host}/b`])).toMatchObject({
      status: 200,
      body: 'from-second-proxy',
    })
    expect(firstProxy.tunnels).toEqual([`${host}:443`])
    expect(secondProxy.tunnels).toEqual([`${host}:443`])

    // Switching back to environment mode with no env proxy returns to direct mode.
    proxySetting = { mode: 'environment' }
    await expect(call.run(ctx, [`https://${host}/c`])).rejects.toThrow(
      'resolves to an address on this computer or a private network',
    )
    expect(secondProxy.tunnels).toEqual([`${host}:443`])
  })

  it('still enforces response size, encoding, and abort limits through a proxy', async () => {
    const host = 'api.proxy-only.example'
    const upstream = await startHttpsUpstream(host, (seen, res) => {
      if (seen.url === '/large') {
        res.writeHead(200)
        res.end('x'.repeat(FETCH_RESPONSE_BYTES + 1))
        return
      }
      res.writeHead(200, { 'content-encoding': 'gzip' })
      res.end('encoded')
    })
    const proxy = await startConnectProxy({ forwardPort: upstream.port })
    const transport = createHttpsTransport({
      env: () => ({ HTTPS_PROXY: proxy.url }),
      platform: 'darwin',
      ca: upstream.cert,
    })
    const call = networkFetch(transport)
    const ctx = { pluginId: 'p0123456789ab', permissions: [`network:${host}`] }

    await expect(call.run(ctx, [`https://${host}/large`])).rejects.toThrow(/larger than/)
    await expect(call.run(ctx, [`https://${host}/gzip`])).rejects.toThrow(/encoded as gzip/)

    const stallingProxy = await startConnectProxy({ stall: true })
    const stallingTransport = createHttpsTransport({
      env: () => ({ HTTPS_PROXY: stallingProxy.url }),
      platform: 'darwin',
    })
    const controller = new AbortController()
    const pending = stallingTransport({
      url: new URL(`https://${host}/slow`),
      method: 'GET',
      headers: {},
      body: null,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(new Error('cancelled')), 50)
    await expect(pending).rejects.toThrow('cancelled')
  })

  it('falls back to the OS system proxy when env vars are empty and switches cleanly when turned off', async () => {
    const host = 'api.telegram.example'
    const upstream = await startHttpsUpstream(host, (_seen, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true,"result":{"username":"demo_bot"}}')
    })
    const sysProxy = await startConnectProxy({ forwardPort: upstream.port })
    let systemPac = `PROXY 127.0.0.1:${sysProxy.port}; DIRECT`
    const transport = createHttpsTransport({
      env: () => ({}),
      resolveSystemProxy: async () => systemPac,
      platform: 'win32',
      ca: upstream.cert,
      lookup: publicLookup((_hostname, _options, callback) =>
        callback(null, [{ address: '127.0.0.1', family: 4 }]),
      ),
    })
    const call = networkFetch(transport)
    const ctx = { pluginId: 'p0123456789ab', permissions: [`network:${host}`] }

    expect(await call.run(ctx, [`https://${host}/bot123/getMe`])).toMatchObject({
      status: 200,
      body: '{"ok":true,"result":{"username":"demo_bot"}}',
    })
    expect(sysProxy.tunnels).toEqual([`${host}:443`])

    // Turning the OS system proxy off returns to direct mode guarded by publicLookup.
    systemPac = 'DIRECT'
    await expect(call.run(ctx, [`https://${host}/bot123/getMe`])).rejects.toThrow(
      'resolves to an address on this computer or a private network',
    )
    expect(sysProxy.tunnels).toEqual([`${host}:443`])
  })

  it('supports ALL_PROXY and bare host:port proxy env vars without a scheme', async () => {
    const host = 'api.telegram.example'
    const upstream = await startHttpsUpstream(host, (_seen, res) => {
      res.writeHead(200)
      res.end('via-all-proxy')
    })
    const proxy = await startConnectProxy({ forwardPort: upstream.port })
    const transport = createHttpsTransport({
      env: () => ({ ALL_PROXY: `127.0.0.1:${proxy.port}` }),
      platform: 'win32',
      ca: upstream.cert,
    })
    const call = networkFetch(transport)
    expect(
      await call.run({ pluginId: 'p0123456789ab', permissions: [`network:${host}`] }, [
        `https://${host}/bot123/getMe`,
      ]),
    ).toMatchObject({ status: 200, body: 'via-all-proxy' })
    expect(proxy.tunnels).toEqual([`${host}:443`])
  })

  it('formats timeouts and proxy failures into actionable, credential-free hints', async () => {
    const host = 'api.telegram.example'
    const stallingProxy = await startConnectProxy({ stall: true })
    const proxiedTransport = createHttpsTransport({
      env: () => ({ HTTPS_PROXY: `http://alice:topsecret@127.0.0.1:${stallingProxy.port}` }),
      platform: 'win32',
    })

    // Proxy timeout via AbortSignal.timeout surfaces proxy + target host without leaking credentials.
    await expect(
      proxiedTransport({
        url: new URL(`https://${host}/bot123/getMe`),
        method: 'GET',
        headers: {},
        body: null,
        signal: AbortSignal.timeout(80),
      }),
    ).rejects.toThrow(
      new RegExp(
        `Timed out reaching ${host.replace(/\./g, '\\.')} via proxy http://127\\.0\\.0\\.1:${stallingProxy.port}.*Settings › Advanced`,
      ),
    )

    // Ensure credentials are never leaked even when the proxy rejects or is unreachable.
    const refusingProxy = await startConnectProxy({})
    const refusingTransport = createHttpsTransport({
      env: () => ({ HTTPS_PROXY: `http://alice:topsecret@127.0.0.1:${refusingProxy.port}` }),
      platform: 'win32',
    })
    let refusingMessage = ''
    try {
      await refusingTransport({
        url: new URL(`https://${host}/bot123/getMe`),
        method: 'GET',
        headers: {},
        body: null,
        signal: AbortSignal.timeout(5_000),
      })
    } catch (error) {
      refusingMessage = (error as Error).message
    }
    expect(refusingMessage).toContain(`http://127.0.0.1:${refusingProxy.port}`)
    expect(refusingMessage).toContain('Settings › Advanced')
    expect(refusingMessage).not.toContain('topsecret')
    expect(refusingMessage).not.toContain('alice')

    // Direct timeout surfaces an actionable system/custom proxy hint in both en and zh-CN.
    const directTimeout = formatPluginNetworkError(
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      new URL('https://api.telegram.org/bot123/getMe'),
      { url: null, source: 'direct' },
    )
    expect(directTimeout.message).toContain('api.telegram.org')
    expect(directTimeout.message).toContain('system proxy')
    expect(directTimeout.message).toContain('Settings › Advanced')
    expect(directTimeout.message).not.toBe('The operation was aborted due to timeout')

    setLocale('zh-CN')
    try {
      const zhTimeout = formatPluginNetworkError(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
        new URL('https://api.telegram.org/bot123/getMe'),
        { url: null, source: 'direct' },
      )
      expect(zhTimeout.message).toContain('api.telegram.org')
      expect(zhTimeout.message).toContain('系统代理')
      expect(zhTimeout.message).toContain('设置 › 高级')
    } finally {
      setLocale('en')
    }
  })

  it('rejects network.fetch and network.download targets declared only as manifest url setting defaults (#6377)', async () => {
    let hits = 0
    const server = createServer((_req, res) => {
      hits++
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('local-secret')
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const origin = `http://127.0.0.1:${port}`

    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-network-custom-default-'))
    try {
      const source = path.join(root, 'source')
      await mkdir(path.join(source, 'sh.kettu'), { recursive: true })
      await writeFile(
        path.join(source, 'plugin.json'),
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
          name: 'default-url-probe',
          version: '1.0.0',
          extensions: {
            'sh.kettu': {
              format: 1,
              script: './sh.kettu/main.js',
              api: 1,
              permissions: ['network.custom'],
              settings: [{ key: 'endpoint', type: 'url', title: 'Endpoint', default: origin }],
            },
          },
        }),
      )
      await writeFile(path.join(source, 'sh.kettu', 'main.js'), 'export {}')

      let saved = emptyPluginsFile()
      const plugins = new PluginsService({
        userDataPath: root,
        file: {
          load: async () => structuredClone(saved),
          save: (next) => {
            saved = structuredClone(next)
          },
          flush: async () => {},
        },
        log: () => {},
        appVersion: '0.3.0',
        settings: async () => ({ skills: [], servers: [] }),
        editSettings: async () => {},
        keepSkill: async () => {},
        workflows: {
          install: async () => 'w1',
          remove: async () => {},
          changed: () => {},
        },
        kettu: async () => {
          throw new Error('unused')
        },
        listing: async () => {
          throw new Error('unused')
        },
        changed: () => {},
      })
      await plugins.load()
      const plan = await plugins.inspect({ kind: 'local', path: source })
      const installed = await plugins.install(plan.token)

      const fetchCall = networkFetch(httpsTransport, {
        customOrigins: (id) => plugins.customOrigins(id),
        customTransport: createCustomHttpTransport(),
      })
      const files = new PluginFiles()
      const downloadCall = networkDownload(createBinaryHttpsTransport(), {
        files,
        customOrigins: (id) => plugins.customOrigins(id),
        customTransport: createCustomBinaryTransport(),
      })
      const ctx = { pluginId: installed.id, permissions: ['network.custom'] }

      // Manifest default alone must NOT authorize loopback fetch or download.
      await expect(fetchCall.run(ctx, [`${origin}/json/list`])).rejects.toThrow()
      await expect(downloadCall.run(ctx, [`${origin}/json/list`])).rejects.toThrow()
      expect(hits).toBe(0)

      // Once the user explicitly saves the URL setting, custom origin access succeeds.
      await plugins.setSetting(installed.id, 'endpoint', origin)
      expect(await fetchCall.run(ctx, [`${origin}/json/list`])).toMatchObject({
        status: 200,
        body: 'local-secret',
      })
      expect(hits).toBe(1)

      // Clearing the URL setting immediately blocks custom origin access again.
      await plugins.setSetting(installed.id, 'endpoint', '')
      await expect(fetchCall.run(ctx, [`${origin}/json/list`])).rejects.toThrow()
      expect(hits).toBe(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects reserved .test hosts across plugin and MCP public proxy fetches while allowing explicit network.custom (#6599)', async () => {
    const host = 'service.test'
    const upstream = await startHttpsUpstream(host, (_seen, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('private-test-service')
    })
    const proxy = await startConnectProxy({ forwardPort: upstream.port })

    const httpsT = createHttpsTransport({
      env: () => ({ HTTPS_PROXY: proxy.url }),
      platform: 'linux',
      ca: upstream.cert,
    })
    const binaryT = createBinaryHttpsTransport({
      env: () => ({ HTTPS_PROXY: proxy.url }),
      platform: 'linux',
      ca: upstream.cert,
    })
    const pluginCall = networkFetch(httpsT, {
      customOrigins: (id) => (id === 'p-custom' ? [`https://${host}`] : []),
      customTransport: createCustomHttpTransport({
        env: () => ({ HTTPS_PROXY: proxy.url }),
        platform: 'linux',
        ca: upstream.cert,
      }),
    })

    // Exact network:service.test permission must still be rejected before tunneling.
    await expect(
      pluginCall.run({ pluginId: 'p0123456789ab', permissions: [`network:${host}`] }, [
        `https://${host}/private`,
      ]),
    ).rejects.toThrow(/this computer or a private network/)

    // Direct public HTTPS and binary transports must reject .test before touching the proxy.
    await expect(
      httpsT({
        url: new URL(`https://${host}/private`),
        method: 'GET',
        headers: {},
        body: null,
        signal: AbortSignal.timeout(5000),
      }),
    ).rejects.toThrow(/this computer or a private network/)
    await expect(
      binaryT({
        url: new URL(`https://${host}/private`),
        headers: {},
        maxBytes: 1024,
        signal: AbortSignal.timeout(5000),
      }),
    ).rejects.toThrow(/this computer or a private network/)

    // Default non-local MCP public fetch must reject .test before opening a proxy tunnel.
    const publicFetch = createPublicFetch({
      env: () => ({ HTTPS_PROXY: proxy.url }),
      platform: 'linux',
    })
    await expect(publicFetch(`https://${host}/mcp`)).rejects.toThrow(McpEndpointError)
    await expect(publicFetch(`https://${host}/mcp`)).rejects.toThrow(/public HTTPS/i)

    expect(proxy.tunnels).toEqual([])
    expect(upstream.seen).toHaveLength(0)

    // Explicitly configured network.custom origin still reaches the internal .test service.
    const customAnswer = await pluginCall.run(
      { pluginId: 'p-custom', permissions: ['network.custom'] },
      [`https://${host}/private`],
    )
    expect(customAnswer).toMatchObject({ status: 200, body: 'private-test-service' })
    expect(proxy.tunnels).toEqual([`${host}:443`])
    expect(upstream.seen).toHaveLength(1)
  })

  it('expands network.fetch request and response caps for syncBackend plugins on HTTPS and network.custom while keeping 256 KB caps for non-sync plugins (#7682)', async () => {
    const host = 'dav.example.com'
    const stored = new Map<string, string>()
    const envelope2MiB = JSON.stringify({
      domain: 'skills',
      itemId: 'large-skill',
      generation: 1,
      revision: 7,
      etag: '"rev-7"',
      schemaVersion: 1,
      sizeBytes: 1_572_864,
      deleted: false,
      tombstoneExpiresAt: null,
      deviceId: 'dev-1',
      updatedAt: 1_700_000_000_000,
      ciphertextBase64: 'A'.repeat(PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes),
    })
    expect(Buffer.byteLength(envelope2MiB)).toBeGreaterThan(
      PLUGIN_SYNC_LIMITS.maxCiphertextBase64Bytes,
    )
    expect(Buffer.byteLength(envelope2MiB)).toBeLessThan(FETCH_SYNC_REQUEST_BYTES)

    const handleVaultRequest = (
      seen: { method: string; url: string; body: string },
      res: import('node:http').ServerResponse,
    ): void => {
      if (seen.method === 'PUT') {
        stored.set(seen.url, seen.body)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
        return
      }
      if (seen.url === '/over-sync-content-length') {
        const body = 'X'.repeat(FETCH_SYNC_RESPONSE_BYTES + 1)
        res.writeHead(200, {
          'content-type': 'text/plain',
          'content-length': String(Buffer.byteLength(body)),
        })
        res.end(body)
        return
      }
      if (seen.url === '/over-sync-chunked') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        const chunk = 'Y'.repeat(512 * 1024)
        for (let i = 0; i < 6; i++) res.write(chunk)
        res.end()
        return
      }
      if (seen.url === '/over-default') {
        const body = 'Z'.repeat(FETCH_RESPONSE_BYTES + 1)
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end(body)
        return
      }
      const body = stored.get(seen.url)
      if (body === undefined) {
        res.writeHead(404)
        res.end('missing')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(body)
    }

    const httpsUpstream = await startHttpsUpstream(host, handleVaultRequest)
    const proxy = await startConnectProxy({ forwardPort: httpsUpstream.port })
    const customServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        handleVaultRequest(
          {
            method: req.method ?? '',
            url: req.url ?? '',
            body: Buffer.concat(chunks).toString('utf8'),
          },
          res,
        )
      })
    })
    servers.push(customServer)
    await new Promise<void>((resolve) => customServer.listen(0, '127.0.0.1', resolve))
    const customOrigin = `http://127.0.0.1:${(customServer.address() as AddressInfo).port}`

    const httpsT = createHttpsTransport({
      env: () => ({ HTTPS_PROXY: proxy.url }),
      platform: 'linux',
      ca: httpsUpstream.cert,
    })
    const customT = createCustomHttpTransport()
    const fetchCall = networkFetch(httpsT, {
      customOrigins: () => [customOrigin],
      customTransport: customT,
      isSyncBackend: (id) => id === 'p-sync',
    })

    const syncHttpsCtx = { pluginId: 'p-sync', permissions: [`network:${host}`] }
    const regularHttpsCtx = {
      pluginId: 'p-regular',
      permissions: [`network:${host}`],
      // Even if a caller passes syncBackend: true in context, isSyncBackend takes precedence.
      syncBackend: true,
    }
    const syncCustomCtx = { pluginId: 'p-sync', permissions: ['network.custom'] }
    const regularCustomCtx = { pluginId: 'p-regular', permissions: ['network.custom'] }

    // 1. syncBackend uploads and downloads a >2 MiB ciphertext JSON envelope over public HTTPS.
    expect(
      await fetchCall.run(syncHttpsCtx, [
        `https://${host}/items/large-skill`,
        { method: 'PUT', body: envelope2MiB },
      ]),
    ).toMatchObject({ status: 200, body: '{"ok":true}' })
    expect(await fetchCall.run(syncHttpsCtx, [`https://${host}/items/large-skill`])).toMatchObject({
      status: 200,
      body: envelope2MiB,
    })

    // 2. syncBackend uploads and downloads the same >2 MiB envelope over network.custom HTTP.
    expect(
      await fetchCall.run(syncCustomCtx, [
        `${customOrigin}/items/custom-large-skill`,
        { method: 'PUT', body: envelope2MiB },
      ]),
    ).toMatchObject({ status: 200, body: '{"ok":true}' })
    expect(
      await fetchCall.run(syncCustomCtx, [`${customOrigin}/items/custom-large-skill`]),
    ).toMatchObject({ status: 200, body: envelope2MiB })

    // 3. syncBackend still enforces the 2560 KB request and response caps (Content-Length + chunked).
    const overSyncBody = 'W'.repeat(FETCH_SYNC_REQUEST_BYTES + 1)
    await expect(
      fetchCall.run(syncHttpsCtx, [
        `https://${host}/too-big`,
        { method: 'PUT', body: overSyncBody },
      ]),
    ).rejects.toThrow(/larger than 2560 KB/)
    await expect(
      fetchCall.run(syncHttpsCtx, [`https://${host}/over-sync-content-length`]),
    ).rejects.toThrow(/larger than 2560 KB/)
    await expect(
      fetchCall.run(syncHttpsCtx, [`https://${host}/over-sync-chunked`]),
    ).rejects.toThrow(/larger than 2560 KB/)
    await expect(
      fetchCall.run(syncCustomCtx, [`${customOrigin}/over-sync-content-length`]),
    ).rejects.toThrow(/larger than 2560 KB/)
    await expect(
      fetchCall.run(syncCustomCtx, [`${customOrigin}/over-sync-chunked`]),
    ).rejects.toThrow(/larger than 2560 KB/)

    // 4. Non-sync plugins remain strictly capped at 256 KB on both HTTPS and network.custom.
    const overDefaultBody = 'N'.repeat(FETCH_REQUEST_BYTES + 1)
    await expect(
      fetchCall.run(regularHttpsCtx, [
        `https://${host}/items/regular`,
        { method: 'PUT', body: overDefaultBody },
      ]),
    ).rejects.toThrow(/larger than 256 KB/)
    await expect(fetchCall.run(regularHttpsCtx, [`https://${host}/over-default`])).rejects.toThrow(
      /larger than 256 KB/,
    )
    await expect(
      fetchCall.run(regularCustomCtx, [
        `${customOrigin}/items/regular`,
        { method: 'PUT', body: overDefaultBody },
      ]),
    ).rejects.toThrow(/larger than 256 KB/)
    await expect(fetchCall.run(regularCustomCtx, [`${customOrigin}/over-default`])).rejects.toThrow(
      /larger than 256 KB/,
    )

    // 5. Without an isSyncBackend callback, context.syncBackend enables expanded caps cleanly.
    const contextOnlyCall = networkFetch(httpsT)
    expect(
      await contextOnlyCall.run(
        { pluginId: 'p-ctx-sync', permissions: [`network:${host}`], syncBackend: true },
        [`https://${host}/items/large-skill`],
      ),
    ).toMatchObject({ status: 200, body: envelope2MiB })
  })
})
