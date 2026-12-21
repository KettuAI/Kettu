import net from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProxyHealthStatus } from '@shared/proxy-health'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { AgentManager } from './agents'
import { isClaudeSignInError } from './claude/connection'
import { AgentRequestError } from './connection'
import { Diagnostics } from './diagnostics'
import {
  classifyAuthOrNetworkError,
  isExplicitAuthRejectionError,
  isTransientOrProxyNetworkError,
  probeProxyTcp,
  ProxyHealthMonitor,
  resolveActiveProxyTarget,
} from './proxy-health'
import { EnvironmentService } from './shell-env'
import { CODEX } from './agents/codex'
import { COPILOT } from './agents/copilot'
import { GROK } from './agents/grok'
import { isZCodeAuthError } from './zcode/auth'

async function startTcpServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = net.createServer((socket) => {
    socket.end()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind ephemeral TCP port')
  }
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  }
}

async function allocateClosedPort(): Promise<number> {
  const { port, close } = await startTcpServer()
  await close()
  return port
}

function makeHostSettings(overrides: Partial<HostSettings> = {}): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents: {},
    addedAgents: [],
    disabledAgents: [],
    proxy: { ...DEFAULT_SETTINGS.proxy },
    agentProxies: {},
    git: { ...DEFAULT_SETTINGS.git },
    mcp: { kettu: { off: [] } },
    marketplace: { mcp: [], skills: [] },
    startModes: {},
    idleSessions: { ...DEFAULT_SETTINGS.idleSessions },
    workflow: { ...DEFAULT_SETTINGS.workflow },
    startedSessions: { ...DEFAULT_SETTINGS.startedSessions },
    usage: { fromComputer: false },
    sessionTitles: false,
    promptSuggestions: false,
    continueAfterLimit: false,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: null,
    computerUse: { ...DEFAULT_SETTINGS.computerUse },
    downloadService: false,
    ...overrides,
  }
}

describe('generalized proxy and transient disconnect classification', () => {
  it('classifies proxy and transport errors across ecosystems as proxy-or-network', () => {
    const cases: unknown[] = [
      new Error('proxyconnect tcp: dial tcp 127.0.0.1:7890: connect: connection refused'),
      new Error('error trying to connect: tcp connect error: Connection refused'),
      new Error('HTTP 407 Proxy Authentication Required'),
      new Error('Tunneling socket could not be established, cause=connect ECONNREFUSED'),
      new Error('SOCKS5 handshake timed out via socks5://127.0.0.1:10808'),
      new Error('HTTP/1.1 502 Bad Gateway'),
      new Error('HTTP 503 Service Unavailable'),
      new Error('TLS handshake timeout'),
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), {
          code: 'ECONNREFUSED',
        }),
      }),
      new AggregateError(
        [Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })],
        'Aggregate network failure',
      ),
      { code: -32000, message: 'Authentication required', data: { statusCode: 502 } },
    ]
    for (const err of cases) {
      expect(isTransientOrProxyNetworkError(err)).toBe(true)
      expect(isExplicitAuthRejectionError(err)).toBe(false)
      expect(classifyAuthOrNetworkError(err)).toBe('proxy-or-network')
    }
  })

  it('preserves explicit auth rejections when no proxy/transient signal is present', () => {
    const cases: unknown[] = [
      new Error('HTTP 401 Unauthorized'),
      new Error('oauth2: cannot fetch token: 400 Bad Request, invalid_grant'),
      new Error('invalid_api_key: incorrect API key provided'),
      new AgentRequestError('auth_required', 'Unauthorized', null, { statusCode: 401 }),
    ]
    for (const err of cases) {
      expect(isTransientOrProxyNetworkError(err)).toBe(false)
      expect(isExplicitAuthRejectionError(err)).toBe(true)
      expect(classifyAuthOrNetworkError(err)).toBe('explicit-auth')
    }
  })

  it('prevents Claude and ZCode auth classifiers from treating proxy errors as sign-out', () => {
    expect(
      isClaudeSignInError(
        'authentication_failed',
        'Unable to connect to proxy http://127.0.0.1:7890: ECONNREFUSED',
      ),
    ).toBe(false)
    expect(isClaudeSignInError('authentication_failed', 'Invalid API key')).toBe(true)
    expect(
      isZCodeAuthError(
        'unauthorized: proxyconnect tcp: dial tcp 127.0.0.1:7890: connection refused',
      ),
    ).toBe(false)
    expect(isZCodeAuthError('HTTP 401 unauthorized: invalid token')).toBe(true)
  })
})

