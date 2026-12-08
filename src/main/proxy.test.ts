import type { ProxyConfig, WebContents } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { appliesCustomProxyToBrowser, type ProxySettings } from '@shared/settings'
import {
  BROWSER_LOOPBACK_BYPASS_RULES,
  BrowserProxySync,
  CustomProxyAuthHandler,
  browserProxyBypassRules,
  browserSessionProxy,
  detectUnsupportedSocksProxyAuth,
  matchesCustomProxyAuth,
  normalizeProxyHost,
  parseCustomProxyAuth,
  sessionProxy,
} from './proxy'

describe('sessionProxy', () => {
  it('falls back to system mode when proxy mode is environment and no proxy env vars are set', () => {
    expect(sessionProxy({ mode: 'environment' }, {})).toEqual({ mode: 'system' })
    expect(sessionProxy({ mode: 'environment' }, { NO_PROXY: 'localhost,.internal' })).toEqual({
      mode: 'system',
    })
    expect(sessionProxy({ mode: 'environment' }, { HTTPS_PROXY: 'not a proxy url' })).toEqual({
      mode: 'system',
    })
  })

  it('uses HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY in environment mode with credentials stripped', () => {
    expect(
      sessionProxy(
        { mode: 'environment' },
        {
          HTTP_PROXY: 'http://alice:secret@127.0.0.1:7890/ignored',
          HTTPS_PROXY: 'http://alice:secret@127.0.0.1:7890',
          NO_PROXY: 'localhost; .internal, ::1, LOCALHOST',
        },
        'darwin',
      ),
    ).toEqual({
      mode: 'fixed_servers',
      proxyRules: 'http://127.0.0.1:7890',
      proxyBypassRules: 'localhost,.internal,[::1]',
    })

    // 仅设置 HTTPS_PROXY 时只为 https 流量配置代理，并支持裸 host:port。
    expect(
      sessionProxy({ mode: 'environment' }, { https_proxy: '127.0.0.1:7890' }, 'linux'),
    ).toEqual({
      mode: 'fixed_servers',
      proxyRules: 'https=http://127.0.0.1:7890',
      proxyBypassRules: '',
    })

    // HTTP_PROXY 与 HTTPS_PROXY 不同时生成分协议规则。
    expect(
      sessionProxy(
        { mode: 'environment' },
        {
          HTTP_PROXY: 'http://proxy-a.corp:8080',
          HTTPS_PROXY: 'https://proxy-b.corp:8443',
        },
        'linux',
      ),
    ).toEqual({
      mode: 'fixed_servers',
      proxyRules: 'http=http://proxy-a.corp:8080;https=https://proxy-b.corp:8443',
      proxyBypassRules: '',
    })

    // ALL_PROXY 充当缺失协议的回退，并将 socks5h/socks 规范为 socks5。
    expect(
      sessionProxy(
        { mode: 'environment' },
        {
          HTTPS_PROXY: 'http://127.0.0.1:7890',
          ALL_PROXY: 'socks5h://127.0.0.1:10808',
        },
        'linux',
      ),
    ).toEqual({
      mode: 'fixed_servers',
      proxyRules: 'http=socks5://127.0.0.1:10808;https=http://127.0.0.1:7890',
      proxyBypassRules: '',
    })

    expect(
      sessionProxy({ mode: 'environment' }, { all_proxy: 'socks://127.0.0.1:10808' }, 'darwin'),
    ).toEqual({
      mode: 'fixed_servers',
      proxyRules: 'socks5://127.0.0.1:10808',
      proxyBypassRules: '',
    })
  })

  it('respects POSIX uppercase precedence and Windows case-insensitive env matching', () => {
    expect(
      sessionProxy(
        { mode: 'environment' },
        {
          HTTPS_PROXY: 'http://upper.corp:8080',
          https_proxy: 'http://lower.corp:8080',
        },
        'darwin',
      ),
    ).toEqual({
      mode: 'fixed_servers',
      proxyRules: 'https=http://upper.corp:8080',
      proxyBypassRules: '',
    })

    expect(
      sessionProxy(
        { mode: 'environment' },
        {
          Https_Proxy: 'http://127.0.0.1:7890',
          Http_Proxy: 'http://127.0.0.1:7890',
          No_Proxy: 'localhost',
        },
        'win32',
      ),
    ).toEqual({
      mode: 'fixed_servers',
      proxyRules: 'http://127.0.0.1:7890',
      proxyBypassRules: 'localhost',
    })
  })

  it('strips credentials and path from custom proxy URLs', () => {
    expect(
      sessionProxy({
        mode: 'custom',
        url: 'http://alice:secret@proxy.example.com:8080/path?ignored=1',
        noProxy: 'localhost, .internal',
      }),
    ).toEqual({
      proxyRules: 'http://proxy.example.com:8080',
      proxyBypassRules: 'localhost, .internal',
    })
  })

  it('falls back to system mode if the proxy URL cannot be parsed', () => {
    expect(sessionProxy({ mode: 'custom', url: 'not a url', noProxy: '' })).toEqual({
      mode: 'system',
    })
  })
})

