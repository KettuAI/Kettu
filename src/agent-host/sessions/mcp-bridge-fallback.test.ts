// Regression tests for #11881: Antigravity HTTP MCP stdio-bridge fallback on Windows >= 1.6.4
// and runtime fallback after a turn completes without connecting to Kettu HTTP MCP.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  agent,
  methods,
  type McpServer as AcpMcpServer,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk/unstable'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { MarketServer } from '@shared/marketplace'
import type { Platform } from '@shared/platform'
import type { AgentId, StopReason } from '@shared/thread'
import { AcpConnection, inProcessTransport } from '../acp/connection'
import { agyAutoAllowed } from '../acp/agy-tools'
import type { AgentManager } from '../agents'
import { ArtifactService } from '../artifacts/service'
import type { ArtifactStore } from '../artifacts/store'
import type { ConnectionHooks } from '../connection'
import { Diagnostics } from '../diagnostics'
import { setLocale } from '../i18n'
import { BRIDGE_ENV, libraryServers } from '../marketplace/servers'
import { BRIDGE_UPGRADE } from '../mcp-router/router'
import type { PlanToolsDeps } from '../plan-tool'
import type { Projects } from '../projects'
import type { ReportToolsDeps } from '../report-tool'
import { ScratchFolders } from '../scratch'
import type { SessionToolsDeps } from '../session-tools/types'
import { SessionManager } from '../sessions'
import type { SessionEvents, SessionMcp } from './deps'
import { returnedFile, sessionsFile } from '../storage'

function agyRawConfig(mode = 'default'): SessionConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: mode,
      options: [
        { value: 'default', name: 'Default' },
        { value: 'plan', name: 'Plan' },
      ],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'gemini-3-pro',
      options: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
    },
  ]
}

interface RecordedOpen {
  method: 'new' | 'resume' | 'load'
  mcpServers: AcpMcpServer[]
}

let dir = ''
let managers: SessionManager[] = []
let connections: AcpConnection[] = []
let services: ArtifactService[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-mcp-bridge-fallback-'))
  managers = []
  connections = []
  services = []
  setLocale('en')
})

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  for (const conn of connections.splice(0)) {
    conn.close()
  }
  for (const svc of services.splice(0)) {
    await svc.stop()
  }
  setLocale('en')
  await rm(dir, { recursive: true, force: true })
})

async function startArtifactService(platform: Platform): Promise<ArtifactService> {
  const service = new ArtifactService({
    store: {} as ArtifactStore,
    log: () => {},
    appVersion: '0.1.109',
    platform,
    sessionTitle: () => null,
    runningTurn: () => null,
    sessions: {
      info: () => null,
      list: () => [],
      lastReply: async () => null,
      history: async () => [],
      mode: () => null,
      choices: () => [],
      held: () => null,
      agentLabel: (id: AgentId) => id,
    } as unknown as SessionToolsDeps,
    sessionOf: () => null,
    plan: {
      set: () => {},
      forget: () => {},
    } as unknown as PlanToolsDeps,
    report: {
      draft: async () => ({ id: 'r1' }),
    } as unknown as ReportToolsDeps,
  })
  await service.start()
  services.push(service)
  return service
}

interface HarnessOptions {
  platform: Platform
  agentId?: AgentId
  agentInfoName?: string
  version?: string | null
  bridgePath?: string | null
  kettuOn?: boolean
  stopReason?: StopReason
  homeDir?: string
  marketServers?: MarketServer[]
}