describe('probeProxyTcp', () => {
  it('succeeds against a listening local TCP port and strips credentials from display URL', async () => {
    const server = await startTcpServer()
    try {
      const result = await probeProxyTcp(
        `http://alice:supersecret@127.0.0.1:${server.port}/ignored?token=xyz`,
        { timeoutMs: 2_000 },
      )
      expect(result.reachable).toBe(true)
      expect(result.proxyUrl).toBe(`http://127.0.0.1:${server.port}`)
      expect(result.proxyUrl).not.toContain('alice')
      expect(result.proxyUrl).not.toContain('supersecret')
      expect(result.errorCode).toBeNull()
      expect(result.latencyMs).toBeGreaterThanOrEqual(0)
    } finally {
      await server.close()
    }
  })

  it('reports unreachable with ECONNREFUSED and sanitized URL for a closed local port', async () => {
    const closedPort = await allocateClosedPort()
    const result = await probeProxyTcp(`socks5://user:pass@127.0.0.1:${closedPort}`, {
      timeoutMs: 2_000,
    })
    expect(result.reachable).toBe(false)
    expect(result.proxyUrl).toBe(`socks5://127.0.0.1:${closedPort}`)
    expect(result.proxyUrl).not.toContain('user')
    expect(result.proxyUrl).not.toContain('pass')
    expect(result.errorCode).toBe('ECONNREFUSED')
  })

  it('rejects malformed proxy URLs without opening sockets', async () => {
    const connect = vi.fn()
    const result = await probeProxyTcp('not a valid proxy', { connect })
    expect(result.reachable).toBe(false)
    expect(result.errorCode).toBe('INVALID')
    expect(connect).not.toHaveBeenCalled()
  })
})

describe('resolveActiveProxyTarget', () => {
  it('resolves global custom, env, system, and per-agent overrides without falling back on direct', async () => {
    const customSettings = makeHostSettings({
      proxy: { mode: 'custom', url: 'http://user:pw@127.0.0.1:7890', noProxy: '' },
      agentProxies: {
        codex: { mode: 'direct' },
        cursor: { mode: 'custom', url: 'socks5://127.0.0.1:10808', noProxy: '' },
      },
    })
    expect(
      await resolveActiveProxyTarget({
        settings: customSettings,
        env: {},
        platform: 'darwin',
      }),
    ).toEqual({
      probeUrl: 'http://user:pw@127.0.0.1:7890',
      displayUrl: 'http://127.0.0.1:7890',
      source: 'custom',
    })
    expect(
      await resolveActiveProxyTarget({
        settings: customSettings,
        env: {},
        platform: 'darwin',
        agentId: 'codex',
      }),
    ).toEqual({ probeUrl: null, displayUrl: null, source: 'direct' })
    expect(
      await resolveActiveProxyTarget({
        settings: customSettings,
        env: {},
        platform: 'darwin',
        agentId: 'cursor',
      }),
    ).toEqual({
      probeUrl: 'socks5://127.0.0.1:10808',
      displayUrl: 'socks5://127.0.0.1:10808',
      source: 'agent-custom',
    })

    const envSettings = makeHostSettings({ proxy: { mode: 'environment' } })
    expect(
      await resolveActiveProxyTarget({
        settings: envSettings,
        env: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
        platform: 'darwin',
      }),
    ).toEqual({
      probeUrl: 'http://127.0.0.1:7890',
      displayUrl: 'http://127.0.0.1:7890',
      source: 'env',
    })
    expect(
      await resolveActiveProxyTarget({
        settings: envSettings,
        env: {},
        platform: 'darwin',
        resolveSystemProxy: async () => 'PROXY 127.0.0.1:7891; DIRECT',
      }),
    ).toEqual({
      probeUrl: 'http://127.0.0.1:7891',
      displayUrl: 'http://127.0.0.1:7891',
      source: 'system',
    })
  })
})

