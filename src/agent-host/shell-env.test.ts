// Unit tests for shell-env proxy resolution: global proxy, per-agent follow/direct/custom overrides,
// case-insensitive stripping, Windows single-case writes, and loopback NO_PROXY guarantees (#3108).

import { describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import type { AgentProxySettings, ProxySettings } from '@shared/settings'
import type { Env } from './find-command'
import {
  applyAgentProxy,
  applyProxy,
  ensureLoopbackNoProxy,
  EnvironmentService,
  mergeLoopbackNoProxy,
  stripProxyEnv,
} from './shell-env'

function createEnvService(options: { platform: Platform; baseEnv: Env }): EnvironmentService {
  return new EnvironmentService({
    platform: options.platform,
    nodeRuntime: { command: process.execPath, env: {} },
    baseEnv: options.baseEnv,
    resolve: async ({ baseEnv }) => ({
      env: baseEnv,
      source: 'inherited',
      shell: null,
      durationMs: 0,
      warning: null,
    }),
    probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
  })
}

describe('stripProxyEnv and loopback NO_PROXY helpers', () => {
  it('strips HTTP_PROXY, HTTPS_PROXY, ALL_PROXY, and NO_PROXY in every letter case', () => {
    const cleaned = stripProxyEnv({
      PATH: '/usr/bin',
      HOME: '/Users/alice',
      HTTP_PROXY: 'http://a:1',
      http_proxy: 'http://a:1',
      HTTPS_PROXY: 'http://b:2',
      https_proxy: 'http://b:2',
      ALL_PROXY: 'socks5://c:3',
      all_proxy: 'socks5://c:3',
      NO_PROXY: '.corp',
      no_proxy: '.corp',
      Http_Proxy: 'http://mixed:4',
      No_Proxy: 'mixed.local',
      CUSTOM_VAR: 'keep',
    })
    expect(cleaned).toEqual({
      PATH: '/usr/bin',
      HOME: '/Users/alice',
      CUSTOM_VAR: 'keep',
    })
  })

  it('merges user NO_PROXY lists with localhost, 127.0.0.1, and ::1 without duplicates', () => {
    expect(mergeLoopbackNoProxy('')).toBe('localhost,127.0.0.1,::1')
    expect(mergeLoopbackNoProxy('.internal; LOCALHOST\n10.0.0.0/8, <LOCAL>')).toBe(
      '.internal,localhost,10.0.0.0/8,<local>,127.0.0.1,::1',
    )
  })

  it('adds loopback NO_PROXY only when an active proxy variable exists', () => {
    const clean = { PATH: '/usr/bin' }
    expect(ensureLoopbackNoProxy(clean, 'darwin')).toBe(clean)

    const withPosix = ensureLoopbackNoProxy(
      { PATH: '/usr/bin', https_proxy: 'http://127.0.0.1:7890', no_proxy: '.corp' },
      'darwin',
    )
    expect(withPosix.NO_PROXY).toBe('.corp,localhost,127.0.0.1,::1')
    expect(withPosix.no_proxy).toBe('.corp,localhost,127.0.0.1,::1')

    const withWin = ensureLoopbackNoProxy(
      { PATH: 'C:\\Windows', https_proxy: 'http://127.0.0.1:7890', no_proxy: '.corp' },
      'win32',
    )
    expect(withWin.NO_PROXY).toBe('.corp,localhost,127.0.0.1,::1')
    expect('no_proxy' in withWin).toBe(false)
  })
})

describe('applyAgentProxy (#3108)', () => {
  const baseWithOsProxy: Env = {
    PATH: '/usr/bin',
    HTTP_PROXY: 'http://os-proxy:8080',
    http_proxy: 'http://os-proxy:8080',
    HTTPS_PROXY: 'http://os-proxy:8080',
    https_proxy: 'http://os-proxy:8080',
    ALL_PROXY: 'socks5://os-proxy:1080',
    all_proxy: 'socks5://os-proxy:1080',
    NO_PROXY: '.os.local',
    no_proxy: '.os.local',
    Http_Proxy: 'http://mixed-os:8080',
  }

  const globalCustom: ProxySettings = {
    mode: 'custom',
    url: 'http://global-proxy:8888',
    noProxy: '.global.local',
  }

  it('follows global environment or custom proxy when override is absent or follow', () => {
    for (const override of [undefined, { mode: 'follow' } as AgentProxySettings]) {
      const envInherited = applyAgentProxy(
        baseWithOsProxy,
        { mode: 'environment' },
        override,
        'darwin',
      )
      expect(envInherited).toEqual(applyProxy(baseWithOsProxy, { mode: 'environment' }, 'darwin'))
      expect(envInherited.HTTPS_PROXY).toBe('http://os-proxy:8080')
      expect(envInherited.NO_PROXY).toBe('.os.local,localhost,127.0.0.1,::1')

      const envGlobalCustom = applyAgentProxy(baseWithOsProxy, globalCustom, override, 'darwin')
      expect(envGlobalCustom).toEqual(applyProxy(baseWithOsProxy, globalCustom, 'darwin'))
      expect(envGlobalCustom.HTTP_PROXY).toBe('http://global-proxy:8888')
      expect(envGlobalCustom.HTTPS_PROXY).toBe('http://global-proxy:8888')
      expect(envGlobalCustom.http_proxy).toBe('http://global-proxy:8888')
      expect(envGlobalCustom.https_proxy).toBe('http://global-proxy:8888')
      expect(envGlobalCustom.ALL_PROXY).toBeUndefined()
      expect(envGlobalCustom.all_proxy).toBeUndefined()
      expect(envGlobalCustom.NO_PROXY).toBe('.global.local,localhost,127.0.0.1,::1')
      expect(envGlobalCustom.no_proxy).toBe('.global.local,localhost,127.0.0.1,::1')
    }
  })

  it('strips all proxy environment variables in direct mode even when global or OS proxy is set', () => {
    for (const globalProxy of [{ mode: 'environment' } as ProxySettings, globalCustom]) {
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        const direct = applyAgentProxy(baseWithOsProxy, globalProxy, { mode: 'direct' }, platform)
        expect(direct).toEqual({ PATH: '/usr/bin' })
        for (const key of Object.keys(direct)) {
          expect(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']).not.toContain(
            key.toUpperCase(),
          )
        }
      }
    }
  })

  it('applies custom HTTP proxy with both upper/lower keys on POSIX and uppercase-only on Windows', () => {
    const custom: AgentProxySettings = {
      mode: 'custom',
      url: '  http://agent-proxy:7890  ',
      noProxy: '  .cn, .deepseek.com  ',
    }

    const mac = applyAgentProxy(baseWithOsProxy, globalCustom, custom, 'darwin')
    expect(mac).toEqual({
      PATH: '/usr/bin',
      HTTP_PROXY: 'http://agent-proxy:7890',
      http_proxy: 'http://agent-proxy:7890',
      HTTPS_PROXY: 'http://agent-proxy:7890',
      https_proxy: 'http://agent-proxy:7890',
      NO_PROXY: '.cn,.deepseek.com,localhost,127.0.0.1,::1',
      no_proxy: '.cn,.deepseek.com,localhost,127.0.0.1,::1',
    })

    const win = applyAgentProxy(baseWithOsProxy, globalCustom, custom, 'win32')
    expect(win).toEqual({
      PATH: '/usr/bin',
      HTTP_PROXY: 'http://agent-proxy:7890',
      HTTPS_PROXY: 'http://agent-proxy:7890',
      NO_PROXY: '.cn,.deepseek.com,localhost,127.0.0.1,::1',
    })
  })

  it('sets ALL_PROXY (and lowercase on POSIX) for custom SOCKS proxies with loopback NO_PROXY', () => {
    const socks: AgentProxySettings = {
      mode: 'custom',
      url: 'socks5://127.0.0.1:1080',
      noProxy: '',
    }

    const linux = applyAgentProxy(baseWithOsProxy, globalCustom, socks, 'linux')
    expect(linux).toEqual({
      PATH: '/usr/bin',
      HTTP_PROXY: 'socks5://127.0.0.1:1080',
      http_proxy: 'socks5://127.0.0.1:1080',
      HTTPS_PROXY: 'socks5://127.0.0.1:1080',
      https_proxy: 'socks5://127.0.0.1:1080',
      ALL_PROXY: 'socks5://127.0.0.1:1080',
      all_proxy: 'socks5://127.0.0.1:1080',
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1',
    })

    const win = applyAgentProxy(baseWithOsProxy, globalCustom, socks, 'win32')
    expect(win).toEqual({
      PATH: '/usr/bin',
      HTTP_PROXY: 'socks5://127.0.0.1:1080',
      HTTPS_PROXY: 'socks5://127.0.0.1:1080',
      ALL_PROXY: 'socks5://127.0.0.1:1080',
      NO_PROXY: 'localhost,127.0.0.1,::1',
    })
  })
})