describe('browserProxyBypassRules', () => {
  it('always includes local dev-server and loopback hosts when noProxy is empty', () => {
    expect(browserProxyBypassRules('')).toBe(BROWSER_LOOPBACK_BYPASS_RULES.join(','))
  })

  it('merges comma, semicolon, and newline separated rules without duplicates', () => {
    const rules = browserProxyBypassRules(
      'localhost, 127.0.0.1; .internal\n*.corp.example, ::1, LOCALHOST, .internal, <local>',
    )
    expect(rules.split(',')).toEqual([
      'localhost',
      '127.0.0.1',
      '.internal',
      '*.corp.example',
      '[::1]',
      '<local>',
      '*.localhost',
      '*.test',
    ])
  })

  it('strips <-loopback> and loopback subtract rules while keeping other subtract rules', () => {
    const rules = browserProxyBypassRules(
      '<-loopback>, <-LOOPBACK>, -localhost, -localhost:3000, -127.0.0.1, -127.0.0.1:5173, -[::1], -::1, -*.localhost, -app.localhost, -*.test, -dev.test, -corp.internal, .company.local',
    )
    const entries = rules.split(',')
    expect(entries).toContain('-corp.internal')
    expect(entries).toContain('.company.local')
    for (const loopback of BROWSER_LOOPBACK_BYPASS_RULES) {
      expect(entries).toContain(loopback)
    }
    expect(entries.some((entry) => entry.toLowerCase() === '<-loopback>')).toBe(false)
    expect(entries.some((entry) => entry.startsWith('-localhost'))).toBe(false)
    expect(entries.some((entry) => entry.startsWith('-127.'))).toBe(false)
    expect(entries.some((entry) => entry.startsWith('-[::1]'))).toBe(false)
    expect(entries.some((entry) => entry.includes('.test') && entry.startsWith('-'))).toBe(false)
  })
})

describe('browserSessionProxy', () => {
  it('stays on system proxy for environment mode and custom proxy without opt-in', () => {
    expect(browserSessionProxy({ mode: 'environment' })).toEqual({ mode: 'system' })
    expect(
      browserSessionProxy({
        mode: 'custom',
        url: 'http://127.0.0.1:7890',
        noProxy: '.internal',
      }),
    ).toEqual({ mode: 'system' })
    expect(
      browserSessionProxy({
        mode: 'custom',
        url: 'http://127.0.0.1:7890',
        noProxy: '.internal',
        applyToBrowser: false,
      }),
    ).toEqual({ mode: 'system' })
  })

  it('applies custom HTTP/HTTPS/SOCKS5/IPv6 proxy URLs with loopback protection when opted in', () => {
    expect(
      browserSessionProxy({
        mode: 'custom',
        url: 'http://user:pass@127.0.0.1:7890/extra',
        noProxy: '.internal, 10.0.0.0/8',
        applyToBrowser: true,
      }),
    ).toEqual({
      mode: 'fixed_servers',
      proxyRules: 'http://127.0.0.1:7890',
      proxyBypassRules: '.internal,10.0.0.0/8,localhost,*.localhost,127.0.0.1,[::1],*.test',
    })

    expect(
      browserSessionProxy({
        mode: 'custom',
        url: 'socks5://[::1]:10808',
        noProxy: '',
        applyToBrowser: true,
      }),
    ).toEqual({
      mode: 'fixed_servers',
      proxyRules: 'socks5://[::1]:10808',
      proxyBypassRules: 'localhost,*.localhost,127.0.0.1,[::1],*.test',
    })
  })
})