describe('ProxyHealthMonitor & proxy.test RPC semantics', () => {
  const monitors: ProxyHealthMonitor[] = []
  afterEach(() => {
    for (const monitor of monitors.splice(0)) monitor.stop()
  })

  it('tracks unreachable proxy, sanitizes credentials, and triggers onRecovered when proxy returns', async () => {
    let reachable = false
    const changes: ProxyHealthStatus[] = []
    const recovered: Array<{ scope: 'global' | 'agent'; affectedAgents: string[] }> = []
    const settings = makeHostSettings({
      proxy: { mode: 'custom', url: 'http://alice:secret@127.0.0.1:7890', noProxy: '' },
    })

    const monitor = new ProxyHealthMonitor({
      settings: () => settings,
      env: () => ({}),
      platform: 'darwin',
      probeTcp: async (url) => ({
        reachable,
        proxyUrl: url.includes('7890') ? 'http://127.0.0.1:7890' : 'http://127.0.0.1:9999',
        latencyMs: 3,
        errorCode: reachable ? null : 'ECONNREFUSED',
        error: reachable ? null : 'connect ECONNREFUSED',
      }),
      onChange: (status) => changes.push(status),
      onRecovered: (info) => recovered.push(info),
      timings: { recoveryPollMs: 0, cacheTtlMs: 0 },
    })
    monitors.push(monitor)

    const initial = await monitor.checkActiveProxies({ force: true })
    expect(initial.state).toBe('unreachable')
    expect(initial.proxyUrl).toBe('http://127.0.0.1:7890')
    expect(initial.source).toBe('custom')
    expect(initial.scope).toBe('global')
    expect(initial.errorCode).toBe('ECONNREFUSED')
    expect(changes).toHaveLength(1)

    // Testing an unrelated unsaved draft URL must not clear or overwrite active global outage.
    const draftTest = await monitor.testProxy({ url: 'http://127.0.0.1:9999' })
    expect(draftTest.status).toBe('unreachable')
    expect(monitor.status().proxyUrl).toBe('http://127.0.0.1:7890')

    // Once the active proxy recovers, testProxy clears the outage and triggers silent recovery.
    reachable = true
    const activeTest = await monitor.testProxy({ url: 'http://alice:secret@127.0.0.1:7890' })
    expect(activeTest).toEqual({
      status: 'reachable',
      proxyUrl: 'http://127.0.0.1:7890',
      source: 'custom',
      latencyMs: 3,
    })
    expect(monitor.status().state).toBe('ok')
    expect(changes).toHaveLength(2)
    expect(recovered).toEqual([{ scope: 'global', affectedAgents: [] }])
  })

  it('returns direct when no env or system proxy is configured and rejects invalid or credentialed SOCKS URLs', async () => {
    const settings = makeHostSettings({ proxy: { mode: 'environment' } })
    const monitor = new ProxyHealthMonitor({
      settings: () => settings,
      env: () => ({}),
      platform: 'darwin',
      onChange: () => {},
      timings: { recoveryPollMs: 0 },
    })
    monitors.push(monitor)

    expect(await monitor.testProxy({})).toEqual({
      status: 'direct',
      proxyUrl: null,
      source: 'direct',
    })
    expect(await monitor.testProxy({ url: 'not-a-url' })).toEqual({
      status: 'invalid',
      issue: 'invalid',
      proxyUrl: null,
    })
    expect(await monitor.testProxy({ url: 'socks5://user:pass@127.0.0.1:1080' })).toEqual({
      status: 'invalid',
      issue: 'socks-credentials',
      proxyUrl: null,
    })
  })

  it('triggers onRecovered for a recovered per-agent proxy while another per-agent proxy stays unreachable', async () => {
    const reachability = new Map<string, boolean>([
      ['http://127.0.0.1:8881', false],
      ['http://127.0.0.1:8882', false],
    ])
    const changes: ProxyHealthStatus[] = []
    const recovered: Array<{ scope: 'global' | 'agent'; affectedAgents: string[] }> = []
    const settings = makeHostSettings({
      proxy: { mode: 'off' },
      agentProxies: {
        codex: { mode: 'custom', url: 'http://127.0.0.1:8881', noProxy: '' },
        grok: { mode: 'custom', url: 'http://127.0.0.1:8882', noProxy: '' },
      },
    })

    const monitor = new ProxyHealthMonitor({
      settings: () => settings,
      env: () => ({}),
      platform: 'darwin',
      agentIds: () => ['codex', 'grok'],
      probeTcp: async (url) => {
        const reachable = reachability.get(url) ?? true
        return {
          reachable,
          proxyUrl: url,
          latencyMs: 2,
          errorCode: reachable ? null : 'ECONNREFUSED',
          error: reachable ? null : 'connect ECONNREFUSED',
        }
      },
      onChange: (status) => changes.push(status),
      onRecovered: (info) => recovered.push(info),
      timings: { recoveryPollMs: 0, cacheTtlMs: 0 },
    })
    monitors.push(monitor)

    const initial = await monitor.checkActiveProxies({ force: true })
    expect(initial.state).toBe('unreachable')
    expect(initial.scope).toBe('agent')
    expect(initial.affectedAgents).toEqual(['codex', 'grok'])
    expect(recovered).toEqual([])

    // Restoring only codex's proxy must notify recovery for codex while keeping grok unreachable.
    reachability.set('http://127.0.0.1:8881', true)
    const testResult = await monitor.testProxy({ agentId: 'codex' })
    expect(testResult.status).toBe('reachable')
    expect(monitor.status()).toMatchObject({
      state: 'unreachable',
      scope: 'agent',
      proxyUrl: 'http://127.0.0.1:8882',
      affectedAgents: ['grok'],
    })
    expect(recovered).toEqual([{ scope: 'agent', affectedAgents: ['codex'] }])

    // Another poll while grok stays down must not re-fire onRecovered.
    await monitor.checkActiveProxies({ force: true })
    expect(recovered).toEqual([{ scope: 'agent', affectedAgents: ['codex'] }])

    // Restoring grok clears the remaining outage and notifies recovery for grok only.
    reachability.set('http://127.0.0.1:8882', true)
    const finalStatus = await monitor.checkActiveProxies({ force: true })
    expect(finalStatus.state).toBe('ok')
    expect(recovered).toEqual([
      { scope: 'agent', affectedAgents: ['codex'] },
      { scope: 'agent', affectedAgents: ['grok'] },
    ])
    expect(
      changes.map((s) => ({ state: s.state, scope: s.scope, agents: s.affectedAgents })),
    ).toEqual([
      { state: 'unreachable', scope: 'agent', agents: ['codex', 'grok'] },
      { state: 'unreachable', scope: 'agent', agents: ['grok'] },
      { state: 'ok', scope: null, agents: [] },
    ])
  })

  it('triggers onRecovered when global recovers while a per-agent custom proxy remains unreachable, and vice versa', async () => {
    const reachability = new Map<string, boolean>([
      ['http://127.0.0.1:7890', false],
      ['http://127.0.0.1:8881', false],
      ['http://127.0.0.1:8882', false],
    ])
    const recovered: Array<{ scope: 'global' | 'agent'; affectedAgents: string[] }> = []
    const settings = makeHostSettings({
      proxy: { mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: '' },
      agentProxies: {
        codex: { mode: 'custom', url: 'http://127.0.0.1:8881', noProxy: '' },
        grok: { mode: 'custom', url: 'http://127.0.0.1:8882', noProxy: '' },
      },
    })

    const monitor = new ProxyHealthMonitor({
      settings: () => settings,
      env: () => ({}),
      platform: 'darwin',
      agentIds: () => ['codex', 'grok', 'copilot'],
      probeTcp: async (url) => {
        const reachable = reachability.get(url) ?? true
        return {
          reachable,
          proxyUrl: url,
          latencyMs: 2,
          errorCode: reachable ? null : 'ECONNREFUSED',
          error: reachable ? null : 'connect ECONNREFUSED',
        }
      },
      onChange: () => {},
      onRecovered: (info) => recovered.push(info),
      timings: { recoveryPollMs: 0, cacheTtlMs: 0 },
    })
    monitors.push(monitor)

    await monitor.checkActiveProxies({ force: true })
    expect(monitor.status()).toMatchObject({
      state: 'unreachable',
      scope: 'global',
      proxyUrl: 'http://127.0.0.1:7890',
      affectedAgents: ['codex', 'grok'],
    })

    // Per-agent proxy codex recovers first while global and grok remain unreachable.
    reachability.set('http://127.0.0.1:8881', true)
    await monitor.checkActiveProxies({ force: true })
    expect(monitor.status()).toMatchObject({
      state: 'unreachable',
      scope: 'global',
      proxyUrl: 'http://127.0.0.1:7890',
      affectedAgents: ['grok'],
    })
    expect(recovered).toEqual([{ scope: 'agent', affectedAgents: ['codex'] }])

    // Global proxy recovers while grok remains unreachable (scope transitions global -> agent).
    reachability.set('http://127.0.0.1:7890', true)
    await monitor.testProxy({})
    expect(monitor.status()).toMatchObject({
      state: 'unreachable',
      scope: 'agent',
      proxyUrl: 'http://127.0.0.1:8882',
      affectedAgents: ['grok'],
    })
    expect(recovered).toEqual([
      { scope: 'agent', affectedAgents: ['codex'] },
      { scope: 'global', affectedAgents: [] },
    ])

    // Finally grok recovers and aggregate health returns to ok.
    reachability.set('http://127.0.0.1:8882', true)
    await monitor.checkActiveProxies({ force: true })
    expect(monitor.status().state).toBe('ok')
    expect(recovered).toEqual([
      { scope: 'agent', affectedAgents: ['codex'] },
      { scope: 'global', affectedAgents: [] },
      { scope: 'agent', affectedAgents: ['grok'] },
    ])
  })

  it('handles config-change edge cases without falsely firing onRecovered', async () => {
    const reachability = new Map<string, boolean>([
      ['http://127.0.0.1:7890', false],
      ['http://127.0.0.1:8881', false],
      ['http://127.0.0.1:8882', false],
      ['http://127.0.0.1:8883', false],
    ])
    const recovered: Array<{ scope: 'global' | 'agent'; affectedAgents: string[] }> = []
    let settings = makeHostSettings({
      proxy: { mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: '' },
      agentProxies: {
        codex: { mode: 'custom', url: 'http://127.0.0.1:8881', noProxy: '' },
        grok: { mode: 'custom', url: 'http://127.0.0.1:8882', noProxy: '' },
      },
    })

    const monitor = new ProxyHealthMonitor({
      settings: () => settings,
      env: () => ({}),
      platform: 'darwin',
      agentIds: () => ['codex', 'grok', 'copilot'],
      probeTcp: async (url) => {
        const reachable = reachability.get(url) ?? true
        return {
          reachable,
          proxyUrl: url,
          latencyMs: 2,
          errorCode: reachable ? null : 'ECONNREFUSED',
          error: reachable ? null : 'connect ECONNREFUSED',
        }
      },
      onChange: () => {},
      onRecovered: (info) => recovered.push(info),
      timings: { recoveryPollMs: 0, cacheTtlMs: 0 },
    })
    monitors.push(monitor)

    await monitor.checkActiveProxies({ force: true })
    expect(recovered).toEqual([])

    // 1. Disabling an unreachable per-agent proxy clears it from status without firing onRecovered.
    settings = makeHostSettings({
      proxy: settings.proxy,
      agentProxies: settings.agentProxies,
      disabledAgents: ['grok'],
    })
    await monitor.onSettingsChanged()
    expect(monitor.status().affectedAgents).toEqual(['codex'])
    expect(recovered).toEqual([])

    // 2. Switching an unreachable per-agent proxy to another unreachable URL must not fire onRecovered.
    settings = makeHostSettings({
      proxy: settings.proxy,
      agentProxies: {
        codex: { mode: 'custom', url: 'http://127.0.0.1:8883', noProxy: '' },
      },
    })
    await monitor.onSettingsChanged()
    expect(monitor.status().affectedAgents).toEqual(['codex'])
    expect(recovered).toEqual([])

    // 3. Removing codex's custom override (back to follow) while global proxy is STILL unreachable
    //    must not fire onRecovered because codex is still behind the broken global proxy.
    settings = makeHostSettings({
      proxy: settings.proxy,
      agentProxies: {},
    })
    await monitor.onSettingsChanged()
    expect(monitor.status()).toMatchObject({
      state: 'unreachable',
      scope: 'global',
      affectedAgents: [],
    })
    expect(recovered).toEqual([])

    // 4. Switching copilot from follow to direct while global remains down recovers copilot only.
    settings = makeHostSettings({
      proxy: settings.proxy,
      agentProxies: {
        copilot: { mode: 'direct' },
      },
    })
    await monitor.onSettingsChanged()
    expect(monitor.status()).toMatchObject({
      state: 'unreachable',
      scope: 'global',
      proxyUrl: 'http://127.0.0.1:7890',
    })
    expect(recovered).toEqual([{ scope: 'agent', affectedAgents: ['copilot'] }])

    // 5. Setting an agent custom proxy to an invalid non-empty URL does not fire onRecovered.
    settings = makeHostSettings({
      proxy: { mode: 'off' },
      agentProxies: {
        codex: { mode: 'custom', url: 'http://127.0.0.1:8881', noProxy: '' },
      },
    })
    await monitor.onSettingsChanged()
    expect(recovered).toEqual([
      { scope: 'agent', affectedAgents: ['copilot'] },
      { scope: 'global', affectedAgents: [] },
    ])
    settings = makeHostSettings({
      proxy: { mode: 'off' },
      agentProxies: {
        codex: { mode: 'custom', url: 'ftp://127.0.0.1:21', noProxy: '' },
      },
    })
    await monitor.onSettingsChanged()
    expect(monitor.status().state).toBe('ok')
    expect(recovered).toEqual([
      { scope: 'agent', affectedAgents: ['copilot'] },
      { scope: 'global', affectedAgents: [] },
    ])
  })
})