describe('EnvironmentService per-agent proxy isolation (#3108)', () => {
  it('isolates per-agent proxy overrides from global agentEnv() and other agents', async () => {
    const service = createEnvService({
      platform: 'darwin',
      baseEnv: {
        PATH: '/usr/bin',
        HTTP_PROXY: 'http://shell-proxy:8080',
        https_proxy: 'http://shell-proxy:8080',
      },
    })
    await service.ready()
    service.setProxy({
      mode: 'custom',
      url: 'http://global-proxy:7890',
      noProxy: '.corp.local',
    })
    service.setConfigFolders({
      'claude-code': { variable: 'CLAUDE_CONFIG_DIR', path: '/tmp/claude-default' },
      'claude-code~work': { variable: 'CLAUDE_CONFIG_DIR', path: '/tmp/claude-work' },
    })
    service.setAgentProxies({
      deepseek: { mode: 'direct' },
      'claude-code~work': {
        mode: 'custom',
        url: 'socks5://127.0.0.1:10808',
        noProxy: '.work.internal',
      },
    })

    // Global agentEnv() (used by git, npx, harness installs/updates, Kettu) stays on global proxy.
    const globalEnv = service.agentEnv()
    expect(globalEnv.HTTPS_PROXY).toBe('http://global-proxy:7890')
    expect(globalEnv.ALL_PROXY).toBeUndefined()
    expect(globalEnv.NO_PROXY).toBe('.corp.local,localhost,127.0.0.1,::1')
    expect(globalEnv.CLAUDE_CONFIG_DIR).toBeUndefined()

    // Agent without override follows global proxy and gets its own config folder.
    const defaultClaude = service.agentEnv('claude-code')
    expect(defaultClaude.HTTPS_PROXY).toBe('http://global-proxy:7890')
    expect(defaultClaude.https_proxy).toBe('http://global-proxy:7890')
    expect(defaultClaude.NO_PROXY).toBe('.corp.local,localhost,127.0.0.1,::1')
    expect(defaultClaude.CLAUDE_CONFIG_DIR).toBe('/tmp/claude-default')

    // Direct agent has all proxy variables removed even though both shell and global have proxies.
    const directDeepSeek = service.agentEnv('deepseek')
    expect(directDeepSeek.HTTP_PROXY).toBeUndefined()
    expect(directDeepSeek.http_proxy).toBeUndefined()
    expect(directDeepSeek.HTTPS_PROXY).toBeUndefined()
    expect(directDeepSeek.https_proxy).toBeUndefined()
    expect(directDeepSeek.ALL_PROXY).toBeUndefined()
    expect(directDeepSeek.NO_PROXY).toBeUndefined()
    expect(directDeepSeek.PATH).toBe('/usr/bin')

    // Added instance uses its own SOCKS5 proxy + its own config folder without touching default claude-code.
    const workClaude = service.agentEnv('claude-code~work')
    expect(workClaude.HTTP_PROXY).toBe('socks5://127.0.0.1:10808')
    expect(workClaude.HTTPS_PROXY).toBe('socks5://127.0.0.1:10808')
    expect(workClaude.ALL_PROXY).toBe('socks5://127.0.0.1:10808')
    expect(workClaude.all_proxy).toBe('socks5://127.0.0.1:10808')
    expect(workClaude.NO_PROXY).toBe('.work.internal,localhost,127.0.0.1,::1')
    expect(workClaude.CLAUDE_CONFIG_DIR).toBe('/tmp/claude-work')

    // Updating overrides live switches deepseek back to following global immediately.
    service.setAgentProxies({
      'claude-code~work': { mode: 'direct' },
    })
    expect(service.agentEnv('deepseek').HTTPS_PROXY).toBe('http://global-proxy:7890')
    expect(service.agentEnv('claude-code~work').HTTPS_PROXY).toBeUndefined()
    expect(service.agentEnv('claude-code~work').CLAUDE_CONFIG_DIR).toBe('/tmp/claude-work')
  })
})
