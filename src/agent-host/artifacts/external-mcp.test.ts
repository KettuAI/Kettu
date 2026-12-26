import { EventEmitter } from 'node:events'
import { chmod, mkdtemp, rm, stat } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { EXTERNAL_MCP_STARTER } from '@shared/external-mcp'
import { KETTU_BUILTIN_GROUPS } from '@shared/kettu-builtin'
import { MemoryTools, type MemoryToolsDeps } from '../memory/tools'
import { ArtifactTools, type ArtifactToolsDeps } from './tools'
import {
  loadOrCreateExternalMcpToken,
  readExternalMcpToken,
  rotateExternalMcpToken,
} from '../external-mcp-token'
import { SessionTools } from '../session-tools'
import type { SessionToolsDeps, ToolSession } from '../session-tools/types'
import { ArtifactService, type ArtifactServiceDeps } from './service'

const services: ArtifactService[] = []
const tempDirs: string[] = []

async function createService(
  overrides: Partial<ArtifactServiceDeps> = {},
): Promise<ArtifactService> {
  const deps = {
    appVersion: '0.1.56',
    log: () => {},
    plan: { set: () => true },
    report: { add: () => 'added' },
    sessions: {
      info: () => null,
      list: () => [],
      listAll: () => [],
      lastReply: async () => null,
      rename: () => {},
      work: () => [],
      archiveAfterTurn: () => {},
      archiveNow: async () => {},
      unarchive: async () => {},
      markRead: () => ({ cleared: true, attention: 'none' as const, when: 'now' as const }),
      start: async () => 'new-session',
      carried: () => ({}),
      agentOptions: () => null,
      readOptions: async () => {},
      choices: async () => ({ model: null, effort: null }),
      held: () => false,
      send: async () => ({ delivered: 'sent' as const }),
      stop: async () => ({
        stoppedTurn: false,
        clearedQueue: 0,
        stoppedSubagents: [],
        stoppedSessions: [],
        stoppedTasks: [],
        alreadyIdle: true,
      }),
      started: () => [],
      limits: () => ({ concurrent: 10, perDay: 100 }),
      name: () => 'Untitled session',
      agentName: () => 'Claude Code',
      agentLabel: () => 'Claude Code',
      agents: () => [],
      roles: async () => [],
      role: async () => null,
      mode: async () => null,
      starterRank: () => null,
      startMode: () => undefined,
      history: async () => ({ turns: [], total: 0 }),
    },
    devices: {
      call: async () => ({ result: { text: 'No devices', value: { devices: [] } } }),
      agentName: () => 'External MCP',
      ask: async () => 'deny' as const,
      alwaysAllowed: () => false,
      allowAlways: () => {},
    },
    terminals: {
      call: async () => ({ result: { kind: 'list' as const, terminals: [] } }),
      agentOf: () => 'claude-code' as const,
      accessOf: () => ({ planning: false, fullAccess: false }),
      ask: async () => 'deny' as const,
      used: () => {},
    },
    settings: { call: async () => ({ content: [{ type: 'text', text: 'ok' }] }) },
    routines: { call: async () => ({ content: [{ type: 'text', text: 'ok' }] }) },
    mcp: { call: async () => ({ content: [{ type: 'text', text: 'ok' }] }) },
    bots: { call: async () => ({ content: [{ type: 'text', text: 'ok' }] }) },
    genui: { call: async () => ({ content: [{ type: 'text', text: 'ok' }] }) },
    fileAccess: { call: async () => ({ content: [{ type: 'text', text: 'ok' }] }) },
    skills: {
      of: () => [{ name: 'demo-skill', description: 'Demo skill', dir: '/tmp/demo-skill' }],
    },
    computer: { call: async () => ({ content: [{ type: 'text', text: 'ok' }] }) },
    ...overrides,
  } as unknown as ArtifactServiceDeps
  const service = new ArtifactService(deps)
  services.push(service)
  await service.start()
  return service
}

