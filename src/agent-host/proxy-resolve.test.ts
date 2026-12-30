import { generateKeyPairSync, sign } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import net, { type AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BYPASS_EXAMPLES } from '@shared/proxy-bypass.examples'
import { proxyFetch } from './proxy-fetch'
import {
  createProxyAgent,
  matchesNoProxy,
  normalizeProxyUrl,
  parseMacScutilProxy,
  parsePacProxyResult,
  parseWindowsInternetSettings,
  parseWindowsRegQueryOutput,
  redactCredentialsInText,
  redactProxyUrl,
  resolveProxyForUrl,
  resolveProxyFromEnv,
} from './proxy-resolve'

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

describe('proxy URL normalization and redaction', () => {
  it('normalizes bare host:port and socks aliases while rejecting unsupported schemes', () => {
    expect(normalizeProxyUrl('127.0.0.1:7890')).toBe('http://127.0.0.1:7890')
    expect(normalizeProxyUrl('http://127.0.0.1:7890/')).toBe('http://127.0.0.1:7890')
    expect(normalizeProxyUrl('https://proxy.example.com:8443')).toBe(
      'https://proxy.example.com:8443',
    )
    expect(normalizeProxyUrl('socks://127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080')
    expect(normalizeProxyUrl('socks5h://user:pass@127.0.0.1:10808')).toBe(
      'socks5://user:pass@127.0.0.1:10808',
    )
    expect(normalizeProxyUrl('ftp://proxy.example.com:21')).toBeNull()
    expect(normalizeProxyUrl('http://127.0.0.1:0')).toBeNull()
    expect(normalizeProxyUrl('http://127.0.0.1:00')).toBeNull()
    expect(normalizeProxyUrl('socks5://127.0.0.1:0')).toBeNull()
    expect(normalizeProxyUrl('http://127.0.0.1:3128/path')).toBeNull()
    expect(normalizeProxyUrl('http://alice:s3cr3t@127.0.0.1:3128/path')).toBeNull()
    expect(normalizeProxyUrl('http://127.0.0.1:3128?q=1')).toBeNull()
    expect(normalizeProxyUrl('http://127.0.0.1:3128#frag')).toBeNull()
    expect(normalizeProxyUrl('http://127.0.0.1:3128//')).toBeNull()
    expect(normalizeProxyUrl('socks5://127.0.0.1:1080/path')).toBeNull()
    expect(normalizeProxyUrl('http://alice:s3cr3t@127.0.0.1:3128/')).toBe(
      'http://alice:s3cr3t@127.0.0.1:3128',
    )
    expect(normalizeProxyUrl('not a proxy')).toBeNull()
    expect(normalizeProxyUrl('')).toBeNull()
  })

  it('strips credentials from proxy URLs and arbitrary error messages', () => {
    // prettier-ignore
    for (const [raw, safe] of [[' alice:secret@127.0.0.1:0', 'http://127.0.0.1:0'], ['alice:p://w@127.0.0.1:0', '127.0.0.1:0'], ['123user:p://w@bad host:8080', 'bad host:8080'], ['alice:p/w@bad host:8080', 'bad host:8080'], ['not a url', 'not a url'], ['alice:1234/secret@127.0.0.1:8080', '127.0.0.1:8080'], ['alice:1234\\secret@127.0.0.1:8080', '127.0.0.1:8080'], ['alice:1234?secret@127.0.0.1:8080', '127.0.0.1:8080'], ['alice:1234#secret@127.0.0.1:8080', '127.0.0.1:8080'], ['host\\alice:secret@127.0.0.1:8080', '127.0.0.1:8080'], ['http://alice:1234/secret@127.0.0.1:8080', 'http://127.0.0.1:8080'], ['http://alice:1234\\secret@127.0.0.1:8080', 'http://127.0.0.1:8080'], ['http://alice:1234?secret@127.0.0.1:8080', 'http://127.0.0.1:8080'], ['http://alice:1234#secret@127.0.0.1:8080', 'http://127.0.0.1:8080'], ['http://host\\alice:secret@127.0.0.1:8080', 'http://127.0.0.1:8080']] as const) {
      expect(redactProxyUrl(raw)).toBe(safe)
      expect(() => createProxyAgent(raw, true)).toThrow('Invalid proxy URL: ' + safe)
    }
    expect(redactProxyUrl('http://alice:secret@127.0.0.1:7890')).toBe('http://127.0.0.1:7890')
    expect(redactProxyUrl('socks5://user:p%40ss@127.0.0.1:10808')).toBe('socks5://127.0.0.1:10808')
    expect(
      redactCredentialsInText(
        'Failed to tunnel via http://alice:secret@127.0.0.1:7890: HTTP/1.1 407',
      ),
    ).toBe('Failed to tunnel via http://127.0.0.1:7890: HTTP/1.1 407')
  })
})

describe('PAC and OS system proxy parsing', () => {
  it('parses Electron/Chromium PAC strings in priority order', () => {
    expect(parsePacProxyResult('DIRECT')).toBeNull()
    expect(parsePacProxyResult('DIRECT; PROXY 127.0.0.1:7890')).toBeNull()
    expect(parsePacProxyResult('PROXY 127.0.0.1:7890; DIRECT')).toBe('http://127.0.0.1:7890')
    expect(parsePacProxyResult('HTTPS proxy.corp.example:443; DIRECT')).toBe(
      'https://proxy.corp.example',
    )
    expect(parsePacProxyResult('HTTPS proxy.corp.example:8443; DIRECT')).toBe(
      'https://proxy.corp.example:8443',
    )
    expect(parsePacProxyResult('SOCKS5 127.0.0.1:10808; DIRECT')).toBe('socks5://127.0.0.1:10808')
    expect(parsePacProxyResult('SOCKS 127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080')
    expect(parsePacProxyResult('SOCKS4 127.0.0.1:1080; PROXY 127.0.0.1:7890')).toBe(
      'http://127.0.0.1:7890',
    )
    expect(parsePacProxyResult('PROXY [::1]:7890')).toBe('http://[::1]:7890')
  })

  it('matches comma/semicolon NO_PROXY and Windows ProxyOverride patterns', () => {
    expect(matchesNoProxy(new URL('https://api.telegram.org/'), 'api.telegram.org')).toBe(true)
    expect(matchesNoProxy(new URL('https://sub.corp.example/'), '.corp.example')).toBe(true)
    expect(matchesNoProxy(new URL('https://a.internal.test/'), '*.internal.test')).toBe(true)
    expect(matchesNoProxy(new URL('https://intranet/'), '<local>')).toBe(true)
    expect(matchesNoProxy(new URL('https://api.telegram.org/'), '<local>;localhost;127.*')).toBe(
      false,
    )
    expect(matchesNoProxy(new URL('https://api.example.com:8443/'), 'api.example.com:8443')).toBe(
      true,
    )
    expect(matchesNoProxy(new URL('https://api.example.com/'), 'api.example.com:8443')).toBe(false)
    expect(matchesNoProxy(new URL('https://api.telegram.org/'), '*')).toBe(true)
  })

  it('matches a list as the desktop does, and looks no name up', () => {
    for (const { list, url, direct } of BYPASS_EXAMPLES) {
      expect(matchesNoProxy(new URL(url), list), `${list} ${url}`).toBe(direct)
    }
  })

  it("reads the short ranges of macOS's own exceptions", () => {
    const output = [
      '<dictionary> {',
      '  ExceptionsList : <array> {',
      '    0 : *.local',
      '    1 : 169.254/16',
      '  }',
      '  HTTPEnable : 1',
      '  HTTPPort : 7890',
      '  HTTPProxy : 127.0.0.1',
      '}',
    ].join('\n')
    expect(parseMacScutilProxy(output, new URL('http://169.254.3.4/'))).toBeNull()
    expect(parseMacScutilProxy(output, new URL('http://169.1.3.4/'))).toBe('http://127.0.0.1:7890')
  })

  it('parses Windows Internet Settings registry output for single and per-scheme proxies', () => {
    const rawReg = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    127.0.0.1:7890',
      '    ProxyOverride    REG_SZ    localhost;127.*;*.local;<local>',
    ].join('\r\n')
    const parsed = parseWindowsRegQueryOutput(rawReg)
    expect(parsed).toEqual({
      proxyEnable: 1,
      proxyServer: '127.0.0.1:7890',
      proxyOverride: 'localhost;127.*;*.local;<local>',
    })
    expect(parseWindowsInternetSettings(parsed, new URL('https://api.telegram.org/getMe'))).toBe(
      'http://127.0.0.1:7890',
    )
    expect(parseWindowsInternetSettings(parsed, new URL('https://printer.local/'))).toBeNull()
    expect(parseWindowsInternetSettings(parsed, new URL('https://intranet/'))).toBeNull()

    expect(
      parseWindowsInternetSettings(
        { proxyEnable: 0, proxyServer: '127.0.0.1:7890', proxyOverride: '' },
        new URL('https://api.telegram.org/'),
      ),
    ).toBeNull()

    const perScheme = {
      proxyEnable: 1,
      proxyServer: 'http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:10808',
      proxyOverride: '',
    }
    expect(parseWindowsInternetSettings(perScheme, new URL('https://api.telegram.org/'))).toBe(
      'http://127.0.0.1:7891',
    )
    expect(parseWindowsInternetSettings(perScheme, new URL('http://example.com/'))).toBe(
      'http://127.0.0.1:7890',
    )

    const socksOnly = {
      proxyEnable: 1,
      proxyServer: 'socks=127.0.0.1:10808',
      proxyOverride: '',
    }
    expect(parseWindowsInternetSettings(socksOnly, new URL('https://api.telegram.org/'))).toBe(
      'socks5://127.0.0.1:10808',
    )
  })

  it('parses macOS scutil --proxy output including HTTP, HTTPS, SOCKS, and exceptions', () => {
    const scutilHttps = [
      '<dictionary> {',
      '  ExceptionsList : <array> {',
      '    0 : *.local',
      '    1 : 169.254/16',
      '  }',
      '  HTTPEnable : 1',
      '  HTTPPort : 7890',
      '  HTTPProxy : 127.0.0.1',
      '  HTTPSEnable : 1',
      '  HTTPSPort : 7890',
      '  HTTPSProxy : 127.0.0.1',
      '}',
    ].join('\n')
    expect(parseMacScutilProxy(scutilHttps, new URL('https://api.telegram.org/'))).toBe(
      'http://127.0.0.1:7890',
    )
    expect(parseMacScutilProxy(scutilHttps, new URL('https://host.local/'))).toBeNull()

    const scutilSocks = [
      '<dictionary> {',
      '  SOCKSEnable : 1',
      '  SOCKSPort : 10808',
      '  SOCKSProxy : 127.0.0.1',
      '}',
    ].join('\n')
    expect(parseMacScutilProxy(scutilSocks, new URL('https://api.telegram.org/'))).toBe(
      'socks5://127.0.0.1:10808',
    )
  })
})

describe('resolveProxyForUrl precedence', () => {
  it('prefers env/custom over system proxy, honors ALL_PROXY and NO_PROXY, and skips loopback', async () => {
    const systemResolver = vi.fn(async () => 'PROXY 127.0.0.1:7890; DIRECT')

    // 1. Env HTTPS_PROXY wins without consulting system proxy.
    expect(
      await resolveProxyForUrl(
        new URL('https://api.telegram.org/'),
        { HTTPS_PROXY: '127.0.0.1:9000' },
        'win32',
        systemResolver,
      ),
    ).toEqual({ url: 'http://127.0.0.1:9000', source: 'env' })
    expect(systemResolver).not.toHaveBeenCalled()

    // 2. ALL_PROXY acts as fallback when scheme-specific var is absent.
    expect(
      await resolveProxyForUrl(
        new URL('https://api.telegram.org/'),
        { ALL_PROXY: 'socks5://127.0.0.1:10808' },
        'darwin',
        systemResolver,
      ),
    ).toEqual({ url: 'socks5://127.0.0.1:10808', source: 'env' })

    // 3. NO_PROXY match forces direct and does not fall back to system proxy.
    expect(
      await resolveProxyForUrl(
        new URL('https://api.telegram.org/'),
        { HTTPS_PROXY: 'http://127.0.0.1:9000', NO_PROXY: 'api.telegram.org' },
        'win32',
        systemResolver,
      ),
    ).toEqual({ url: null, source: 'direct' })
    expect(systemResolver).not.toHaveBeenCalled()

    // 4. Empty env falls back to OS system proxy.
    expect(
      await resolveProxyForUrl(new URL('https://api.telegram.org/'), {}, 'win32', systemResolver),
    ).toEqual({ url: 'http://127.0.0.1:7890', source: 'system' })
    expect(systemResolver).toHaveBeenCalledTimes(1)

    // 5. Loopback URLs always bypass proxies without invoking the resolver.
    expect(
      await resolveProxyForUrl(new URL('http://127.0.0.1:8080/'), {}, 'win32', systemResolver),
    ).toEqual({ url: null, source: 'direct' })
    expect(systemResolver).toHaveBeenCalledTimes(1)
  })

  it('treats an undefined env as empty without throwing on NO_PROXY lookup', async () => {
    const systemResolver = vi.fn(async () => 'PROXY 127.0.0.1:7890; DIRECT')
    const target = new URL('https://lookaside.facebook.com/lookaside/muse/download/')

    expect(resolveProxyFromEnv(target, undefined, 'linux')).toEqual({
      resolved: { url: null, source: 'direct' },
      bypassedByNoProxy: false,
    })
    expect(await resolveProxyForUrl(target, undefined, 'linux')).toEqual({
      url: null,
      source: 'direct',
    })
    expect(await resolveProxyForUrl(target, undefined, 'linux', systemResolver)).toEqual({
      url: 'http://127.0.0.1:7890',
      source: 'system',
    })
    expect(systemResolver).toHaveBeenCalledTimes(1)
  })
})

describe('SOCKS5 proxy agent', () => {
  const servers: Array<net.Server | https.Server> = []
  const sockets = new Set<Duplex>()

  afterEach(async () => {
    for (const socket of sockets) socket.destroy()
    sockets.clear()
    await Promise.all(
      servers
        .splice(0)
        .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    )
  })

  async function startMockSocks5Server(options: {
    forwardPort?: number
    expectedAuth?: { user: string; pass: string }
    replyCode?: number
  }): Promise<{ port: number; targets: string[]; auths: Array<{ user: string; pass: string }> }> {
    const targets: string[] = []
    const auths: Array<{ user: string; pass: string }> = []
    const server = net.createServer((client) => {
      sockets.add(client)
      client.on('close', () => sockets.delete(client))
      let stage: 'greeting' | 'auth' | 'connect' | 'piping' = 'greeting'
      let buf: Buffer = Buffer.alloc(0)

      client.on('data', (chunk: Buffer) => {
        if (stage === 'piping') return
        buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk])
        for (;;) {
          if (stage === 'greeting') {
            if (buf.length < 2) return
            const nMethods = buf[1]!
            if (buf.length < 2 + nMethods) return
            const methods = buf.subarray(2, 2 + nMethods)
            buf = buf.subarray(2 + nMethods)
            if (options.expectedAuth) {
              if (!methods.includes(0x02)) {
                client.end(Buffer.from([0x05, 0xff]))
                return
              }
              stage = 'auth'
              client.write(Buffer.from([0x05, 0x02]))
            } else {
              stage = 'connect'
              client.write(Buffer.from([0x05, 0x00]))
            }
            continue
          }
          if (stage === 'auth') {
            if (buf.length < 2) return
            const uLen = buf[1]!
            if (buf.length < 2 + uLen + 1) return
            const user = buf.subarray(2, 2 + uLen).toString('utf8')
            const pLen = buf[2 + uLen]!
            if (buf.length < 2 + uLen + 1 + pLen) return
            const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8')
            buf = buf.subarray(3 + uLen + pLen)
            auths.push({ user, pass })
            const ok = options.expectedAuth?.user === user && options.expectedAuth?.pass === pass
            client.write(Buffer.from([0x01, ok ? 0x00 : 0x01]))
            if (!ok) {
              client.end()
              return
            }
            stage = 'connect'
            continue
          }
          if (stage === 'connect') {
            if (buf.length < 5) return
            const atyp = buf[3]!
            let host: string
            let portOffset: number
            if (atyp === 0x03) {
              const len = buf[4]!
              if (buf.length < 5 + len + 2) return
              host = buf.subarray(5, 5 + len).toString('utf8')
              portOffset = 5 + len
            } else if (atyp === 0x01) {
              if (buf.length < 10) return
              host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
              portOffset = 8
            } else {
              client.end()
              return
            }
            const port = buf.readUInt16BE(portOffset)
            const rest = buf.subarray(portOffset + 2)
            buf = Buffer.alloc(0)
            targets.push(`${host}:${port}`)

            const rep = options.replyCode ?? 0x00
            if (rep !== 0x00 || options.forwardPort === undefined) {
              client.end(Buffer.from([0x05, rep || 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
              return
            }

            const upstream = net.connect(options.forwardPort, '127.0.0.1', () => {
              sockets.add(upstream)
              upstream.on('close', () => sockets.delete(upstream))
              stage = 'piping'
              client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
              if (rest.length > 0) upstream.write(rest)
              client.pipe(upstream)
              upstream.pipe(client)
            })
            upstream.on('error', () => client.destroy())
            client.on('error', () => upstream.destroy())
            return
          }
        }
      })
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return { port: (server.address() as AddressInfo).port, targets, auths }
  }

  it('tunnels HTTPS traffic over SOCKS5 with optional username/password auth and remote DNS', async () => {
    const host = 'api.telegram-socks.invalid'
    const creds = selfSignedCert(host)
    const upstream = https.createServer(creds, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
    servers.push(upstream)
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const upstreamPort = (upstream.address() as AddressInfo).port

    const socks = await startMockSocks5Server({
      forwardPort: upstreamPort,
      expectedAuth: { user: 'bot', pass: 's@cret' },
    })

    const agent = createProxyAgent(`socks5://bot:s%40cret@127.0.0.1:${socks.port}`, true, {
      ca: creds.cert,
    })
    try {
      const body = await new Promise<string>((resolve, reject) => {
        const req = https.request(
          `https://${host}/bot123/getMe`,
          { method: 'GET', agent, ca: creds.cert },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
          },
        )
        req.on('error', reject)
        req.end()
      })
      expect(body).toBe('{"ok":true}')
      expect(socks.targets).toEqual([`${host}:443`])
      expect(socks.auths).toEqual([{ user: 'bot', pass: 's@cret' }])
    } finally {
      agent.destroy()
    }
  })

  it.each([
    ['b%40t', 'pa%ss', 'b@t', 'pa%ss'],
    ['bot%', 'pa%25ss', 'bot%', 'pa%ss'],
    ['bot', 'end%', 'bot', 'end%'],
  ])('handles bare percent signs in SOCKS5 auth (%#)', async (username, password, user, pass) => {
    const socks = await startMockSocks5Server({ expectedAuth: { user, pass }, replyCode: 0x05 })
    const auth = `${username}:${password}`
    const url = `socks5://${auth}@127.0.0.1:${socks.port}`
    const fetcher = proxyFetch(() => ({ ALL_PROXY: url }), 'linux')
    await expect(fetcher('https://example.test/')).rejects.toMatchObject({
      message: 'SOCKS5 tunnel to example.test:443 failed: connection refused',
    })
    const agent = createProxyAgent(url, false)
    try {
      const req = http.request('http://example.test/', { agent })
      const failure = new Promise<Error>((resolve) => req.on('error', resolve))
      req.end()
      expect((await failure).message).toBe(
        'SOCKS5 tunnel to example.test:80 failed: connection refused',
      )
    } finally {
      agent.destroy()
    }
    expect(socks.targets).toEqual(['example.test:443', 'example.test:80'])
  })

  it('surfaces a clear error when the SOCKS5 server refuses the tunnel', async () => {
    const socks = await startMockSocks5Server({ replyCode: 0x05 })
    const agent = createProxyAgent(`socks5://127.0.0.1:${socks.port}`, true)
    try {
      await expect(
        new Promise<void>((resolve, reject) => {
          const req = https.request('https://api.telegram.org/getMe', { agent }, () => resolve())
          req.on('error', reject)
          req.end()
        }),
      ).rejects.toThrow(/SOCKS5 tunnel to api\.telegram\.org:443 failed: connection refused/)
    } finally {
      agent.destroy()
    }
  })
})