describe('AgentManager false sign-in suppression during proxy outage', () => {
  const dirs: string[] = []
  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('keeps signIn intact when proxy is unreachable, and flips to required when proxy is reachable', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-proxy-guard-'))
    dirs.push(dir)
    const closedPort = await allocateClosedPort()
    let proxyReachable = false
    const activeSettings = makeHostSettings({
      proxy: { mode: 'custom', url: `http://127.0.0.1:${closedPort}`, noProxy: '' },
    })

    const env = new EnvironmentService({
      platform: process.platform as 'darwin' | 'linux' | 'win32',
      nodeRuntime: { command: process.execPath, env: {} },
      baseEnv: {},
      resolve: async () => ({
        env: {},
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: 'v22.0.0', npmPath: null, nodePath: process.execPath }),
    })
    env.setProxy(activeSettings.proxy)
    await env.ready()

    const healthChanges: ProxyHealthStatus[] = []
    let agentsRef: AgentManager | null = null
    const monitor = new ProxyHealthMonitor({
      settings: () => activeSettings,
      env: (agentId) => env.agentEnv(agentId),
      platform: process.platform as 'darwin' | 'linux' | 'win32',
      agentIds: () => agentsRef?.ids() ?? [],
      probeTcp: async () => ({
        reachable: proxyReachable,
        proxyUrl: `http://127.0.0.1:${closedPort}`,
        latencyMs: 2,
        errorCode: proxyReachable ? null : 'ECONNREFUSED',
        error: proxyReachable ? null : 'connect ECONNREFUSED',
      }),
      onChange: (status) => healthChanges.push(status),
      onRecovered: (info) => agentsRef?.onProxyRecovered(info),
      timings: { recoveryPollMs: 0, cacheTtlMs: 0 },
    })

    const agents = new AgentManager({
      catalog: [CODEX],
      platform: process.platform as 'darwin' | 'linux' | 'win32',
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.88',
      env,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('launcher not expected')
        },
      },
      settings: () => activeSettings,
      reportsDir: path.join(dir, 'reports'),
      adaptersDir: path.join(dir, 'adapters'),
      detect: async () => ({
        state: 'not-installed',
        detail: 'missing',
        reason: { kind: 'not-installed' },
      }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
      proxyHealth: monitor,
    })
    agentsRef = agents

    try {
      agents.signedIn('codex', { verified: true })
      expect(agents.status('codex').signIn).toBe('signed-in')

      // While proxy is unreachable, authRequired (even with bare error) must NOT flip signIn.
      agents.authRequired('codex', {
        error: new AgentRequestError('auth_required', 'Authentication required'),
      })
      await vi.waitFor(() => {
        expect(monitor.status().state).toBe('unreachable')
      })
      expect(agents.status('codex').signIn).toBe('signed-in')
      expect(healthChanges.at(-1)?.proxyUrl).toBe(`http://127.0.0.1:${closedPort}`)

      // Once the proxy is reachable, a genuine 401 auth failure flips signIn to required.
      proxyReachable = true
      await monitor.checkActiveProxies({ force: true })
      expect(monitor.status().state).toBe('ok')

      agents.authRequired('codex', {
        credentialExpired: true,
        error: new AgentRequestError('auth_required', 'HTTP 401 Unauthorized', null, {
          statusCode: 401,
        }),
      })
      await vi.waitFor(() => {
        expect(agents.status('codex').signIn).toBe('required')
      })

      // Even with a reachable proxy, an explicit transient network error must NOT flip signIn.
      agents.signedIn('codex', { verified: true })
      agents.authRequired('codex', {
        error: new AgentRequestError('auth_required', 'connect ECONNRESET upstream'),
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(agents.status('codex').signIn).toBe('signed-in')
    } finally {
      monitor.stop()
      await agents.stopAll()
    }
  })

  it('refreshes only recovered per-agent proxies and preserves suppressed auth on still-unreachable agents', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-proxy-partial-agent-'))
    dirs.push(dir)
    const reachability = new Map<string, boolean>([
      ['http://127.0.0.1:8881', false],
      ['http://127.0.0.1:8882', false],
    ])
    const activeSettings = makeHostSettings({
      agents: { codex: { enabled: true }, grok: { enabled: true } },
      proxy: { mode: 'off' },
      agentProxies: {
        codex: { mode: 'custom', url: 'http://127.0.0.1:8881', noProxy: '' },
        grok: { mode: 'custom', url: 'http://127.0.0.1:8882', noProxy: '' },
      },
    })

    const env = new EnvironmentService({
      platform: process.platform as 'darwin' | 'linux' | 'win32',
      nodeRuntime: { command: process.execPath, env: {} },
      baseEnv: {},
      resolve: async () => ({
        env: {},
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: 'v22.0.0', npmPath: null, nodePath: process.execPath }),
    })
    env.setProxy(activeSettings.proxy)
    env.setAgentProxies(activeSettings.agentProxies ?? {})
    await env.ready()

    let agentsRef: AgentManager | null = null
    const monitor = new ProxyHealthMonitor({
      settings: () => activeSettings,
      env: (agentId) => env.agentEnv(agentId),
      platform: process.platform as 'darwin' | 'linux' | 'win32',
      agentIds: () => agentsRef?.ids() ?? [],
      probeTcp: async (url) => {
        const reachable = reachability.get(url) ?? true
        return {
          reachable,
          proxyUrl: url,
          latencyMs: 2,
          errorCode: reachable ? null : 'ECONNREFUSED',
          error: reachable ? null : 'connect ECONNREFUSED',
        }
      },
      onChange: () => {},
      onRecovered: (info) => agentsRef?.onProxyRecovered(info),
      timings: { recoveryPollMs: 0, cacheTtlMs: 0 },
    })

    const agents = new AgentManager({
      catalog: [CODEX, GROK],
      platform: process.platform as 'darwin' | 'linux' | 'win32',
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.88',
      env,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('launcher not expected')
        },
      },
      settings: () => activeSettings,
      reportsDir: path.join(dir, 'reports'),
      adaptersDir: path.join(dir, 'adapters'),
      detect: async () => ({
        state: 'not-installed',
        detail: 'missing',
        reason: { kind: 'not-installed' },
      }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
      proxyHealth: monitor,
    })
    agentsRef = agents
    const refreshLimitsSpy = vi.spyOn(agents, 'refreshLimits').mockResolvedValue(undefined)

    try {
      agents.signedIn('codex', { verified: true })
      agents.signedIn('grok', { verified: true })

      await monitor.checkActiveProxies({ force: true })
      expect(monitor.status().affectedAgents).toEqual(['codex', 'grok'])

      // Suppress auth failures for both agents while their distinct custom proxies are down.
      agents.authRequired('codex', {
        error: new AgentRequestError('auth_required', 'Authentication required'),
      })
      agents.authRequired('grok', {
        error: new AgentRequestError('auth_required', 'Authentication required'),
      })
      expect(agents.status('codex').signIn).toBe('signed-in')
      expect(agents.status('grok').signIn).toBe('signed-in')
      expect(refreshLimitsSpy).not.toHaveBeenCalled()

      // Only codex's proxy recovers; codex refreshes immediately while grok stays untouched.
      reachability.set('http://127.0.0.1:8881', true)
      await monitor.checkActiveProxies({ force: true })
      expect(monitor.status()).toMatchObject({
        state: 'unreachable',
        scope: 'agent',
        proxyUrl: 'http://127.0.0.1:8882',
        affectedAgents: ['grok'],
      })
      expect(refreshLimitsSpy).toHaveBeenCalledTimes(1)
      expect(refreshLimitsSpy).toHaveBeenCalledWith('codex', { skipCooldown: true })

      // Confirm codex's proxySuppressedAuth was cleared: a duplicate recovery event does not re-refresh it.
      agents.onProxyRecovered({ scope: 'agent', affectedAgents: ['codex'] })
      expect(refreshLimitsSpy).toHaveBeenCalledTimes(1)

      // When grok's proxy later recovers, grok refreshes (its proxySuppressedAuth was preserved)
      // and codex is not refreshed again.
      reachability.set('http://127.0.0.1:8882', true)
      await monitor.checkActiveProxies({ force: true })
      expect(monitor.status().state).toBe('ok')
      expect(refreshLimitsSpy).toHaveBeenCalledTimes(2)
      expect(refreshLimitsSpy).toHaveBeenNthCalledWith(2, 'grok', { skipCooldown: true })
    } finally {
      monitor.stop()
      await agents.stopAll()
    }
  })

  it('refreshes global-following agents when global proxy recovers while a per-agent custom proxy remains unreachable', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-proxy-partial-global-'))
    dirs.push(dir)
    const reachability = new Map<string, boolean>([
      ['http://127.0.0.1:7890', false],
      ['http://127.0.0.1:8882', false],
    ])
    let activeSettings = makeHostSettings({
      agents: { codex: { enabled: true }, grok: { enabled: true }, copilot: { enabled: true } },
      proxy: { mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: '' },
      agentProxies: {
        grok: { mode: 'custom', url: 'http://127.0.0.1:8882', noProxy: '' },
        copilot: { mode: 'direct' },
      },
    })

    const env = new EnvironmentService({
      platform: process.platform as 'darwin' | 'linux' | 'win32',
      nodeRuntime: { command: process.execPath, env: {} },
      baseEnv: {},
      resolve: async () => ({
        env: {},
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: 'v22.0.0', npmPath: null, nodePath: process.execPath }),
    })
    env.setProxy(activeSettings.proxy)
    env.setAgentProxies(activeSettings.agentProxies ?? {})
    await env.ready()

    let agentsRef: AgentManager | null = null
    const monitor = new ProxyHealthMonitor({
      settings: () => activeSettings,
      env: (agentId) => env.agentEnv(agentId),
      platform: process.platform as 'darwin' | 'linux' | 'win32',
      agentIds: () => agentsRef?.ids() ?? [],
      probeTcp: async (url) => {
        const reachable = reachability.get(url) ?? true
        return {
          reachable,
          proxyUrl: url,
          latencyMs: 2,
          errorCode: reachable ? null : 'ECONNREFUSED',
          error: reachable ? null : 'connect ECONNREFUSED',
        }
      },
      onChange: () => {},
      onRecovered: (info) => agentsRef?.onProxyRecovered(info),
      timings: { recoveryPollMs: 0, cacheTtlMs: 0 },
    })

    const agents = new AgentManager({
      catalog: [CODEX, GROK, COPILOT],
      platform: process.platform as 'darwin' | 'linux' | 'win32',
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.88',
      env,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('launcher not expected')
        },
      },
      settings: () => activeSettings,
      reportsDir: path.join(dir, 'reports'),
      adaptersDir: path.join(dir, 'adapters'),
      detect: async () => ({
        state: 'not-installed',
        detail: 'missing',
        reason: { kind: 'not-installed' },
      }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
      proxyHealth: monitor,
    })
    agentsRef = agents
    const refreshLimitsSpy = vi.spyOn(agents, 'refreshLimits').mockResolvedValue(undefined)

    try {
      agents.signedIn('codex', { verified: true })
      agents.signedIn('grok', { verified: true })
      agents.signedIn('copilot', { verified: true })

      await monitor.checkActiveProxies({ force: true })
      expect(monitor.status()).toMatchObject({
        state: 'unreachable',
        scope: 'global',
        proxyUrl: 'http://127.0.0.1:7890',
        affectedAgents: ['grok'],
      })

      // Suppress auth failures on both codex (global) and grok (custom), plus a transient error on direct copilot.
      agents.authRequired('codex', {
        error: new AgentRequestError('auth_required', 'Authentication required'),
      })
      agents.authRequired('grok', {
        error: new AgentRequestError('auth_required', 'Authentication required'),
      })
      agents.authRequired('copilot', {
        error: new AgentRequestError('auth_required', 'connect ECONNRESET upstream'),
      })
      expect(refreshLimitsSpy).not.toHaveBeenCalled()

      // Global proxy recovers while grok's custom proxy remains down:
      // only codex (global-following) refreshes; grok stays suppressed and direct copilot is spared.
      reachability.set('http://127.0.0.1:7890', true)
      await monitor.checkActiveProxies({ force: true })
      expect(monitor.status()).toMatchObject({
        state: 'unreachable',
        scope: 'agent',
        proxyUrl: 'http://127.0.0.1:8882',
        affectedAgents: ['grok'],
      })
      expect(refreshLimitsSpy).toHaveBeenCalledTimes(1)
      expect(refreshLimitsSpy).toHaveBeenCalledWith('codex', { skipCooldown: true })

      // Turning global proxy off after another global outage also refreshes global-following agents
      // without touching still-unreachable grok or direct copilot.
      reachability.set('http://127.0.0.1:7890', false)
      await monitor.checkActiveProxies({ force: true })
      agents.authRequired('codex', {
        error: new AgentRequestError('auth_required', 'Authentication required'),
      })
      activeSettings = makeHostSettings({
        agents: activeSettings.agents,
        proxy: { mode: 'off' },
        agentProxies: activeSettings.agentProxies,
      })
      env.setProxy(activeSettings.proxy)
      await monitor.onSettingsChanged()
      expect(monitor.status()).toMatchObject({
        state: 'unreachable',
        scope: 'agent',
        proxyUrl: 'http://127.0.0.1:8882',
        affectedAgents: ['grok'],
      })
      expect(refreshLimitsSpy).toHaveBeenCalledTimes(2)
      expect(refreshLimitsSpy).toHaveBeenNthCalledWith(2, 'codex', { skipCooldown: true })

      // Finally grok's custom proxy recovers and refreshes grok alone.
      reachability.set('http://127.0.0.1:8882', true)
      await monitor.checkActiveProxies({ force: true })
      expect(monitor.status().state).toBe('ok')
      expect(refreshLimitsSpy).toHaveBeenCalledTimes(3)
      expect(refreshLimitsSpy).toHaveBeenNthCalledWith(3, 'grok', { skipCooldown: true })
    } finally {
      monitor.stop()
      await agents.stopAll()
    }
  })
})