/** 构造原始 HTTP Upgrade 请求连接 `/bridge/kettu`，返回状态头与升级后的 socket。 */
function connectBridge(
  port: number,
  headers: Record<string, string>,
): Promise<{ status: number; body: string; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      const lines = [
        'GET /bridge/kettu HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Connection: Upgrade',
        'Upgrade: kettu-mcp',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ]
      socket.write(lines.join('\r\n'))
    })
    let buf = Buffer.alloc(0)
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      const idx = buf.indexOf('\r\n\r\n')
      if (idx < 0) return
      const head = buf.subarray(0, idx).toString('utf8')
      const rest = buf.subarray(idx + 4)
      const status = Number(head.split(/\s+/)[1] ?? '0')
      socket.off('data', onData)
      if (status === 101) {
        if (rest.length > 0) socket.unshift(rest)
        resolve({ status, body: '', socket })
        return
      }
      const chunks: Buffer[] = [rest]
      socket.on('data', (more) => chunks.push(more))
      socket.once('end', () => {
        resolve({ status, body: Buffer.concat(chunks).toString('utf8'), socket })
      })
    }
    socket.on('data', onData)
    socket.once('error', reject)
  })
}

function readJsonLine(socket: net.Socket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buffer = ''
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const nl = buffer.indexOf('\n')
      if (nl < 0) return
      socket.off('data', onData)
      try {
        resolve(JSON.parse(buffer.slice(0, nl)) as Record<string, unknown>)
      } catch (err) {
        reject(err)
      }
    }
    socket.on('data', onData)
    socket.once('error', reject)
  })
}

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(services.splice(0).map((service) => service.stop()))
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('外部 MCP 双通道服务（Streamable HTTP + stdio 桥接）', () => {
  it('默认关闭时禁止桥接连接且不监听外部 HTTP 端口', async () => {
    const service = await createService({
      terminal: { key: () => 'term-key', caller: () => null },
    })
    expect(service.externalListeningPort).toBeNull()
    const res = await connectBridge(service.listeningPort!, {
      Authorization: 'Bearer term-key',
      'Kettu-Cwd': '/repo',
    })
    expect(res.status).toBe(403)
    expect(res.body).toContain('External Kettu MCP is disabled')
    res.socket.destroy()
  })

  it('开启后支持 Streamable HTTP 端点：校验鉴权/Origin/Host、过滤工具、轮换令牌并触发断连清理', async () => {
    const disconnected: string[] = []
    const service = await createService({
      external: {
        resolveContext: (raw) => ({ project: raw ?? '', folder: raw ?? '' }),
        onDisconnect: (connId) => {
          disconnected.push(connId)
        },
      },
    })
    const token1 = 'kettu_mcp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const res = await service.configureExternal(
      { enabled: true, httpEnabled: true, port: 0 },
      token1,
    )
    expect(res.error).toBeNull()
    expect(res.port).toBeGreaterThan(0)
    const url = service.externalHttpUrl!

    // 1. 安全边界：无令牌 401、错令牌 401、带 Origin 403
    const noAuth = await fetch(url, { method: 'POST', body: '{}' })
    expect(noAuth.status).toBe(401)
    const badAuth = await fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token' },
      body: '{}',
    })
    expect(badAuth.status).toBe(401)
    const withOrigin = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token1}`, Origin: 'https://evil.example' },
      body: '{}',
    })
    expect(withOrigin.status).toBe(403)

    // 2. 合法 MCP 客户端连接与工具列表校验
    const client = new Client({ name: 'ext-test', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${token1}`,
          'X-Kettu-Project': '/repo',
          'X-Kettu-Client': 'Cursor',
        },
      },
    })
    await client.connect(transport)
    expect(service.externalActiveConnections).toBe(1)

    const { tools } = await client.listTools()
    const names = new Set(tools.map((tool) => tool.name))
    // 应包含编排、产物、浏览器、设备、终端、技能与只读查询
    expect(names.has('start_session')).toBe(true)
    expect(names.has('send_message')).toBe(true)
    expect(names.has('create_artifact')).toBe(true)
    expect(names.has('browser_navigate')).toBe(true)
    expect(names.has('device_list')).toBe(true)
    expect(names.has('terminal_run')).toBe(true)
    expect(names.has('list_skills')).toBe(true)
    expect(names.has('find_settings')).toBe(true)
    // 必须排除会话 UI 工具、审批卡片写工具与 Computer Use
    expect(names.has('set_plan')).toBe(false)
    expect(names.has('suggest_next_message')).toBe(false)
    expect(names.has('render_ui')).toBe(false)
    expect(names.has('request_decision')).toBe(false)
    expect(names.has('post_inbox')).toBe(false)
    expect(names.has('request_file_access')).toBe(false)
    expect(names.has('browser_ask_user')).toBe(false)
    expect(names.has('browser_upload_file')).toBe(false)
    expect(names.has('change_settings')).toBe(false)
    expect(names.has('add_mcp_server')).toBe(false)
    expect(names.has('install_extension')).toBe(false)
    expect(names.has('switch_extension')).toBe(false)
    expect(names.has('computer_click')).toBe(false)

    // 3. 硬调被屏蔽工具必须被服务端拒绝
    await expect(client.callTool({ name: 'change_settings', arguments: {} })).rejects.toThrow(
      /not available over external Kettu MCP/,
    )

    expect([...names].filter((name) => /merge/i.test(name))).toEqual([])
    for (const name of ['git.mergePullRequest', 'merge_pull_request']) {
      await expect(client.callTool({ name, arguments: {} })).rejects.toThrow(name)
    }

    // 4. 正常调用工具（list_skills）
    const skillsRes = await client.callTool({ name: 'list_skills', arguments: {} })
    expect(skillsRes.isError).toBeFalsy()
    expect(JSON.stringify(skillsRes.content)).toContain('demo-skill')

    // 5. 轮换令牌立即断开旧会话、旧令牌 401，并触发资源清理
    const token2 = 'kettu_mcp_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    await service.configureExternal({ enabled: true, httpEnabled: true, port: 0 }, token2)
    expect(service.externalActiveConnections).toBe(0)
    expect(disconnected.length).toBe(1)
    const oldTokenRes = await fetch(service.externalHttpUrl!, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token1}` },
      body: '{}',
    })
    expect(oldTokenRes.status).toBe(401)
    await transport.close().catch(() => {})
  })

  it('开启后支持 `/bridge/kettu` 协议升级并处理 JSON-RPC 请求与断连回收', async () => {
    const disconnected: string[] = []
    const service = await createService({
      terminal: { key: () => 'term-key', caller: () => null },
      external: {
        resolveContext: (raw) => ({ project: raw ?? '', folder: raw ?? '' }),
        onDisconnect: (connId) => {
          disconnected.push(connId)
        },
      },
    })
    await service.configureExternal({ enabled: true, httpEnabled: false, port: 0 }, null)

    // Kettu 内部会话带 Kettu-Session 头重入时必须拦截，防止重复注入
    const reentry = await connectBridge(service.listeningPort!, {
      Authorization: 'Bearer term-key',
      'Kettu-Cwd': '/repo',
      'Kettu-Session': '1',
    })
    expect(reentry.status).toBe(403)
    reentry.socket.destroy()

    // 正常外部桥接升级与 MCP 握手
    const conn = await connectBridge(service.listeningPort!, {
      Authorization: 'Bearer term-key',
      'Kettu-Cwd': encodeURIComponent('/repo'),
      'Kettu-Agent': 'claude-code',
    })
    expect(conn.status).toBe(101)
    expect(service.externalActiveConnections).toBe(1)

    conn.socket.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'cli', version: '1.0' },
        },
      })}\n`,
    )
    const initReply = await readJsonLine(conn.socket)
    expect(initReply.id).toBe(1)
    expect((initReply.result as { serverInfo: { name: string } }).serverInfo.name).toBe('kettu')

    conn.socket.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`,
    )
    const listReply = await readJsonLine(conn.socket)
    const listed = (listReply.result as { tools: { name: string }[] }).tools.map((t) => t.name)
    expect(listed).toContain('start_session')
    expect(listed).not.toContain('set_plan')

    // 断开连接后应自动回收连接与资源
    conn.socket.end()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(service.externalActiveConnections).toBe(0)
    expect(disconnected.length).toBe(1)
  })
})

describe('SessionTools 外部 MCP 归属隔离与无父会话编排', () => {
  function makeSession(overrides: Partial<ToolSession>): ToolSession {
    return {
      id: 's1',
      title: 'Session',
      agentId: 'claude-code',
      status: 'ready',
      updatedAt: 1000,
      createdAt: 1000,
      parentId: null,
      startedBy: null,
      archived: false,
      projectPath: '/repo',
      origin: 'user',
      ...overrides,
    }
  }

  it('允许外部 MCP 启动顶层会话并操作自建会话，严格拒绝向用户已有主会话发消息/停止/改名/归档', async () => {
    const userSession = makeSession({ id: 'user-main', title: '用户主会话', startedBy: null })
    const extSession = makeSession({
      id: 'ext-child',
      title: '外部自建会话',
      startedBy: EXTERNAL_MCP_STARTER,
    })
    const sessionsMap = new Map<string, ToolSession>([
      [userSession.id, userSession],
      [extSession.id, extSession],
    ])
    const startMock = vi.fn(
      async (_callerId: string, params: { report: boolean; projectPath?: string | null }) => {
        expect(params.report).toBe(false)
        expect(params.projectPath).toBe('/repo')
        const created = makeSession({
          id: 'ext-new',
          title: '新建外部任务',
          startedBy: EXTERNAL_MCP_STARTER,
        })
        sessionsMap.set(created.id, created)
        return created.id
      },
    )
    const sendMock = vi.fn(async () => ({ delivered: 'sent' as const }))
    const stopMock = vi.fn(async () => ({
      stoppedTurn: true,
      clearedQueue: 0,
      stoppedSubagents: [],
      stoppedSessions: [],
      stoppedTasks: [],
      alreadyIdle: false,
    }))
    const renameMock = vi.fn()
    const archiveMock = vi.fn(async () => {})
    const unarchiveMock = vi.fn(async () => {})
    const switchAgentMock = vi.fn(async (sessionId: string, params: { agentId: string }) => {
      const target = sessionsMap.get(sessionId)!
      const previousAgentId = target.agentId
      target.agentId = params.agentId as typeof target.agentId
      return {
        summary: {
          id: target.id,
          title: target.title,
          agentId: target.agentId,
          status: target.status,
          updatedAt: target.updatedAt,
          createdAt: target.createdAt,
          parentId: target.parentId,
          archivedAt: target.archived ? 1 : null,
          projectPath: target.projectPath,
          origin: target.origin ?? 'user',
          permissionCount: 0,
        },
        previousAgentId,
        switched: true,
        mode: null,
        choices: { model: null, effort: null },
      }
    })

    const tools = new SessionTools({
      info: (id: string) => sessionsMap.get(id) ?? null,
      list: (projectPath: string) =>
        [...sessionsMap.values()].filter((s) => s.projectPath === projectPath),
      listAll: () => [...sessionsMap.values()],
      lastReply: async () => 'done',
      rename: renameMock,
      work: () => [],
      archiveAfterTurn: () => {},
      archiveNow: archiveMock,
      unarchive: unarchiveMock,
      start: startMock,
      carried: () => {
        throw new Error('外部 MCP 不应调用 carried(recordOf)')
      },
      agentOptions: () => null,
      readOptions: async () => {},
      choices: async () => ({ model: null, effort: null }),
      held: () => false,
      send: sendMock,
      switchAgent: switchAgentMock,
      stop: stopMock,
      started: (ownerId: string) =>
        [...sessionsMap.values()].filter((s) => s.startedBy === ownerId),
      limits: () => ({ concurrent: 10, perDay: 100 }),
      name: () => 'Untitled session',
      agentName: () => '',
      agentLabel: () => 'Claude Code',
      agents: () => [
        {
          id: 'claude-code',
          name: 'Claude Code',
          installed: true,
          status: 'ready',
          authenticated: true,
        } as never,
        {
          id: 'codex',
          name: 'Codex',
          installed: true,
          status: 'ready',
          authenticated: true,
        } as never,
      ],
      defaultAgent: () => 'claude-code',
      roles: async () => [],
      role: async () => null,
      mode: async () => null,
      starterRank: () => null,
      startMode: () => undefined,
      history: async () => ({ turns: [], total: 0 }),
    } as unknown as SessionToolsDeps)

    const extCaller = {
      sessionId: 'external:conn:test-1',
      project: '/repo',
      external: { starterId: EXTERNAL_MCP_STARTER, label: 'Cursor', transport: 'http' as const },
    }

    // 1. 启动新会话（无父会话、自动回退 defaultAgent 与绑定 project、强制 report=false）
    const started = await tools.call(extCaller, 'start_session', { prompt: 'Run tests' })
    expect(started.isError).toBeFalsy()
    expect(startMock).toHaveBeenCalledWith(
      EXTERNAL_MCP_STARTER,
      expect.objectContaining({ agentId: 'claude-code', projectPath: '/repo', report: false }),
    )
    const startText = (started.content[0] as { text: string }).text
    expect(startText).toContain('get_session')
    expect(startText).not.toContain('do not poll')

    // 2. 向用户已有主会话发消息/停止/改名/归档必须全部被拒
    const sendUser = await tools.call(extCaller, 'send_message', {
      id: userSession.id,
      text: 'hi',
    })
    expect(sendUser.isError).toBe(true)
    expect(sendMock).not.toHaveBeenCalled()

    const stopUser = await tools.call(extCaller, 'stop_session', { id: userSession.id })
    expect(stopUser.isError).toBe(true)
    expect(stopMock).not.toHaveBeenCalled()

    const renameUser = await tools.call(extCaller, 'rename_session', {
      id: userSession.id,
      title: 'hijacked',
    })
    expect(renameUser.isError).toBe(true)
    expect(renameMock).not.toHaveBeenCalled()

    const archiveUser = await tools.call(extCaller, 'archive_session', { id: userSession.id })
    expect(archiveUser.isError).toBe(true)
    expect(archiveMock).not.toHaveBeenCalled()

    const unarchiveUser = await tools.call(extCaller, 'unarchive_session', { id: userSession.id })
    expect(unarchiveUser.isError).toBe(true)
    expect(unarchiveMock).not.toHaveBeenCalled()

    const switchUser = await tools.call(extCaller, 'switch_session_agent', {
      id: userSession.id,
      agent: 'codex',
    })
    expect(switchUser.isError).toBe(true)
    expect(switchAgentMock).not.toHaveBeenCalled()

    // 3. 对外部自己创建的会话执行上述写操作全部允许
    const sendExt = await tools.call(extCaller, 'send_message', {
      id: extSession.id,
      text: 'follow up',
    })
    expect(sendExt.isError).toBeFalsy()
    expect(sendMock).toHaveBeenCalledWith(
      extSession.id,
      'follow up',
      expect.objectContaining({ sessionId: EXTERNAL_MCP_STARTER, title: 'Cursor', report: false }),
      false,
    )

    const renameExt = await tools.call(extCaller, 'rename_session', {
      id: extSession.id,
      title: 'renamed',
    })
    expect(renameExt.isError).toBeFalsy()
    expect(renameMock).toHaveBeenCalledWith(extSession.id, 'renamed')

    const stopExt = await tools.call(extCaller, 'stop_session', { id: extSession.id })
    expect(stopExt.isError).toBeFalsy()
    expect(stopMock).toHaveBeenCalledWith(extSession.id, true)

    const switchExt = await tools.call(extCaller, 'switch_session_agent', {
      id: extSession.id,
      agent: 'codex',
    })
    expect(switchExt.isError).toBeFalsy()
    expect(switchAgentMock).toHaveBeenCalledWith(
      extSession.id,
      expect.objectContaining({ agentId: 'codex' }),
    )

    const archiveExt = await tools.call(extCaller, 'archive_session', { id: extSession.id })
    expect(archiveExt.isError).toBeFalsy()
    expect(archiveMock).toHaveBeenCalledWith(extSession.id, 'Cursor')

    extSession.archived = true
    const unarchiveExt = await tools.call(extCaller, 'unarchive_session', { id: extSession.id })
    expect(unarchiveExt.isError).toBeFalsy()
    expect(unarchiveExt.structuredContent).toEqual({ id: extSession.id, unarchived: true })
    expect(unarchiveMock).toHaveBeenCalledWith(extSession.id)
  })
})

describe('外部 MCP 私有令牌文件管理（0600 与轮换）', () => {
  it('创建 0600 权限令牌文件、支持轮换，并在权限过宽时拒绝读取', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-ext-token-'))
    tempDirs.push(dir)

    expect(await readExternalMcpToken(dir)).toBeNull()
    const first = await loadOrCreateExternalMcpToken(dir)
    expect(first).toMatch(/^kettu_mcp_[A-Za-z0-9_-]{32,}$/)
    expect(await loadOrCreateExternalMcpToken(dir)).toBe(first)

    const file = path.join(dir, 'external-mcp-token')
    if (process.platform !== 'win32') {
      const info = await stat(file)
      expect(info.mode & 0o077).toBe(0)
      await chmod(file, 0o644)
      expect(await readExternalMcpToken(dir)).toBeNull()
    }

    const rotated = await rotateExternalMcpToken(dir)
    expect(rotated).not.toBe(first)
    expect(await readExternalMcpToken(dir)).toBe(rotated)
  })
})

describe('ArtifactTools 与 MemoryTools 外部模式边界校验', () => {
  it('外部无项目时禁止生成空项目孤儿产物，跨项目列出并正确显示 External MCP 作者名', async () => {
    const listMock = vi.fn(async () => [
      {
        id: 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
        title: 'Demo',
        version: 1,
        pages: 1,
        updatedAt: Date.now(),
        sessionId: EXTERNAL_MCP_STARTER,
      },
    ])
    const artifactTools = new ArtifactTools({
      store: { list: listMock },
      sessionTitle: () => undefined,
      runningTurn: () => null,
    } as unknown as ArtifactToolsDeps)

    const noProjectCaller = {
      sessionId: 'external:conn:no-proj',
      project: '',
      external: { starterId: EXTERNAL_MCP_STARTER, label: 'Cursor', transport: 'http' as const },
    }

    const created = await artifactTools.call(noProjectCaller, 'create_artifact', {
      title: 'Test',
      html: '<h1>hi</h1>',
    })
    expect(created.isError).toBe(true)
    expect((created.content[0] as { text: string }).text).toContain('X-Kettu-Project')

    const listed = await artifactTools.call(noProjectCaller, 'list_artifacts', {})
    expect(listed.isError).toBeFalsy()
    expect(listMock).toHaveBeenCalledWith({})
    expect((listed.content[0] as { text: string }).text).toContain('External MCP')
    expect((listed.content[0] as { text: string }).text).not.toContain('Deleted session')
  })

  it('外部模式禁止写 global 记忆并给出清晰指引，写 project 记忆正常落盘', async () => {
    const saveMock = vi.fn(async () => ({
      entry: { id: 'm1', title: 'Fact' },
      undo: { before: null },
    }))
    const memoryTools = new MemoryTools({
      service: {
        enabled: true,
        check: async (_scope: unknown, _id: unknown, draft: unknown) => draft,
        save: saveMock,
      },
      projectOf: (caller: { project: string }) => caller.project || null,
      written: () => {},
      proposed: () => {
        throw new Error('外部 MCP 不应调用会话内 proposed')
      },
      agentOf: () => null,
    } as unknown as MemoryToolsDeps)

    const caller = {
      sessionId: 'external:conn:mem',
      project: '/repo',
      external: { starterId: EXTERNAL_MCP_STARTER, label: 'Cursor', transport: 'bridge' as const },
    }

    const globalRes = await memoryTools.call(caller, 'remember', {
      layer: 'global',
      title: 'Pref',
      description: 'Global pref',
      body: 'Details',
    })
    expect(globalRes.isError).toBe(true)
    expect((globalRes.content[0] as { text: string }).text).toContain('layer "project"')

    const projectRes = await memoryTools.call(caller, 'remember', {
      layer: 'project',
      title: 'Fact',
      description: 'Project fact',
      body: 'Details',
    })
    expect(projectRes.isError).toBeFalsy()
    expect(saveMock).toHaveBeenCalledTimes(1)
  })

  it('对外 MCP 工具列表与 initialize instructions 同步遵循内置 MCP 能力组与单工具裁剪 (#6109)', async () => {
    const disabledGroups = KETTU_BUILTIN_GROUPS.filter((g) => g !== 'browser')
    const service = await createService({
      builtinFilter: () => ({ disabledGroups, disabledTools: ['browser_navigate'] }),
      disabledBuiltinSkills: () => ['kettu-browser'],
    })
    const token = 'kettu_mcp_filter_test_token_01234567890123'
    const res = await service.configureExternal(
      { enabled: true, httpEnabled: true, port: 0 },
      token,
    )
    expect(res.error).toBeNull()

    const client = new Client({ name: 'ext-filter-test', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(service.externalHttpUrl!), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${token}`,
          'X-Kettu-Project': '/repo',
        },
      },
    })
    await client.connect(transport)
    try {
      const { tools } = await client.listTools()
      const names = new Set(tools.map((tool) => tool.name))
      expect(names.has('browser_snapshot')).toBe(true)
      expect(names.has('browser_navigate')).toBe(false)
      expect(names.has('terminal_run')).toBe(false)
      expect(names.has('start_session')).toBe(false)
      expect(names.has('create_artifact')).toBe(false)
      expect(names.has('read_kettu_guide')).toBe(false)

      const instructions = client.getInstructions() ?? ''
      expect(instructions).toContain('browser')
      expect(instructions).not.toContain('terminals')
      expect(instructions).not.toContain('artifacts')
      expect(instructions).not.toContain('project memory')
      expect(instructions).not.toContain('start_session')
      expect(instructions).not.toContain('read_kettu_guide')
    } finally {
      await client.close().catch(() => {})
    }
  })
})