describe('BrowserProxySync', () => {
  it('leaves the browser partition untouched while the opt-in toggle stays off', async () => {
    const setProxy = vi.fn(async () => {})
    const sync = new BrowserProxySync({ setProxy })

    await sync.sync({ mode: 'environment' })
    await sync.sync({ mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: '' })
    await sync.sync({
      mode: 'custom',
      url: 'http://127.0.0.1:7890',
      noProxy: '.internal',
      applyToBrowser: false,
    })

    expect(setProxy).not.toHaveBeenCalled()
  })

  it('dynamically applies custom proxy updates and restores system proxy on toggle off or mode switch', async () => {
    const calls: ProxyConfig[] = []
    const sync = new BrowserProxySync({
      setProxy: async (config) => {
        calls.push(config)
      },
    })

    // Opt in on save.
    await sync.sync({
      mode: 'custom',
      url: 'http://127.0.0.1:7890',
      noProxy: '.internal',
      applyToBrowser: true,
    })
    // Identical effective config is deduplicated.
    await sync.sync({
      mode: 'custom',
      url: '  http://127.0.0.1:7890  ',
      noProxy: '.internal',
      applyToBrowser: true,
    })
    // Updating noProxy or URL pushes the new config immediately.
    await sync.sync({
      mode: 'custom',
      url: 'socks5://127.0.0.1:10808',
      noProxy: '.corp.local',
      applyToBrowser: true,
    })
    // Turning the toggle off restores the system proxy.
    await sync.sync({
      mode: 'custom',
      url: 'socks5://127.0.0.1:10808',
      noProxy: '.corp.local',
      applyToBrowser: false,
    })
    // Switching back to environment while already on system proxy is deduplicated.
    await sync.sync({ mode: 'environment' })
    // Re-enabling then switching directly to environment also restores system proxy.
    await sync.sync({
      mode: 'custom',
      url: 'http://127.0.0.1:7890',
      noProxy: '',
      applyToBrowser: true,
    })
    await sync.sync({ mode: 'environment' })

    expect(calls).toEqual([
      {
        mode: 'fixed_servers',
        proxyRules: 'http://127.0.0.1:7890',
        proxyBypassRules: '.internal,localhost,*.localhost,127.0.0.1,[::1],*.test',
      },
      {
        mode: 'fixed_servers',
        proxyRules: 'socks5://127.0.0.1:10808',
        proxyBypassRules: '.corp.local,localhost,*.localhost,127.0.0.1,[::1],*.test',
      },
      { mode: 'system' },
      {
        mode: 'fixed_servers',
        proxyRules: 'http://127.0.0.1:7890',
        proxyBypassRules: 'localhost,*.localhost,127.0.0.1,[::1],*.test',
      },
      { mode: 'system' },
    ])
  })

  it('serializes and coalesces rapid concurrent proxy updates', async () => {
    const calls: ProxyConfig[] = []
    let releaseFirst: (() => void) | null = null
    const firstStarted = new Promise<void>((resolve) => {
      const originalResolve = resolve
      releaseFirst = originalResolve
    })
    let unblockFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      unblockFirst = resolve
    })

    const sync = new BrowserProxySync({
      setProxy: async (config) => {
        calls.push(config)
        if (calls.length === 1) {
          releaseFirst?.()
          await firstGate
        }
      },
    })

    const first = sync.sync({
      mode: 'custom',
      url: 'http://127.0.0.1:7890',
      noProxy: '',
      applyToBrowser: true,
    })
    await firstStarted

    // Rapid intermediate update superseded before the first call settles.
    void sync.sync({ mode: 'environment' })
    const latest = sync.sync({
      mode: 'custom',
      url: 'http://127.0.0.1:7891',
      noProxy: '.local',
      applyToBrowser: true,
    })

    unblockFirst()
    await Promise.all([first, latest, sync.ready()])

    expect(calls).toEqual([
      {
        mode: 'fixed_servers',
        proxyRules: 'http://127.0.0.1:7890',
        proxyBypassRules: 'localhost,*.localhost,127.0.0.1,[::1],*.test',
      },
      {
        mode: 'fixed_servers',
        proxyRules: 'http://127.0.0.1:7891',
        proxyBypassRules: '.local,localhost,*.localhost,127.0.0.1,[::1],*.test',
      },
    ])
  })

  it('reports setProxy failures via onError and allows retrying the same config', async () => {
    const onError = vi.fn()
    let failOnce = true
    const setProxy = vi.fn(async () => {
      if (failOnce) {
        failOnce = false
        throw new Error('setProxy failed')
      }
    })
    const sync = new BrowserProxySync({ setProxy }, { onError })
    const proxy = {
      mode: 'custom' as const,
      url: 'http://127.0.0.1:7890',
      noProxy: '',
      applyToBrowser: true,
    }

    await sync.sync(proxy)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(setProxy).toHaveBeenCalledTimes(1)

    await sync.sync(proxy)
    expect(setProxy).toHaveBeenCalledTimes(2)
  })
})

