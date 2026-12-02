import type { ProxyConfig } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import {
  BROWSER_LOOPBACK_BYPASS_RULES,
  BrowserProxySync,
  browserProxyBypassRules,
  browserSessionProxy,
  sessionProxy,
} from './proxy'

describe('sessionProxy', () => {
  it('returns system mode when proxy mode is environment', () => {
    expect(sessionProxy({ mode: 'environment' })).toEqual({ mode: 'system' })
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