describe('external MCP connection cleanup on stateless requests and handshake errors', () => {
  it('calls onDisconnect and clears externalContexts after a stateless HTTP POST', async () => {
    const disconnected: string[] = []
    const service = await createService({
      external: {
        resolveContext: (dir) => ({ project: dir ?? '/repo', folder: dir ?? '/repo' }),
        onDisconnect: (connId) => {
          disconnected.push(connId)
        },
      },
    })
    const token = 'kettu_mcp_stateless_cleanup_token_0123456789'
    const configured = await service.configureExternal(
      { enabled: true, httpEnabled: true, port: 0 },
      token,
    )
    expect(configured.error).toBeNull()

    const response = await fetch(service.externalHttpUrl!, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'X-Kettu-Project': '/repo',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    expect(response.status).toBe(200)
    await response.text()

    const internals = service as unknown as {
      externalContexts: Map<string, unknown>
    }
    expect(disconnected).toHaveLength(1)
    expect(disconnected[0]).toMatch(/^external:conn:/)
    expect(internals.externalContexts.size).toBe(0)
  })

  it('cleans up externalContexts and triggers onDisconnect when HTTP initialize handshake throws', async () => {
    const disconnected: string[] = []
    const service = await createService({
      external: {
        resolveContext: (dir) => ({ project: dir ?? '/repo', folder: dir ?? '/repo' }),
        onDisconnect: (connId) => {
          disconnected.push(connId)
        },
      },
    })
    const token = 'kettu_mcp_http_fail_token_012345678901234'
    const configured = await service.configureExternal(
      { enabled: true, httpEnabled: true, port: 0 },
      token,
    )
    expect(configured.error).toBeNull()

    const spy = vi
      .spyOn(
        service as unknown as {
          externalMcpServer: () => { connect: () => Promise<void>; close: () => Promise<void> }
        },
        'externalMcpServer',
      )
      .mockReturnValue({
        connect: async () => {
          throw new Error('simulated initialize connect failure')
        },
        close: async () => {},
      })
    try {
      const response = await fetch(service.externalHttpUrl!, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'X-Kettu-Project': '/repo',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'fail-test', version: '1.0.0' },
          },
        }),
      })
      expect(response.status).toBe(500)
      await response.text()
    } finally {
      spy.mockRestore()
    }

    const internals = service as unknown as {
      externalContexts: Map<string, unknown>
      externalHttpSessions: Map<string, unknown>
    }
    expect(disconnected).toHaveLength(1)
    expect(internals.externalContexts.size).toBe(0)
    expect(internals.externalHttpSessions.size).toBe(0)
  })

  it('cleans up externalContexts and externalBridges when bridge handshake throws', async () => {
    const disconnected: string[] = []
    const service = await createService({
      terminal: { key: () => 'term-key', caller: () => null },
      external: {
        resolveContext: (dir) => ({ project: dir ?? '/repo', folder: dir ?? '/repo' }),
        onDisconnect: (connId) => {
          disconnected.push(connId)
        },
      },
    })
    const configured = await service.configureExternal(
      { enabled: true, httpEnabled: false, port: 0 },
      'kettu_mcp_bridge_fail_token_0123456789012',
    )
    expect(configured.error).toBeNull()

    const spy = vi
      .spyOn(
        service as unknown as {
          externalMcpServer: () => { connect: () => Promise<void>; close: () => Promise<void> }
        },
        'externalMcpServer',
      )
      .mockReturnValue({
        connect: async () => {
          throw new Error('simulated bridge connect failure')
        },
        close: async () => {},
      })
    try {
      const port = service.listeningPort!
      const closed = new Promise<void>((resolve) => {
        const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
          socket.write(
            [
              'GET /bridge/kettu HTTP/1.1',
              `Host: 127.0.0.1:${port}`,
              'Connection: Upgrade',
              'Upgrade: kettu-mcp',
              'Authorization: Bearer term-key',
              'Kettu-Cwd: %2Frepo',
              '',
              '',
            ].join('\r\n'),
          )
        })
        socket.once('close', () => resolve())
        socket.once('error', () => resolve())
      })
      await closed
    } finally {
      spy.mockRestore()
    }

    const internals = service as unknown as {
      externalContexts: Map<string, unknown>
      externalBridges: Map<string, unknown>
    }
    expect(disconnected).toHaveLength(1)
    expect(internals.externalContexts.size).toBe(0)
    expect(internals.externalBridges.size).toBe(0)
  })

  function mockExternalHttpServer(occupied: () => boolean) {
    const listenAttempts: number[] = []
    const spy = vi.spyOn(http, 'createServer').mockImplementation((() => {
      const emitter = new EventEmitter()
      let boundPort: number | null = null
      const fakeServer = Object.assign(emitter, {
        listen(port: number, _host: string, cb?: () => void) {
          listenAttempts.push(port)
          queueMicrotask(() => {
            if (occupied()) {
              const error = Object.assign(
                new Error(`listen EADDRINUSE: address already in use 127.0.0.1:${port}`),
                { code: 'EADDRINUSE' },
              )
              emitter.emit('error', error)
            } else {
              boundPort = port
              cb?.()
            }
          })
          return fakeServer
        },
        close(cb?: () => void) {
          boundPort = null
          queueMicrotask(() => cb?.())
          return fakeServer
        },
        closeAllConnections() {},
        unref() {
          return fakeServer
        },
        address() {
          return boundPort === null
            ? null
            : { address: '127.0.0.1', family: 'IPv4', port: boundPort }
        },
      })
      return fakeServer as unknown as http.Server
    }) as typeof http.createServer)
    return { listenAttempts, restore: () => spy.mockRestore() }
  }

  it('auto-recovers external HTTP server after an occupied fixed port is freed', async () => {
    const occupiedPort = 45_121
    let occupied = true
    let notified = 0
    const service = await createService({
      external: {
        resolveContext: (dir) => ({ project: dir ?? '/repo', folder: dir ?? '/repo' }),
        onHttpListening: () => {
          notified++
        },
        retryDelaysMs: [20, 40, 80, 160],
      },
    })
    const httpMock = mockExternalHttpServer(() => occupied)
    vi.useFakeTimers()

    try {
      const token = 'kettu_mcp_retry_port_token_0123456789012345'
      const first = await service.configureExternal(
        { enabled: true, httpEnabled: true, port: occupiedPort },
        token,
      )
      expect(first.port).toBeNull()
      expect(first.error).toContain(`Port ${occupiedPort} is already in use`)

      occupied = false
      await vi.advanceTimersByTimeAsync(20)

      expect(service.externalListeningPort).toBe(occupiedPort)
      expect(service.externalError).toBeNull()
      expect(service.externalHttpUrl).toBe(`http://127.0.0.1:${occupiedPort}/mcp`)
      expect(notified).toBe(1)
      expect(httpMock.listenAttempts).toEqual([occupiedPort, occupiedPort])
    } finally {
      vi.useRealTimers()
      httpMock.restore()
    }
  })

  it('retries binding immediately when re-configured with the same port after retries are exhausted', async () => {
    const occupiedPort = 45_122
    let occupied = true
    const service = await createService({
      external: {
        resolveContext: (dir) => ({ project: dir ?? '/repo', folder: dir ?? '/repo' }),
        retryDelaysMs: [],
      },
    })
    const httpMock = mockExternalHttpServer(() => occupied)

    try {
      const token = 'kettu_mcp_manual_retry_token_01234567890123'
      const failed = await service.configureExternal(
        { enabled: true, httpEnabled: true, port: occupiedPort },
        token,
      )
      expect(failed.port).toBeNull()
      expect(failed.error).toContain(`Port ${occupiedPort} is already in use`)

      occupied = false

      const retried = await service.configureExternal(
        { enabled: true, httpEnabled: true, port: occupiedPort },
        token,
      )
      expect(retried.error).toBeNull()
      expect(retried.port).toBe(occupiedPort)
      expect(service.externalListeningPort).toBe(occupiedPort)
      expect(httpMock.listenAttempts).toEqual([occupiedPort, occupiedPort])
    } finally {
      httpMock.restore()
    }
  })

  it('cancels pending external port retries when HTTP is disabled or stopped', async () => {
    const occupiedPort = 45_123
    let occupied = true
    const service = await createService({
      external: {
        resolveContext: (dir) => ({ project: dir ?? '/repo', folder: dir ?? '/repo' }),
        retryDelaysMs: [30, 30, 30],
      },
    })
    const httpMock = mockExternalHttpServer(() => occupied)
    vi.useFakeTimers()

    try {
      const token = 'kettu_mcp_cancel_retry_token_01234567890123'
      const first = await service.configureExternal(
        { enabled: true, httpEnabled: true, port: occupiedPort },
        token,
      )
      expect(first.port).toBeNull()
      expect(first.error).toContain(`Port ${occupiedPort} is already in use`)

      await service.configureExternal(
        { enabled: true, httpEnabled: false, port: occupiedPort },
        null,
      )
      occupied = false
      await vi.advanceTimersByTimeAsync(120)
      expect(service.externalListeningPort).toBeNull()
      expect(service.externalError).toBeNull()
      expect(httpMock.listenAttempts).toEqual([occupiedPort])
    } finally {
      vi.useRealTimers()
      httpMock.restore()
    }
  })
})