describe('custom proxy auth parsing and matching (#3622)', () => {
  it('parses HTTP/HTTPS credentials with URL-decoded special characters and default ports', () => {
    const httpDefault = parseCustomProxyAuth({
      mode: 'custom',
      url: 'http://alice%40corp:p%40ss%3Aw%2Frd%25%201@Proxy.Example.COM/ignored',
      noProxy: '',
    })
    expect(httpDefault).toMatchObject({
      protocol: 'http:',
      host: 'proxy.example.com',
      port: 80,
      username: 'alice@corp',
      password: 'p@ss:w/rd% 1',
      endpoint: 'http://proxy.example.com:80',
    })

    const httpsDefault = parseCustomProxyAuth({
      mode: 'custom',
      url: 'https://token-only@secure-proxy.internal',
      noProxy: '',
    })
    expect(httpsDefault).toMatchObject({
      protocol: 'https:',
      host: 'secure-proxy.internal',
      port: 443,
      username: 'token-only',
      password: '',
      endpoint: 'https://secure-proxy.internal:443',
    })

    const passwordOnly = parseCustomProxyAuth({
      mode: 'custom',
      url: 'http://:s3cr3t@127.0.0.1:8080',
      noProxy: '',
    })
    expect(passwordOnly).toMatchObject({
      host: '127.0.0.1',
      port: 8080,
      username: '',
      password: 's3cr3t',
    })
  })

  it('normalizes IPv6 literals and matches case-insensitively regardless of brackets', () => {
    const ipv6 = parseCustomProxyAuth({
      mode: 'custom',
      url: 'http://user:pass@[2001:0DB8:0000::1]:8080',
      noProxy: '',
    })
    expect(ipv6).not.toBeNull()
    expect(ipv6!.host).toBe('2001:db8::1')
    expect(ipv6!.endpoint).toBe('http://[2001:db8::1]:8080')
    expect(normalizeProxyHost('[::1]')).toBe('::1')
    expect(normalizeProxyHost('::1')).toBe('::1')

    expect(
      matchesCustomProxyAuth(ipv6!, {
        isProxy: true,
        host: '2001:db8::1',
        port: 8080,
      }),
    ).toBe(true)
    expect(
      matchesCustomProxyAuth(ipv6!, {
        isProxy: true,
        host: '[2001:0DB8::1]',
        port: 8080,
      }),
    ).toBe(true)
    expect(
      matchesCustomProxyAuth(ipv6!, {
        isProxy: true,
        host: '2001:db8::2',
        port: 8080,
      }),
    ).toBe(false)
    expect(
      matchesCustomProxyAuth(ipv6!, {
        isProxy: true,
        host: '2001:db8::1',
        port: 8081,
      }),
    ).toBe(false)
    expect(
      matchesCustomProxyAuth(ipv6!, {
        isProxy: false,
        host: '2001:db8::1',
        port: 8080,
      }),
    ).toBe(false)
  })

  it('returns null from parseCustomProxyAuth for environment mode, unauthenticated proxies, and SOCKS proxies', () => {
    expect(parseCustomProxyAuth({ mode: 'environment' })).toBeNull()
    expect(
      parseCustomProxyAuth({
        mode: 'custom',
        url: 'http://proxy.example.com:8080',
        noProxy: '',
      }),
    ).toBeNull()
    expect(
      parseCustomProxyAuth({
        mode: 'custom',
        url: 'socks5://alice:secret@127.0.0.1:1080',
        noProxy: '',
      }),
    ).toBeNull()
  })

  it('detects unsupported SOCKS credentials with a redacted endpoint', () => {
    const detected = detectUnsupportedSocksProxyAuth(
      {
        mode: 'custom',
        url: 'socks5://alice:super-secret-pw@127.0.0.1:1080',
        noProxy: '',
      },
      {},
    )
    expect(detected).toEqual({
      protocol: 'socks5:',
      endpoint: 'socks5://127.0.0.1:1080',
    })
    expect(JSON.stringify(detected)).not.toContain('alice')
    expect(JSON.stringify(detected)).not.toContain('super-secret-pw')

    // 环境变量模式同样检测带内联凭据的 SOCKS 代理并脱敏。
    const envDetected = detectUnsupportedSocksProxyAuth(
      { mode: 'environment' },
      { ALL_PROXY: 'socks5h://bob:env-secret@127.0.0.1:10808' },
      'linux',
    )
    expect(envDetected).toEqual({
      protocol: 'socks5:',
      endpoint: 'socks5://127.0.0.1:10808',
    })
    expect(JSON.stringify(envDetected)).not.toContain('bob')
    expect(JSON.stringify(envDetected)).not.toContain('env-secret')

    expect(detectUnsupportedSocksProxyAuth({ mode: 'environment' }, {})).toBeNull()

    expect(
      detectUnsupportedSocksProxyAuth(
        {
          mode: 'custom',
          url: 'socks5://127.0.0.1:1080',
          noProxy: '',
        },
        {},
      ),
    ).toBeNull()
    expect(
      detectUnsupportedSocksProxyAuth(
        {
          mode: 'custom',
          url: 'http://alice:secret@127.0.0.1:8080',
          noProxy: '',
        },
        {},
      ),
    ).toBeNull()
  })
})