async function createHarness(options: HarnessOptions) {
  const agentId: AgentId = options.agentId ?? 'antigravity'
  const repoDir = path.join(dir, 'repo')
  const agentHome = options.homeDir ?? path.join(dir, 'agent-home')
  await mkdir(repoDir, { recursive: true })
  await mkdir(agentHome, { recursive: true })

  const service = await startArtifactService(options.platform)
  const opens: RecordedOpen[] = []
  let acpSeq = 0
  let promptSeq = 0

  const app = agent({ name: options.agentInfoName ?? 'Antigravity ACP Server' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: { http: true, sse: false },
        sessionCapabilities: { resume: {}, close: {}, load: {} },
      },
      ...(options.version !== null
        ? {
            agentInfo: {
              name: options.agentInfoName ?? 'Antigravity ACP Server',
              version: options.version ?? '',
            },
          }
        : {}),
    }))
    .onRequest(methods.agent.session.new, (ctx) => {
      opens.push({ method: 'new', mcpServers: ctx.params.mcpServers ?? [] })
      return {
        sessionId: `acp-${++acpSeq}`,
        configOptions: agyRawConfig(),
      }
    })
    .onRequest(methods.agent.session.resume, (ctx) => {
      opens.push({ method: 'resume', mcpServers: ctx.params.mcpServers ?? [] })
      return {
        configOptions: agyRawConfig(),
      }
    })
    .onRequest(methods.agent.session.load, (ctx) => {
      opens.push({ method: 'load', mcpServers: ctx.params.mcpServers ?? [] })
      return {
        configOptions: agyRawConfig(),
      }
    })
    .onRequest(methods.agent.session.setConfigOption, (ctx) => ({
      configOptions: agyRawConfig(String(ctx.params.value)),
    }))
    .onRequest(methods.agent.session.close, () => ({}))
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      const n = ++promptSeq
      const stopReason = options.stopReason ?? 'end_turn'
      if (stopReason !== 'cancelled') {
        await ctx.client.notify(methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `Reply #${n}` },
          },
        })
      }
      return { stopReason }
    })

  const hooks: ConnectionHooks & {
    agentId: AgentId
    name: string
    home: string
    platform: Platform
  } = {
    agentId,
    name: agentId === 'antigravity' ? 'Google Antigravity' : agentId,
    home: agentHome,
    platform: options.platform,
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: () => {},
  }

  const connection = AcpConnection.connect(inProcessTransport(app), hooks)
  connections.push(connection)
  const init = await connection.initialize('0.1.109')
  const runtime = {
    agentId,
    kettu: options.kettuOn ?? true,
    init,
    connection,
  }

  const bridgePath =
    options.bridgePath === undefined
      ? options.platform === 'win32'
        ? 'C:\\Program Files\\Kettu\\resources\\helpers\\kettu-mcp-bridge.exe'
        : '/opt/kettu/resources/helpers/kettu-mcp-bridge'
      : options.bridgePath

  const marketList = options.marketServers ?? []
  const mcp: SessionMcp = {
    servers: (sessionId, record, _conn, suggests, plan = true, bridge = false) =>
      service.servers(
        sessionId,
        record.projectPath,
        'all',
        suggests,
        plan,
        false,
        true,
        bridge ? bridgePath : null,
      ),
    hasBridge: () => bridgePath !== null,
    library: (sessionId, record, _conn, transports, taken) =>
      libraryServers(marketList, new Map(), record.agentId, transports, {
        platform: options.platform,
        taken,
        oauth: { access: () => ({ state: 'connected', accessToken: 'fake-oauth' }) as never },
        router: service.routerAccess(sessionId, record.projectPath, null),
        bridge: bridgePath,
      }),
    detached: (sessionId) => service.revoke(sessionId),
    hasConnected: (sessionId) => service.hasSessionConnected(sessionId),
    turnEnded: () => {},
    guide: () => 'Kettu guide',
  }

  const scratch = new ScratchFolders(path.join(dir, 'scratch'), options.platform)
  const file = sessionsFile(dir, () => {})

  const createManager = async () => {
    const sessions = new SessionManager({
      platform: options.platform,
      agents: {
        has: (id: AgentId) => id === agentId,
        name: () => hooks.name,
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({
          id: agentId,
          name: hooks.name,
          capabilities: init.capabilities,
          signIn: 'signed-in',
        }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: (id: AgentId) => (id === agentId ? runtime : undefined),
        ensureReady: async (id: AgentId) => {
          if (id !== agentId) throw new Error(`Unknown agent ${id}`)
          return runtime
        },
        authRequired: () => {},
        signedIn: () => {},
      } as unknown as AgentManager,
      projects: {
        list: () => [],
        find: () => null,
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch,
      file,
      returned: returnedFile(dir, () => {}),
      portOpen: () => true,
      threads: null,
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      mcp,
      events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
      settings: () => ({ startModes: {} }) as never,
    })
    managers.push(sessions)
    await sessions.load()
    return sessions
  }

  const sessions = await createManager()
  return { sessions, createManager, repoDir, agentHome, service, opens, bridgePath }
}

async function waitForReady(sessions: SessionManager, sessionId: string) {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (sessions.summary(sessionId).status === 'ready') return
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error(`Timed out waiting for ${sessionId} to become ready`)
}

function isStdioServer(
  server: AcpMcpServer | undefined,
): server is Extract<AcpMcpServer, { command: string }> {
  return server !== undefined && 'command' in server
}

function isHttpServer(
  server: AcpMcpServer | undefined,
): server is Extract<AcpMcpServer, { type: 'http' }> {
  return server !== undefined && 'type' in server && server.type === 'http'
}

const MARKET_HTTP_SERVER: MarketServer = {
  id: 'srv-docs',
  name: 'docs',
  title: 'Docs',
  source: 'manual',
  version: null,
  spec: {
    type: 'http',
    transport: 'streamable-http',
    url: 'https://docs.example.test/mcp',
    headers: [{ name: 'X-Api-Version', value: '2026-01' }],
  },
  agents: 'all',
  on: true,
}

const MARKET_OAUTH_SERVER: MarketServer = {
  id: 'srv-oauth',
  name: 'linear',
  title: 'Linear',
  source: 'manual',
  version: null,
  spec: {
    type: 'http',
    transport: 'streamable-http',
    url: 'https://mcp.linear.example.test/mcp',
    headers: [],
    oauth: { flow: 'browser' },
  },
  agents: 'all',
  on: true,
}

describe('Antigravity HTTP MCP stdio-bridge fallback (#11881)', () => {
  it('uses stdio bridge on Windows for Antigravity >= 1.6.4 for kettu and marketplace HTTP servers without putting tokens in argv', async () => {
    const h = await createHarness({
      platform: 'win32',
      version: '1.6.4',
      marketServers: [MARKET_HTTP_SERVER, MARKET_OAUTH_SERVER],
    })

    const created = await h.sessions.create(
      {
        agentId: 'antigravity',
        projectPath: h.repoDir,
        prompt: [{ type: 'text', text: 'Hello' }],
      },
      'win-1',
    )
    await waitForReady(h.sessions, created.id)

    expect(h.opens).toHaveLength(1)
    const kettu = h.opens[0]!.mcpServers.find((s) => s.name === 'kettu')
    expect(isStdioServer(kettu)).toBe(true)
    if (!isStdioServer(kettu)) return
    expect(kettu.command).toBe(h.bridgePath)
    expect(kettu.args).toEqual(['mcp', 'connect', 'kettu'])
    const urlEnv = kettu.env.find((item) => item.name === BRIDGE_ENV.url)?.value
    const tokenEnv = kettu.env.find((item) => item.name === BRIDGE_ENV.token)?.value
    expect(urlEnv).toBe(`http://127.0.0.1:${h.service.listeningPort}`)
    expect(tokenEnv).toBeTruthy()
    // Token and URL must never appear in command or args.
    expect(kettu.command).not.toContain(tokenEnv!)
    expect(kettu.args.join(' ')).not.toContain(tokenEnv!)
    expect(kettu.args.join(' ')).not.toContain('127.0.0.1')

    const docs = h.opens[0]!.mcpServers.find((s) => s.name === 'docs')
    expect(isStdioServer(docs)).toBe(true)
    if (!isStdioServer(docs)) return
    expect(docs.command).toBe(h.bridgePath)
    expect(docs.args).toEqual(['mcp', 'connect', 'docs', '--agent', 'antigravity'])
    const docsToken = docs.env.find((item) => item.name === BRIDGE_ENV.token)?.value
    expect(docsToken).toBe(tokenEnv)
    expect(docs.args.join(' ')).not.toContain(docsToken!)

    const oauthSrv = h.opens[0]!.mcpServers.find((s) => s.name === 'linear')
    expect(isStdioServer(oauthSrv)).toBe(true)
    if (isStdioServer(oauthSrv)) {
      expect(oauthSrv.command).toBe(h.bridgePath)
      expect(oauthSrv.args).toEqual(['mcp', 'connect', 'linear', '--agent', 'antigravity'])
      expect(oauthSrv.args.join(' ')).not.toContain(tokenEnv!)
    }
  })

  it('keeps HTTP on macOS 1.6.4, Windows 1.6.2, Windows with missing version, and when the bridge binary is missing', async () => {
    for (const cfg of [
      {
        label: 'macOS 1.6.4',
        platform: 'darwin' as Platform,
        version: '1.6.4',
        bridgePath: undefined,
      },
      {
        label: 'Windows 1.6.2',
        platform: 'win32' as Platform,
        version: '1.6.2',
        bridgePath: undefined,
      },
      {
        label: 'Windows missing version',
        platform: 'win32' as Platform,
        version: null,
        bridgePath: undefined,
      },
      {
        label: 'Windows 1.6.4 without bridge',
        platform: 'win32' as Platform,
        version: '1.6.4',
        bridgePath: null,
      },
    ]) {
      const h = await createHarness({
        platform: cfg.platform,
        version: cfg.version,
        bridgePath: cfg.bridgePath,
        marketServers: [MARKET_HTTP_SERVER],
      })
      const created = await h.sessions.create(
        {
          agentId: 'antigravity',
          projectPath: h.repoDir,
          prompt: [{ type: 'text', text: `Check ${cfg.label}` }],
        },
        'win-1',
      )
      await waitForReady(h.sessions, created.id)
      const kettu = h.opens[0]!.mcpServers.find((s) => s.name === 'kettu')
      const docs = h.opens[0]!.mcpServers.find((s) => s.name === 'docs')
      expect(isHttpServer(kettu), cfg.label).toBe(true)
      expect(isHttpServer(docs), cfg.label).toBe(true)
    }
  })

  it('remembers broken HTTP MCP in memory after a turn ends unconnected and switches reopen and new sessions to stdio without interrupting the running turn', async () => {
    const h = await createHarness({
      platform: 'darwin',
      version: '1.6.4',
      marketServers: [MARKET_HTTP_SERVER],
    })

    // Turn 1 opens over HTTP and completes normally without ever connecting to Kettu HTTP MCP.
    const first = await h.sessions.create(
      {
        agentId: 'antigravity',
        projectPath: h.repoDir,
        prompt: [{ type: 'text', text: 'First turn' }],
      },
      'win-1',
    )
    await waitForReady(h.sessions, first.id)
    expect(h.opens).toHaveLength(1)
    expect(isHttpServer(h.opens[0]!.mcpServers.find((s) => s.name === 'kettu'))).toBe(true)

    // Reopening the same session now uses stdio bridge for both kettu and marketplace HTTP servers.
    await h.sessions.close(first.id)
    await h.sessions.prompt(first.id, [{ type: 'text', text: 'Second turn' }], 'win-1')
    await waitForReady(h.sessions, first.id)
    expect(h.opens).toHaveLength(2)
    expect(['load', 'resume']).toContain(h.opens[1]!.method)
    const resumedKettu = h.opens[1]!.mcpServers.find((s) => s.name === 'kettu')
    expect(isStdioServer(resumedKettu)).toBe(true)
    if (isStdioServer(resumedKettu)) {
      const tok = resumedKettu.env.find((e) => e.name === BRIDGE_ENV.token)?.value ?? ''
      expect(resumedKettu.args).toEqual(['mcp', 'connect', 'kettu'])
      expect(resumedKettu.args.join(' ')).not.toContain(tok)
    }
    expect(isStdioServer(h.opens[1]!.mcpServers.find((s) => s.name === 'docs'))).toBe(true)

    // A brand-new session on the same agent+version also opens with stdio.
    const second = await h.sessions.create(
      {
        agentId: 'antigravity',
        projectPath: h.repoDir,
        prompt: [{ type: 'text', text: 'New session' }],
      },
      'win-1',
    )
    await waitForReady(h.sessions, second.id)
    expect(h.opens).toHaveLength(3)
    expect(isStdioServer(h.opens[2]!.mcpServers.find((s) => s.name === 'kettu'))).toBe(true)

    // Restarting SessionManager (new instance) resets in-memory fallback back to HTTP.
    const restarted = await h.createManager()
    const afterRestart = await restarted.create(
      {
        agentId: 'antigravity',
        projectPath: h.repoDir,
        prompt: [{ type: 'text', text: 'After restart' }],
      },
      'win-1',
    )
    await waitForReady(restarted, afterRestart.id)
    expect(isHttpServer(h.opens[3]!.mcpServers.find((s) => s.name === 'kettu'))).toBe(true)

    // Generic ACP agent (non-Antigravity) declaring http: true without connecting also falls back.
    const generic = await createHarness({
      platform: 'linux',
      agentId: 'fake-agent',
      agentInfoName: 'fake-agent',
      version: '0.2.0',
    })
    const g1 = await generic.sessions.create(
      {
        agentId: 'fake-agent',
        projectPath: generic.repoDir,
        prompt: [{ type: 'text', text: 'Generic turn 1' }],
      },
      'win-1',
    )
    await waitForReady(generic.sessions, g1.id)
    expect(isHttpServer(generic.opens[0]!.mcpServers.find((s) => s.name === 'kettu'))).toBe(true)
    await generic.sessions.close(g1.id)
    await generic.sessions.prompt(g1.id, [{ type: 'text', text: 'Generic turn 2' }], 'win-1')
    await waitForReady(generic.sessions, g1.id)
    expect(isStdioServer(generic.opens[1]!.mcpServers.find((s) => s.name === 'kettu'))).toBe(true)
  })

  it('does not trigger runtime stdio fallback when the user disabled or denied kettu MCP in agy config or cancelled the turn', async () => {
    const disabledHome = path.join(dir, 'disabled-home')
    await mkdir(path.join(disabledHome, '.gemini', 'config'), { recursive: true })
    await writeFile(
      path.join(disabledHome, '.gemini', 'config', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { kettu: { disabled: true } } }),
    )
    const disabled = await createHarness({
      platform: 'darwin',
      version: '1.6.4',
      homeDir: disabledHome,
    })
    const s1 = await disabled.sessions.create(
      {
        agentId: 'antigravity',
        projectPath: disabled.repoDir,
        prompt: [{ type: 'text', text: 'Turn with kettu disabled in agy' }],
      },
      'win-1',
    )
    await waitForReady(disabled.sessions, s1.id)
    await disabled.sessions.close(s1.id)
    await disabled.sessions.prompt(s1.id, [{ type: 'text', text: 'Reopen' }], 'win-1')
    await waitForReady(disabled.sessions, s1.id)
    expect(isHttpServer(disabled.opens[1]!.mcpServers.find((s) => s.name === 'kettu'))).toBe(true)

    const deniedHome = path.join(dir, 'denied-home')
    await mkdir(path.join(deniedHome, '.gemini', 'antigravity-cli'), { recursive: true })
    await writeFile(
      path.join(deniedHome, '.gemini', 'antigravity-cli', 'settings.json'),
      JSON.stringify({ permissions: { deny: ['mcp(kettu/*)'] } }),
    )
    const denied = await createHarness({
      platform: 'darwin',
      version: '1.6.4',
      homeDir: deniedHome,
    })
    const sDeny = await denied.sessions.create(
      {
        agentId: 'antigravity',
        projectPath: denied.repoDir,
        prompt: [{ type: 'text', text: 'Turn with kettu denied in settings.json' }],
      },
      'win-1',
    )
    await waitForReady(denied.sessions, sDeny.id)
    await denied.sessions.close(sDeny.id)
    await denied.sessions.prompt(sDeny.id, [{ type: 'text', text: 'Reopen' }], 'win-1')
    await waitForReady(denied.sessions, sDeny.id)
    expect(isHttpServer(denied.opens[1]!.mcpServers.find((s) => s.name === 'kettu'))).toBe(true)

    const cancelled = await createHarness({
      platform: 'darwin',
      version: '1.6.4',
      stopReason: 'cancelled',
    })
    const s2 = await cancelled.sessions.create(
      {
        agentId: 'antigravity',
        projectPath: cancelled.repoDir,
        prompt: [{ type: 'text', text: 'Cancelled turn' }],
      },
      'win-1',
    )
    await waitForReady(cancelled.sessions, s2.id)
    await cancelled.sessions.close(s2.id)
    await cancelled.sessions.prompt(s2.id, [{ type: 'text', text: 'Reopen' }], 'win-1')
    await waitForReady(cancelled.sessions, s2.id)
    expect(isHttpServer(cancelled.opens[1]!.mcpServers.find((s) => s.name === 'kettu'))).toBe(true)
  })

  it('serves per-session /bridge/kettu over stdio upgrade with auto-allow, tools-changed notifications, revision env, and clean disconnect on revoke', async () => {
    const service = await startArtifactService('win32')
    const bridge = 'C:\\Program Files\\Kettu\\resources\\helpers\\kettu-mcp-bridge.exe'
    const servers = service.servers('s-bridge', '/repo', 'all', 'none', true, false, true, bridge)
    expect(servers).toHaveLength(1)
    const kettu = servers[0]!
    expect(kettu.type).toBe('stdio')
    if (kettu.type !== 'stdio') return
    expect(kettu.name).toBe('kettu')
    expect(kettu.command).toBe(bridge)
    expect(kettu.args).toEqual(['mcp', 'connect', 'kettu'])
    const token = kettu.env.find((e) => e.name === BRIDGE_ENV.token)?.value ?? ''
    expect(token).toBeTruthy()
    expect(kettu.args.join(' ')).not.toContain(token)

    // Auto-allow lists and hasKettu still work for stdio kettu.
    const allowed = agyAutoAllowed(servers)
    expect(allowed.hasKettu).toBe(true)
    expect(allowed.byServer.get('kettu')?.always.has('read_kettu_guide')).toBe(true)
    expect(allowed.byServer.get('kettu')?.onAuto.has('create_artifact')).toBe(true)

    expect(service.hasSessionConnected('s-bridge')).toBe(false)

    // Invalid token, browser Origin, and router-only (own === false) tokens must be rejected.
    const port = service.listeningPort!
    const rawUpgrade = (extraHeaders: string) =>
      new Promise<string>((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1')
        let data = ''
        sock.on('data', (chunk) => (data += chunk.toString()))
        sock.on('end', () => resolve(data.split('\r\n')[0] ?? ''))
        sock.on('error', reject)
        sock.write(
          `GET /bridge/kettu HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\n` +
            `Upgrade: ${BRIDGE_UPGRADE}\r\n${extraHeaders}\r\n`,
        )
      })
    expect(await rawUpgrade('Authorization: Bearer invalid-token\r\n')).toContain('401')
    expect(
      await rawUpgrade(`Origin: https://evil.example\r\nAuthorization: Bearer ${token}\r\n`),
    ).toContain('403')
    const routerOnly = service.routerAccess('s-router-only', '/repo', null)!
    expect(await rawUpgrade(`Authorization: Bearer ${routerOnly.token}\r\n`)).toContain('403')

    // Valid per-session token upgrades to 101 and serves JSON-RPC MCP over lines.
    const socket = net.connect(port, '127.0.0.1')
    const lines: Record<string, unknown>[] = []
    let headDone = false
    let buf = ''
    let resolveHead!: (head: string) => void
    const headPromise = new Promise<string>((resolve) => {
      resolveHead = resolve
    })
    const waitLine = (pred: (msg: Record<string, unknown>) => boolean) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const existing = lines.find(pred)
        if (existing) return resolve(existing)
        const timer = setTimeout(
          () => reject(new Error('Timed out waiting for bridge line')),
          5_000,
        )
        const check = () => {
          const found = lines.find(pred)
          if (found) {
            clearTimeout(timer)
            resolve(found)
          }
        }
        socket.on('data', check)
      })
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      if (!headDone) {
        const idx = buf.indexOf('\r\n\r\n')
        if (idx === -1) return
        headDone = true
        resolveHead(buf.slice(0, idx))
        buf = buf.slice(idx + 4)
      }
      let nl = buf.indexOf('\n')
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line) lines.push(JSON.parse(line) as Record<string, unknown>)
        nl = buf.indexOf('\n')
      }
    })
    socket.write(
      `GET /bridge/kettu HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\n` +
        `Upgrade: ${BRIDGE_UPGRADE}\r\nAuthorization: Bearer ${token}\r\n\r\n`,
    )
    const head = await headPromise
    expect(head).toContain('101 Switching Protocols')
    expect(service.hasSessionConnected('s-bridge')).toBe(true)

    socket.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      })}\n`,
    )
    const initReply = await waitLine((msg) => msg.id === 1)
    expect(initReply.result).toBeDefined()

    socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`)
    const listReply = await waitLine((msg) => msg.id === 2)
    const tools = ((listReply.result as { tools?: Array<{ name: string }> })?.tools ?? []).map(
      (t) => t.name,
    )
    expect(tools).toContain('read_kettu_guide')

    socket.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'read_kettu_guide', arguments: { topic: 'artifacts' } },
      })}\n`,
    )
    const callReply = await waitLine((msg) => msg.id === 3)
    expect((callReply.result as { isError?: boolean })?.isError).not.toBe(true)

    // Tool-list revision refresh pushes notification over bridge and bumps stdio revision env.
    await service.notifySessionToolsChanged('s-bridge')
    const changedNote = await waitLine((msg) => msg.method === 'notifications/tools/list_changed')
    expect(changedNote.method).toBe('notifications/tools/list_changed')
    const refreshed = service.servers('s-bridge', '/repo', 'all', 'none', true, false, true, bridge)
    expect(refreshed[0]?.type).toBe('stdio')
    if (refreshed[0]?.type === 'stdio') {
      expect(refreshed[0].env.find((e) => e.name === 'KETTU_MCP_TOOLS_REVISION')?.value).toBe('1')
    }

    // Revoking the session closes the bridge socket so the bridge process exits cleanly.
    const ended = new Promise<void>((resolve) => socket.once('end', () => resolve()))
    service.revoke('s-bridge')
    await ended
    socket.destroy()
  })
})