describe('CustomProxyAuthHandler (#3622)', () => {
  const makeEvent = () => ({ preventDefault: vi.fn() })
  const makeWebContents = (sessionToken: object): WebContents =>
    ({ session: sessionToken }) as unknown as WebContents

  it('supplies decoded credentials for matching main-process proxy challenges (webContents = null)', () => {
    const proxy: ProxySettings = {
      mode: 'custom',
      url: 'http://alice%40corp:s3cr%40t%3A1@proxy.example.com:8080',
      noProxy: '',
    }
    const handler = new CustomProxyAuthHandler({ getProxy: () => proxy })
    const event = makeEvent()
    const callback = vi.fn()

    const handled = handler.handleLogin(
      event,
      null,
      { url: 'https://www.kettu.sh/api/oauth/token', firstAuthAttempt: true },
      { isProxy: true, host: 'PROXY.EXAMPLE.COM', port: 8080 },
      callback,
    )

    expect(handled).toBe(true)
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(callback).toHaveBeenCalledWith('alice@corp', 's3cr@t:1')
  })

  it('never intercepts non-proxy Basic Auth or mismatched host/port challenges', () => {
    const proxy: ProxySettings = {
      mode: 'custom',
      url: 'http://alice:secret@proxy.example.com:8080',
      noProxy: '',
    }
    const handler = new CustomProxyAuthHandler({ getProxy: () => proxy })

    const cases = [
      // Origin server HTTP 401 Basic Auth with identical host and port.
      { isProxy: false, host: 'proxy.example.com', port: 8080 },
      // Different proxy host.
      { isProxy: true, host: 'other-proxy.example.com', port: 8080 },
      // Different proxy port.
      { isProxy: true, host: 'proxy.example.com', port: 3128 },
    ]

    for (const authInfo of cases) {
      const event = makeEvent()
      const callback = vi.fn()
      const handled = handler.handleLogin(
        event,
        null,
        { url: 'https://www.kettu.sh/api/oauth/token', firstAuthAttempt: true },
        authInfo,
        callback,
      )
      expect(handled).toBe(false)
      expect(event.preventDefault).not.toHaveBeenCalled()
      expect(callback).not.toHaveBeenCalled()
    }
  })

  it('scopes webContents authentication strictly to the allowed browser session when applyToBrowser is enabled', () => {
    const browserSessionToken = { id: 'browser' }
    const otherSessionToken = { id: 'main-window' }
    let proxy: ProxySettings = {
      mode: 'custom',
      url: 'http://alice:secret@proxy.example.com:8080',
      noProxy: '',
      applyToBrowser: false,
    }
    const handler = new CustomProxyAuthHandler({
      getProxy: () => proxy,
      allowWebContents: (wc, current) =>
        appliesCustomProxyToBrowser(current) &&
        (wc as unknown as { session: object }).session === browserSessionToken,
    })

    // Built-in browser opt-in is off -> do not intercept browser webContents.
    const blockedEvent = makeEvent()
    const blockedCb = vi.fn()
    expect(
      handler.handleLogin(
        blockedEvent,
        makeWebContents(browserSessionToken),
        { url: 'https://example.com', firstAuthAttempt: true },
        { isProxy: true, host: 'proxy.example.com', port: 8080 },
        blockedCb,
      ),
    ).toBe(false)
    expect(blockedCb).not.toHaveBeenCalled()

    // Opt-in enabled -> allow browser session, still ignore unrelated webContents.
    proxy = { ...proxy, applyToBrowser: true }
    const otherEvent = makeEvent()
    const otherCb = vi.fn()
    expect(
      handler.handleLogin(
        otherEvent,
        makeWebContents(otherSessionToken),
        { url: 'https://example.com', firstAuthAttempt: true },
        { isProxy: true, host: 'proxy.example.com', port: 8080 },
        otherCb,
      ),
    ).toBe(false)
    expect(otherCb).not.toHaveBeenCalled()

    const allowedEvent = makeEvent()
    const allowedCb = vi.fn()
    expect(
      handler.handleLogin(
        allowedEvent,
        makeWebContents(browserSessionToken),
        { url: 'https://example.com', firstAuthAttempt: true },
        { isProxy: true, host: 'proxy.example.com', port: 8080 },
        allowedCb,
      ),
    ).toBe(true)
    expect(allowedCb).toHaveBeenCalledWith('alice', 'secret')
  })

  it('prevents 407 retry loops on wrong credentials, trips the circuit breaker, resets on proxy update, and never logs plaintext credentials', () => {
    let now = 1000
    let proxy: ProxySettings = {
      mode: 'custom',
      url: 'http://corp-user:TopSecretPass!99@proxy.example.com:8080',
      noProxy: '',
    }
    const warnings: string[] = []
    const handler = new CustomProxyAuthHandler({
      getProxy: () => proxy,
      onWarn: (msg) => warnings.push(msg),
      now: () => now,
      maxAttemptsPerRequest: 2,
      maxRejectedChallenges: 2,
      windowMs: 15_000,
    })

    // First attempt submits credentials.
    const cb1 = vi.fn()
    expect(
      handler.handleLogin(
        makeEvent(),
        null,
        { url: 'https://www.kettu.sh/api/oauth/token', firstAuthAttempt: true },
        { isProxy: true, host: 'proxy.example.com', port: 8080 },
        cb1,
      ),
    ).toBe(true)
    expect(cb1).toHaveBeenCalledWith('corp-user', 'TopSecretPass!99')

    // Proxy rejects with 407 again (`firstAuthAttempt: false`) -> cancel immediately.
    const ev2 = makeEvent()
    const cb2 = vi.fn()
    expect(
      handler.handleLogin(
        ev2,
        null,
        { url: 'https://www.kettu.sh/api/oauth/token', firstAuthAttempt: false },
        { isProxy: true, host: 'proxy.example.com', port: 8080 },
        cb2,
      ),
    ).toBe(true)
    expect(ev2.preventDefault).toHaveBeenCalledTimes(1)
    expect(cb2).toHaveBeenCalledWith()

    // Second rejected challenge trips the circuit breaker for the same credential.
    const cb3 = vi.fn()
    handler.handleLogin(
      makeEvent(),
      null,
      { url: 'https://www.kettu.sh/api/account', firstAuthAttempt: false },
      { isProxy: true, host: 'proxy.example.com', port: 8080 },
      cb3,
    )
    expect(cb3).toHaveBeenCalledWith()

    // Subsequent new request with unchanged bad credential is immediately suppressed.
    const cb4 = vi.fn()
    handler.handleLogin(
      makeEvent(),
      null,
      { url: 'https://www.kettu.sh/api/profile', firstAuthAttempt: true },
      { isProxy: true, host: 'proxy.example.com', port: 8080 },
      cb4,
    )
    expect(cb4).toHaveBeenCalledWith()

    // Updating proxy settings and resetting clears the breaker immediately.
    proxy = {
      mode: 'custom',
      url: 'http://corp-user:CorrectPass!2026@proxy.example.com:8080',
      noProxy: '',
    }
    handler.reset()

    const cb5 = vi.fn()
    handler.handleLogin(
      makeEvent(),
      null,
      { url: 'https://www.kettu.sh/api/oauth/token', firstAuthAttempt: true },
      { isProxy: true, host: 'proxy.example.com', port: 8080 },
      cb5,
    )
    expect(cb5).toHaveBeenCalledWith('corp-user', 'CorrectPass!2026')

    // Verify all warning logs are redacted and contain zero plaintext credentials.
    expect(warnings.length).toBeGreaterThanOrEqual(2)
    for (const msg of warnings) {
      expect(msg).toContain('http://proxy.example.com:8080')
      expect(msg).not.toContain('corp-user')
      expect(msg).not.toContain('TopSecretPass!99')
      expect(msg).not.toContain('CorrectPass!2026')
    }

    // Also verify fallback attempt cap when `firstAuthAttempt` stays true for the same URL.
    now += 100
    const cb6 = vi.fn()
    handler.handleLogin(
      makeEvent(),
      null,
      { url: 'https://www.kettu.sh/api/oauth/token', firstAuthAttempt: true },
      { isProxy: true, host: 'proxy.example.com', port: 8080 },
      cb6,
    )
    expect(cb6).toHaveBeenCalledWith('corp-user', 'CorrectPass!2026')

    const cb7 = vi.fn()
    handler.handleLogin(
      makeEvent(),
      null,
      { url: 'https://www.kettu.sh/api/oauth/token', firstAuthAttempt: true },
      { isProxy: true, host: 'proxy.example.com', port: 8080 },
      cb7,
    )
    expect(cb7).toHaveBeenCalledWith()

    // Once the rolling window expires, requests can authenticate again.
    now += 20_000
    const cb8 = vi.fn()
    handler.handleLogin(
      makeEvent(),
      null,
      { url: 'https://www.kettu.sh/api/oauth/token', firstAuthAttempt: true },
      { isProxy: true, host: 'proxy.example.com', port: 8080 },
      cb8,
    )
    expect(cb8).toHaveBeenCalledWith('corp-user', 'CorrectPass!2026')
  })

  it('allows concurrent distinct requests with valid credentials without false circuit-breaking', () => {
    const proxy: ProxySettings = {
      mode: 'custom',
      url: 'http://alice:valid@proxy.example.com:8080',
      noProxy: '',
    }
    const handler = new CustomProxyAuthHandler({ getProxy: () => proxy })

    for (let i = 0; i < 6; i++) {
      const cb = vi.fn()
      const handled = handler.handleLogin(
        makeEvent(),
        null,
        { url: `https://www.kettu.sh/api/resource/${i}`, firstAuthAttempt: true },
        { isProxy: true, host: 'proxy.example.com', port: 8080 },
        cb,
      )
      expect(handled).toBe(true)
      expect(cb).toHaveBeenCalledWith('alice', 'valid')
    }
  })

  it('authenticates main-process environment proxy requests by scheme and never exposes env credentials to webContents', () => {
    const warnings: string[] = []
    const env: NodeJS.ProcessEnv = {
      HTTP_PROXY: 'http://http-user:http-pass@proxy.corp:8080',
      HTTPS_PROXY: 'http://https-user:https-pass@proxy.corp:8080',
    }
    const handler = new CustomProxyAuthHandler({
      getProxy: () => ({ mode: 'environment' }),
      getEnv: () => env,
      platform: 'linux',
      allowWebContents: () => true,
      onWarn: (msg) => warnings.push(msg),
    })

    // HTTPS 请求使用 HTTPS_PROXY 凭据。
    const httpsCb = vi.fn()
    expect(
      handler.handleLogin(
        makeEvent(),
        null,
        { url: 'https://lh3.googleusercontent.com/avatar', firstAuthAttempt: true },
        { isProxy: true, host: 'proxy.corp', port: 8080 },
        httpsCb,
      ),
    ).toBe(true)
    expect(httpsCb).toHaveBeenCalledWith('https-user', 'https-pass')

    // HTTP 请求使用 HTTP_PROXY 凭据。
    const httpCb = vi.fn()
    expect(
      handler.handleLogin(
        makeEvent(),
        null,
        { url: 'http://example.com/resource', firstAuthAttempt: true },
        { isProxy: true, host: 'proxy.corp', port: 8080 },
        httpCb,
      ),
    ).toBe(true)
    expect(httpCb).toHaveBeenCalledWith('http-user', 'http-pass')

    // 即使 allowWebContents 返回 true，环境变量凭据也绝不提供给 WebContents。
    const wcCb = vi.fn()
    expect(
      handler.handleLogin(
        makeEvent(),
        makeWebContents({ id: 'browser' }),
        { url: 'https://example.com', firstAuthAttempt: true },
        { isProxy: true, host: 'proxy.corp', port: 8080 },
        wcCb,
      ),
    ).toBe(false)
    expect(wcCb).not.toHaveBeenCalled()

    // 若仅 HTTP_PROXY 含凭据而 HTTPS_PROXY 无凭据，HTTPS 请求绝不串用 HTTP_PROXY 凭据。
    const isolatedHandler = new CustomProxyAuthHandler({
      getProxy: () => ({ mode: 'environment' }),
      getEnv: () => ({
        HTTP_PROXY: 'http://http-only:secret@proxy.corp:8080',
        HTTPS_PROXY: 'http://proxy.corp:8080',
      }),
      platform: 'linux',
    })
    const crossCb = vi.fn()
    expect(
      isolatedHandler.handleLogin(
        makeEvent(),
        null,
        { url: 'https://www.kettu.sh/api/v1/me', firstAuthAttempt: true },
        { isProxy: true, host: 'proxy.corp', port: 8080 },
        crossCb,
      ),
    ).toBe(false)
    expect(crossCb).not.toHaveBeenCalled()

    // 环境变量代理被 407 拒绝时取消并输出脱敏告警。
    const rejectCb = vi.fn()
    expect(
      handler.handleLogin(
        makeEvent(),
        null,
        { url: 'https://lh3.googleusercontent.com/avatar', firstAuthAttempt: false },
        { isProxy: true, host: 'proxy.corp', port: 8080 },
        rejectCb,
      ),
    ).toBe(true)
    expect(rejectCb).toHaveBeenCalledWith()
    expect(
      warnings.some((w) => w.includes('Environment proxy') && w.includes('proxy.corp:8080')),
    ).toBe(true)
    for (const msg of warnings) {
      expect(msg).not.toContain('https-user')
      expect(msg).not.toContain('https-pass')
    }
  })
})
