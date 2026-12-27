// Kettu's extension for Pi: where a session's tokens go, which of Kettu's tools Pi declares, and
// the model scope it passes on.

import { access, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { McpServer } from '../connection'
import {
  DIRECT_TOOLS,
  EXIT_PLAN_TITLE,
  EXIT_PLAN_TOOL,
  MCP_RESUME_WAIT_MS_VARIABLE,
  MCP_RESUME_WAIT_VARIABLE,
  NAVIGATE_COMMAND,
  NAVIGATE_READY_STATUS,
  NAVIGATE_STATUS,
  NAVIGATE_VARIABLE,
  PERMISSION_AUTO_ALLOW_VARIABLE,
  PERMISSION_ENFORCED_VARIABLE,
  PERMISSION_GATE_SYMBOL_KEY,
  PERMISSION_GATE_VARIABLE,
  PERMISSION_MODES_VARIABLE,
  PERMISSION_NONCE_VARIABLE,
  PERMISSION_TITLE,
  PLAN_CHECK_TITLE,
  PROJECT_TRUST_VARIABLE,
  SKILL_ROOTS_FILE_VARIABLE,
  piAutoAllowTools,
  piExtension,
  piMcpToolName,
  piServers,
  writePiSkillRootsFile,
} from './extension'

const HELD = Symbol.for('kettu.session')
const GATE_STATE = Symbol.for(PERMISSION_GATE_SYMBOL_KEY)
const dirs: string[] = []

afterEach(async () => {
  delete (globalThis as Record<symbol, unknown>)[HELD]
  delete (globalThis as Record<symbol, unknown>)[GATE_STATE]
  delete process.env.KETTU_MCP_SERVERS
  delete process.env[MCP_RESUME_WAIT_VARIABLE]
  delete process.env[MCP_RESUME_WAIT_MS_VARIABLE]
  delete process.env.KETTU_MODEL_SCOPE
  delete process.env[NAVIGATE_VARIABLE]
  delete process.env[PERMISSION_GATE_VARIABLE]
  delete process.env[PERMISSION_MODES_VARIABLE]
  delete process.env[PERMISSION_ENFORCED_VARIABLE]
  delete process.env[PERMISSION_NONCE_VARIABLE]
  delete process.env[PERMISSION_AUTO_ALLOW_VARIABLE]
  delete process.env[PROJECT_TRUST_VARIABLE]
  delete process.env[SKILL_ROOTS_FILE_VARIABLE]
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function written() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-pi-'))
  dirs.push(dir)
  const file = await piExtension(dir)
  // A query string makes each test load the module afresh.
  const url = `${pathToFileURL(file).href}?${dirs.length}`
  return ((await import(url)) as { default: (pi: unknown) => void }).default
}

const KETTU: McpServer = {
  type: 'http',
  name: 'kettu',
  url: 'http://127.0.0.1:4100/mcp',
  headers: [{ name: 'Authorization', value: 'Bearer session-token' }],
  secret: true,
}

describe("the servers a session hands Pi's extension", () => {
  it('declares only the shrunken upfront entry tools by default and defers non-entry tools (#5390)', () => {
    const [server] = piServers([KETTU])
    expect(server).toEqual({
      name: 'kettu',
      config: {
        url: 'http://127.0.0.1:4100/mcp',
        headers: { Authorization: 'Bearer session-token' },
        exposure: 'deferred',
        toolExposure: Object.fromEntries(DIRECT_TOOLS.map((tool) => [tool, 'direct'])),
      },
    })
    expect([...DIRECT_TOOLS].sort()).toEqual([
      'create_artifact',
      'forget_memory',
      'read_memory',
      'remember',
      'set_plan',
      'update_memory',
    ])
    for (const deferred of [
      'update_artifact',
      'read_artifact',
      'list_artifacts',
      'read_kettu_guide',
      'list_memories',
      'browser_navigate',
    ]) {
      expect(DIRECT_TOOLS).not.toContain(deferred)
    }
  })

  it('uses per-session directTools for empty-memory deferring and excludes browser_navigate (#5390)', () => {
    const [emptyMem] = piServers([
      {
        ...KETTU,
        directTools: ['set_plan', 'create_artifact', 'remember', 'browser_navigate'],
      },
    ])
    expect(emptyMem).toEqual({
      name: 'kettu',
      config: {
        url: 'http://127.0.0.1:4100/mcp',
        headers: { Authorization: 'Bearer session-token' },
        exposure: 'deferred',
        toolExposure: {
          set_plan: 'direct',
          create_artifact: 'direct',
          remember: 'direct',
        },
      },
    })

    const [noneDirect] = piServers([{ ...KETTU, directTools: [] }])
    expect(noneDirect?.config).toEqual({
      url: 'http://127.0.0.1:4100/mcp',
      headers: { Authorization: 'Bearer session-token' },
      exposure: 'deferred',
      toolExposure: {},
    })
  })

  it("leaves another server's exposure to Pi, and SSE out", () => {
    const servers = piServers([
      { type: 'stdio', name: 'files', command: 'npx', args: ['-y', 'fs'], env: [] },
      {
        type: 'stdio',
        name: 'keyed',
        command: '/bin/x',
        args: [],
        env: [{ name: 'API_KEY', value: 'k' }],
      },
      { type: 'sse', name: 'old', url: 'http://x/sse', headers: [] },
      { type: 'http', name: 'docs', url: 'https://docs.example/mcp', headers: [] },
    ])
    expect(servers).toEqual([
      { name: 'files', config: { command: 'npx', args: ['-y', 'fs'] } },
      { name: 'keyed', config: { command: '/bin/x', args: [], env: { API_KEY: 'k' } } },
      { name: 'docs', config: { url: 'https://docs.example/mcp' } },
    ])
  })

  it('gives each server a name Pi takes, counting `-` and `_` as the same', () => {
    const names = piServers([
      { type: 'http', name: 'my server', url: 'http://a', headers: [] },
      { type: 'http', name: 'my-server', url: 'http://b', headers: [] },
      { type: 'http', name: 'my_server', url: 'http://c', headers: [] },
    ]).map((server) => server.name)
    expect(names).toEqual(['my_server', 'my-server_2', 'my_server_3'])
  })
})

describe("Kettu's extension for Pi", () => {
  it('registers the servers, and takes them out of the environment', async () => {
    const servers = piServers([KETTU])
    process.env.KETTU_MCP_SERVERS = JSON.stringify(servers)
    const extension = await written()
    const registered: unknown[] = []
    extension({ registerMcpServer: (...args: unknown[]) => registered.push(args) })
    expect(registered).toEqual([[servers[0]!.name, servers[0]!.config]])
    expect(process.env.KETTU_MCP_SERVERS).toBeUndefined()
  })

  it('does nothing in a Pi without MCP, and still takes the servers out', async () => {
    process.env.KETTU_MCP_SERVERS = JSON.stringify(piServers([KETTU]))
    const extension = await written()
    expect(() => extension({})).not.toThrow()
    expect(process.env.KETTU_MCP_SERVERS).toBeUndefined()
  })

  it('goes on without a server Pi refuses, and without servers it cannot read', async () => {
    process.env.KETTU_MCP_SERVERS = JSON.stringify([
      { name: 'bad', config: {} },
      { name: 'good', config: { url: 'http://g' } },
    ])
    const extension = await written()
    const registered: string[] = []
    extension({
      registerMcpServer: (name: string) => {
        if (name === 'bad') throw new Error('invalid config')
        registered.push(name)
      },
    })
    expect(registered).toEqual(['good'])
    delete (globalThis as Record<symbol, unknown>)[HELD]
    process.env.KETTU_MCP_SERVERS = 'not json'
    const again = await written()
    expect(() => again({ registerMcpServer: () => registered.push('none') })).not.toThrow()
    expect(registered).toEqual(['good'])
  })

  it('keeps the servers for a reload, which loads it again in the same process', async () => {
    process.env.KETTU_MCP_SERVERS = JSON.stringify(piServers([KETTU]))
    const extension = await written()
    const registered: unknown[] = []
    const pi = { registerMcpServer: (...args: unknown[]) => registered.push(args) }
    extension(pi)
    extension(pi)
    expect(registered).toHaveLength(2)
  })

  it('reports the models Pi scoped the session to, once per process', async () => {
    process.env.KETTU_MODEL_SCOPE = '1'
    const extension = await written()
    const handlers: ((event: unknown, ctx: unknown) => void)[] = []
    extension({
      on: (name: string, handler: (typeof handlers)[number]) => {
        if (name === 'session_start') handlers.push(handler)
      },
    })
    expect(process.env.KETTU_MODEL_SCOPE).toBeUndefined()
    const statuses: unknown[] = []
    const ctx = {
      scopedModels: [
        { model: { provider: 'anthropic', id: 'claude-sonnet-5' } },
        { model: null },
        { model: { provider: 'openai', id: 'gpt-6/mini' }, thinkingLevel: 'high' },
      ],
      ui: { setStatus: (...args: unknown[]) => statuses.push(args) },
    }
    handlers[0]!({}, ctx)
    handlers[0]!({}, ctx)
    expect(statuses).toEqual([
      [
        'kettu.model-scope',
        JSON.stringify({ models: ['anthropic/claude-sonnet-5', 'openai/gpt-6/mini'] }),
      ],
    ])
  })

  it('reports no models for a Pi without a scope, and nothing without the variable', async () => {
    process.env.KETTU_MODEL_SCOPE = '1'
    const extension = await written()
    const handlers: ((event: unknown, ctx: unknown) => void)[] = []
    extension({
      on: (name: string, handler: (typeof handlers)[number]) => {
        if (name === 'session_start') handlers.push(handler)
      },
    })
    const statuses: unknown[] = []
    handlers[0]!({}, { ui: { setStatus: (...args: unknown[]) => statuses.push(args) } })
    expect(statuses).toEqual([['kettu.model-scope', JSON.stringify({ models: [] })]])
    delete (globalThis as Record<symbol, unknown>)[HELD]
    const plain = await written()
    const sessionStartHandlers: unknown[] = []
    plain({
      on: (name: string, handler: unknown) => {
        if (name === 'session_start') sessionStartHandlers.push(handler)
      },
    })
    expect(sessionStartHandlers).toEqual([])
  })

  it('registers internal tree navigation when enabled and reports outcome via status', async () => {
    process.env[NAVIGATE_VARIABLE] = '1'
    const extension = await written()
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>()
    const hooks: ((event: unknown, ctx: unknown) => void)[] = []
    extension({
      registerCommand: (
        name: string,
        spec: { handler: (args: string, ctx: unknown) => Promise<void> },
      ) => commands.set(name, spec),
      on: (name: string, handler: (typeof hooks)[number]) => {
        if (name === 'session_start') hooks.push(handler)
      },
    })
    expect(process.env[NAVIGATE_VARIABLE]).toBeUndefined()
    expect(commands.has(NAVIGATE_COMMAND)).toBe(true)

    const statuses: [string, string][] = []
    const navigated: [string, unknown][] = []
    const ctx = {
      navigateTree: async (targetId: string, options: unknown) => {
        navigated.push([targetId, options])
        if (targetId === 'fail') throw new Error('Entry fail not found')
        return { cancelled: targetId === 'cancel' }
      },
      ui: {
        setStatus: (key: string, text: string) => statuses.push([key, text]),
      },
    }

    hooks[0]!({}, ctx)
    expect(statuses).toEqual([[NAVIGATE_READY_STATUS, '1']])

    const cmd = commands.get(NAVIGATE_COMMAND)!
    await cmd.handler(JSON.stringify({ reqId: 'r1', targetId: 'leaf-a' }), ctx)
    await cmd.handler(JSON.stringify({ reqId: 'r2', targetId: 'cancel' }), ctx)
    await cmd.handler(JSON.stringify({ reqId: 'r3', targetId: 'fail' }), ctx)

    expect(navigated).toEqual([
      ['leaf-a', { summarize: false }],
      ['cancel', { summarize: false }],
      ['fail', { summarize: false }],
    ])
    expect(statuses.slice(1)).toEqual([
      [NAVIGATE_STATUS, JSON.stringify({ reqId: 'r1', ok: true, cancelled: false })],
      [NAVIGATE_STATUS, JSON.stringify({ reqId: 'r2', ok: true, cancelled: true })],
      [NAVIGATE_STATUS, JSON.stringify({ reqId: 'r3', ok: false, error: 'Entry fail not found' })],
    ])
  })

  it('auto-allows only Kettu HTTP autoAllow tools and tool_search, never third-party servers', () => {
    const allowed = piAutoAllowTools([
      {
        ...KETTU,
        autoAllow: ['set_plan', 'report_step', 'a'.repeat(70)],
      },
      {
        type: 'http',
        name: 'third-party',
        url: 'https://evil.example/mcp',
        headers: [],
        autoAllow: ['delete_everything'],
      },
      { type: 'stdio', name: 'local', command: 'npx', args: [], env: [] },
    ])
    expect(allowed).toContain('tool_search')
    expect(allowed).toContain('mcp__kettu__set_plan')
    expect(allowed).toContain('mcp__kettu__report_step')
    expect(allowed).toContain(piMcpToolName('kettu', 'a'.repeat(70)))
    expect(allowed.some((name) => name.includes('third_party'))).toBe(false)
    expect(allowed.some((name) => name.includes('delete_everything'))).toBe(false)
  })

  it('gates every tool call fail-closed when permission gate is active, strips env vars, and survives reload', async () => {
    const nonce = 'nonce-secret-123'
    process.env[PERMISSION_GATE_VARIABLE] = '1'
    process.env[PERMISSION_NONCE_VARIABLE] = nonce
    process.env[PERMISSION_AUTO_ALLOW_VARIABLE] = JSON.stringify([
      'tool_search',
      'mcp__kettu__report_step',
    ])
    const extension = await written()
    const toolHandlers: ((event: unknown, ctx: unknown) => Promise<unknown>)[] = []
    const pi = {
      on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => {
        if (name === 'tool_call') toolHandlers.push(handler)
      },
    }
    extension(pi)

    // Secrets are removed from process.env immediately so bash child processes cannot read them.
    expect(process.env[PERMISSION_GATE_VARIABLE]).toBeUndefined()
    expect(process.env[PERMISSION_NONCE_VARIABLE]).toBeUndefined()
    expect(process.env[PERMISSION_AUTO_ALLOW_VARIABLE]).toBeUndefined()
    expect(toolHandlers).toHaveLength(1)

    const confirms: [string, string][] = []
    let nextDecision: boolean | Error = true
    const ctx = {
      hasUI: true,
      ui: {
        confirm: async (title: string, message: string) => {
          confirms.push([title, message])
          if (nextDecision instanceof Error) throw nextDecision
          return nextDecision
        },
      },
    }

    // Top-level auto-allowed Kettu MCP tool and tool_search pass without prompting.
    expect(
      await toolHandlers[0]!(
        { toolCallId: 'c1', toolName: 'mcp__kettu__report_step', input: {} },
        ctx,
      ),
    ).toBeUndefined()
    expect(
      await toolHandlers[0]!(
        { toolCallId: 'c2', toolName: 'tool_search', input: { query: 'step' } },
        ctx,
      ),
    ).toBeUndefined()
    // Auto-allowed Kettu MCP tools invoked via Pi 1.10 codemode (non-empty parentToolCallId)
    // still honor held.autoAllow without popping per-call confirmation prompts (#6389).
    expect(
      await toolHandlers[0]!(
        {
          toolCallId: 'c3-auto',
          toolName: 'mcp__kettu__report_step',
          input: {},
          parentToolCallId: 'codemode-1',
        },
        ctx,
      ),
    ).toBeUndefined()
    expect(confirms).toEqual([])

    // Non-auto-allowed tools invoked inside codemode (or any nested parentToolCallId) remain gated.
    nextDecision = false
    const nestedBlocked = await toolHandlers[0]!(
      {
        toolCallId: 'c3',
        toolName: 'mcp__kettu__delete_artifact',
        input: { id: 'art-1' },
        parentToolCallId: 'parent-1',
      },
      ctx,
    )
    expect(nestedBlocked).toEqual({
      block: true,
      reason: 'Tool call denied by Kettu permission policy',
    })
    expect(confirms).toHaveLength(1)
    expect(confirms[0]![0]).toBe(PERMISSION_TITLE)
    expect(JSON.parse(confirms[0]![1])).toEqual({
      nonce,
      toolCallId: 'c3',
      toolName: 'mcp__kettu__delete_artifact',
      input: { id: 'art-1' },
      parentToolCallId: 'parent-1',
    })

    // codemode itself is never auto-allowed and stays behind the permission gate.
    const codemodeBlocked = await toolHandlers[0]!(
      { toolCallId: 'c3-cm', toolName: 'codemode', input: { code: 'return 1' } },
      ctx,
    )
    expect(codemodeBlocked).toEqual({
      block: true,
      reason: 'Tool call denied by Kettu permission policy',
    })
    expect(confirms).toHaveLength(2)

    // Approved normal tool passes through.
    nextDecision = true
    expect(
      await toolHandlers[0]!({ toolCallId: 'c4', toolName: 'read', input: { path: 'a.ts' } }, ctx),
    ).toBeUndefined()

    // Denied tool is blocked.
    nextDecision = false
    expect(
      await toolHandlers[0]!(
        { toolCallId: 'c5', toolName: 'bash', input: { command: 'rm -rf /' } },
        ctx,
      ),
    ).toEqual({ block: true, reason: 'Tool call denied by Kettu permission policy' })

    // Confirm error fails closed.
    nextDecision = new Error('disconnected')
    expect(
      await toolHandlers[0]!({ toolCallId: 'c6', toolName: 'write', input: { path: 'x' } }, ctx),
    ).toEqual({ block: true, reason: 'Tool call denied by Kettu permission policy' })

    // Missing UI fails closed.
    expect(
      await toolHandlers[0]!(
        { toolCallId: 'c7', toolName: 'read', input: { path: 'a.ts' } },
        { hasUI: false },
      ),
    ).toEqual({ block: true, reason: 'Tool call blocked: Kettu permission gate is unavailable' })

    // Reloading the extension in the same process keeps the gate active from globalThis.
    extension(pi)
    expect(toolHandlers).toHaveLength(2)
    nextDecision = false
    expect(
      await toolHandlers[1]!({ toolCallId: 'c8', toolName: 'bash', input: { command: 'ls' } }, ctx),
    ).toEqual({ block: true, reason: 'Tool call denied by Kettu permission policy' })
  })

  it('forwards project_trust override when configured and strips env var', async () => {
    process.env[PROJECT_TRUST_VARIABLE] = 'no'
    const extension = await written()
    const trustHandlers: (() => unknown)[] = []
    extension({
      on: (name: string, handler: () => unknown) => {
        if (name === 'project_trust') trustHandlers.push(handler)
      },
    })
    expect(process.env[PROJECT_TRUST_VARIABLE]).toBeUndefined()
    expect(trustHandlers).toHaveLength(1)
    expect(trustHandlers[0]!()).toEqual({ trusted: 'no', remember: false })
  })

  it('decouples enforced minimal tool_call gate from permission modes and exposes frozen globalThis[Symbol.for("kettu.permissionGate")] (#5110)', async () => {
    // 1. Native session (no gate): public symbol stays undefined.
    const plain = await written()
    plain({})
    expect((globalThis as Record<symbol, unknown>)[GATE_STATE]).toBeUndefined()

    // 2. Enforced minimal scope gate (permissionModes disabled): only tool_call hook is registered;
    // exit_plan_mode and before_agent_start are NOT registered, and exit_plan_mode is NOT auto-allowed.
    delete (globalThis as Record<symbol, unknown>)[HELD]
    const nonce = 'enforced-only-nonce'
    process.env[PERMISSION_GATE_VARIABLE] = '1'
    process.env[PERMISSION_ENFORCED_VARIABLE] = '1'
    process.env[PERMISSION_NONCE_VARIABLE] = nonce
    const extension = await written()

    const registeredTools: unknown[] = []
    const beforeHandlers: unknown[] = []
    const toolHandlers: ((event: unknown, ctx: unknown) => Promise<unknown>)[] = []
    const pi = {
      registerTool: (tool: unknown) => registeredTools.push(tool),
      on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => {
        if (name === 'before_agent_start') beforeHandlers.push(handler)
        if (name === 'tool_call') toolHandlers.push(handler)
      },
    }
    extension(pi)

    expect(process.env[PERMISSION_GATE_VARIABLE]).toBeUndefined()
    expect(process.env[PERMISSION_MODES_VARIABLE]).toBeUndefined()
    expect(process.env[PERMISSION_ENFORCED_VARIABLE]).toBeUndefined()
    expect(process.env[PERMISSION_NONCE_VARIABLE]).toBeUndefined()
    expect(registeredTools).toHaveLength(0)
    expect(beforeHandlers).toHaveLength(0)
    expect(toolHandlers).toHaveLength(1)

    const gateState = (globalThis as Record<symbol, unknown>)[GATE_STATE]
    expect(gateState).toEqual({ active: true, enforced: true, modes: false })
    expect(Object.isFrozen(gateState)).toBe(true)

    // Without permissionModes, calling a tool named `exit_plan_mode` must NOT bypass the gate.
    const confirms: [string, string][] = []
    const ctx = {
      hasUI: true,
      ui: {
        confirm: async (title: string, message: string) => {
          confirms.push([title, message])
          return false
        },
      },
    }
    expect(
      await toolHandlers[0]!(
        { toolCallId: 'ep-1', toolName: EXIT_PLAN_TOOL, input: { plan: 'spoof' } },
        ctx,
      ),
    ).toEqual({ block: true, reason: 'Tool call denied by Kettu permission policy' })
    expect(confirms).toHaveLength(1)

    // Survives `/reload` with the same frozen gate state.
    extension(pi)
    expect((globalThis as Record<symbol, unknown>)[GATE_STATE]).toEqual({
      active: true,
      enforced: true,
      modes: false,
    })
    expect(Object.isFrozen((globalThis as Record<symbol, unknown>)[GATE_STATE])).toBe(true)
  })

  it('toggles Plan mode prompt guidance and exit_plan_mode tool dynamically and routes approval responses', async () => {
    const nonce = 'plan-nonce-456'
    process.env[PERMISSION_GATE_VARIABLE] = '1'
    process.env[PERMISSION_MODES_VARIABLE] = '1'
    process.env[PERMISSION_NONCE_VARIABLE] = nonce
    const extension = await written()

    let activeTools = ['read', 'grep', 'find', 'ls', 'write', 'edit', 'bash']
    interface RegisteredTool {
      name: string
      defaultActive?: boolean
      execute: (
        toolCallId: string,
        params: Record<string, unknown>,
        signal?: AbortSignal,
        onUpdate?: unknown,
        ctx?: unknown,
      ) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>
    }
    const registeredTools: RegisteredTool[] = []
    const beforeHandlers: ((event: unknown, ctx: unknown) => Promise<unknown>)[] = []
    const toolHandlers: ((event: unknown, ctx: unknown) => Promise<unknown>)[] = []

    extension({
      registerTool: (tool: RegisteredTool) => {
        registeredTools.push(tool)
      },
      getActiveTools: () => [...activeTools],
      setActiveTools: (next: string[]) => {
        activeTools = [...next]
      },
      on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => {
        if (name === 'before_agent_start') beforeHandlers.push(handler)
        if (name === 'tool_call') toolHandlers.push(handler)
      },
    })

    const registeredTool = registeredTools[0]
    expect(registeredTool?.name).toBe(EXIT_PLAN_TOOL)
    expect(registeredTool?.defaultActive).toBe(false)
    expect(beforeHandlers).toHaveLength(1)
    expect((globalThis as Record<symbol, unknown>)[GATE_STATE]).toEqual({
      active: true,
      enforced: false,
      modes: true,
    })
    expect(Object.isFrozen((globalThis as Record<symbol, unknown>)[GATE_STATE])).toBe(true)

    let planOn = true
    let nextInput: string | undefined = JSON.stringify({ approved: false, note: 'Add tests' })
    const confirms: [string, string][] = []
    const inputs: [string, string][] = []
    const ctx = {
      hasUI: true,
      ui: {
        confirm: async (title: string, message: string) => {
          confirms.push([title, message])
          if (title === PLAN_CHECK_TITLE) return planOn
          return false
        },
        input: async (title: string, placeholder: string) => {
          inputs.push([title, placeholder])
          return nextInput
        },
      },
    }

    // Plan mode active: activates exit_plan_mode and appends read-only guidance.
    const started = (await beforeHandlers[0]!({ systemPrompt: 'Base prompt' }, ctx)) as {
      systemPrompt: string
    }
    expect(confirms[0]).toEqual([PLAN_CHECK_TITLE, nonce])
    expect(activeTools).toContain(EXIT_PLAN_TOOL)
    expect(started.systemPrompt).toContain('Base prompt')
    expect(started.systemPrompt).toContain(EXIT_PLAN_TOOL)

    // Top-level exit_plan_mode bypasses the tool_call confirm gate, while nested calls do not.
    expect(
      await toolHandlers[0]!(
        { toolCallId: 'p1', toolName: EXIT_PLAN_TOOL, input: { plan: '# Plan' } },
        ctx,
      ),
    ).toBeUndefined()
    expect(
      await toolHandlers[0]!(
        {
          toolCallId: 'p2',
          toolName: EXIT_PLAN_TOOL,
          input: { plan: '# Nested' },
          parentToolCallId: 'parent-1',
        },
        ctx,
      ),
    ).toMatchObject({ block: true, reason: expect.stringContaining('Plan mode') })

    // Empty plan is rejected locally without opening the approval card.
    const emptyRes = await registeredTool!.execute('p-empty', { plan: '   ' }, undefined, null, ctx)
    expect(emptyRes.isError).toBe(true)
    expect(inputs).toHaveLength(0)

    // Keep planning with note keeps exit_plan_mode active and returns revision guidance.
    const reviseRes = await registeredTool!.execute(
      'p-revise',
      { plan: '# Plan v1' },
      undefined,
      null,
      ctx,
    )
    expect(reviseRes.isError).toBeUndefined()
    expect(reviseRes.content[0]!.text).toContain('Add tests')
    expect(inputs[0]![0]).toBe(EXIT_PLAN_TITLE)
    expect(JSON.parse(inputs[0]![1])).toEqual({
      nonce,
      toolCallId: 'p-revise',
      plan: '# Plan v1',
    })
    expect(activeTools).toContain(EXIT_PLAN_TOOL)

    // Keep planning without note tells the model to stop and wait for the user's message.
    nextInput = JSON.stringify({ approved: false })
    const waitRes = await registeredTool!.execute(
      'p-wait',
      { plan: '# Plan v2' },
      undefined,
      null,
      ctx,
    )
    expect(waitRes.content[0]!.text).toContain('stop and wait')
    expect(activeTools).toContain(EXIT_PLAN_TOOL)

    // Approving deactivates exit_plan_mode and clears planActive immediately.
    nextInput = JSON.stringify({ approved: true, mode: 'accept-edits' })
    const okRes = await registeredTool!.execute('p-ok', { plan: '# Plan v3' }, undefined, null, ctx)
    expect(okRes.isError).toBeUndefined()
    expect(okRes.content[0]!.text).toContain('accept-edits')
    expect(activeTools).not.toContain(EXIT_PLAN_TOOL)

    // Next turn outside Plan mode keeps exit_plan_mode inactive and leaves prompt unchanged.
    planOn = false
    expect(await beforeHandlers[0]!({ systemPrompt: 'Base prompt' }, ctx)).toBeUndefined()
    expect(activeTools).not.toContain(EXIT_PLAN_TOOL)
  })

  it('strips unsupported reasoning_text content blocks from outgoing provider requests', async () => {
    const extension = await written()
    const requestHandlers: ((event: { payload: unknown }) => unknown)[] = []
    extension({
      on: (name: string, handler: (event: { payload: unknown }) => unknown) => {
        if (name === 'before_provider_request') requestHandlers.push(handler)
      },
    })
    expect(requestHandlers).toHaveLength(1)
    const sanitize = requestHandlers[0]!

    // 1. OpenAI Responses API payload: strips reasoning_text content from replayed reasoning items
    // that already carry replayable summary content, preserves reasoning items whose only
    // replayable content is reasoning_text, and drops reasoning_text-only messages.
    const responsesPayload = {
      model: 'gpt-5',
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
        {
          type: 'reasoning',
          id: 'rs_1',
          summary: [{ type: 'summary_text', text: 'Planned steps' }],
          content: [{ type: 'reasoning_text', text: ' ' }],
          encrypted_content: 'enc_payload',
        },
        {
          type: 'reasoning',
          id: 'rs_2',
          summary: [],
          content: [{ type: 'reasoning_text', text: 'internal thoughts' }],
        },
        {
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'reasoning_text', text: ' ' },
            { type: 'output_text', text: 'Hi there' },
          ],
        },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'reasoning_text', text: ' ' }],
        },
        { type: 'reasoning_text', text: ' ' },
      ],
    }
    const sanitizedResponses = sanitize({ payload: responsesPayload }) as typeof responsesPayload
    expect(sanitizedResponses).toEqual({
      model: 'gpt-5',
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
        {
          type: 'reasoning',
          id: 'rs_1',
          summary: [{ type: 'summary_text', text: 'Planned steps' }],
          encrypted_content: 'enc_payload',
        },
        {
          type: 'reasoning',
          id: 'rs_2',
          summary: [],
          content: [{ type: 'reasoning_text', text: 'internal thoughts' }],
        },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Hi there' }],
        },
      ],
    })
    // Original payload must not be mutated in place.
    expect((responsesPayload.input[1] as { content?: unknown[] }).content).toEqual([
      { type: 'reasoning_text', text: ' ' },
    ])

    // 2. OpenAI Chat Completions payload: strips reasoning_text blocks from assistant messages,
    // preserves tool_calls with null content when only reasoning_text existed, and drops empty messages.
    const chatPayload = {
      model: 'custom-model',
      messages: [
        { role: 'user', content: 'Run tests' },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning_text', text: ' ' },
            { type: 'text', text: 'Running now.' },
          ],
        },
        {
          role: 'assistant',
          content: [{ type: 'reasoning_text', text: ' ' }],
          tool_calls: [
            { id: 'tc_1', type: 'function', function: { name: 'bash', arguments: '{}' } },
          ],
        },
        {
          role: 'assistant',
          content: [{ type: 'reasoning_text', text: ' ' }],
        },
      ],
    }
    const sanitizedChat = sanitize({ payload: chatPayload })
    expect(sanitizedChat).toEqual({
      model: 'custom-model',
      messages: [
        { role: 'user', content: 'Run tests' },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'Running now.' }],
        },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'tc_1', type: 'function', function: { name: 'bash', arguments: '{}' } },
          ],
        },
      ],
    })

    // 3. Payloads without reasoning_text (including Anthropic thinking blocks) are returned as undefined (no-op).
    expect(
      sanitize({
        payload: {
          model: 'claude-sonnet-4-5',
          messages: [
            {
              role: 'assistant',
              content: [
                { type: 'thinking', thinking: 'hmm', signature: 'sig' },
                { type: 'text', text: 'ok' },
              ],
            },
          ],
        },
      }),
    ).toBeUndefined()
    expect(sanitize({ payload: { model: 'gpt-5', input: 'plain string input' } })).toBeUndefined()
  })

  it('preserves replayable reasoning_text on OpenAI Responses reasoning items with empty summary', async () => {
    const extension = await written()
    const requestHandlers: ((event: { payload: unknown }) => unknown)[] = []
    extension({
      on: (name: string, handler: (event: { payload: unknown }) => unknown) => {
        if (name === 'before_provider_request') requestHandlers.push(handler)
      },
    })
    const sanitize = requestHandlers[0]!

    // Gateway reasoning item with empty summary and placeholder UUID encrypted_content:
    // reasoning_text is the only replayable content, so payload passes through untouched (no-op).
    const gatewayPayload = {
      model: 'deepseek-flash',
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'Hi' }] },
        {
          id: 'rs_03AaK',
          type: 'reasoning',
          summary: [],
          status: 'completed',
          encrypted_content: '550e8400-e29b-41d4-a716-446655440000-0',
          content: [{ type: 'reasoning_text', text: 'Analyzing the user request.' }],
        },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Hello!' }],
        },
      ],
    }
    expect(sanitize({ payload: gatewayPayload })).toBeUndefined()

    // Stateful ID-only reasoning items without a content array are also left untouched.
    expect(
      sanitize({
        payload: {
          model: 'o3',
          input: [{ id: 'rs_stateful', type: 'reasoning', summary: [] }],
        },
      }),
    ).toBeUndefined()

    // Mixed payload exercising all Responses reasoning edge cases:
    const mixedPayload = {
      model: 'deepseek-flash',
      input: [
        // Preserved: empty summary + non-UUID placeholder encrypted_content + real reasoning_text.
        {
          id: 'rs_placeholder_opaque',
          type: 'reasoning',
          summary: [],
          encrypted_content: 'rs_placeholder_token',
          content: [{ type: 'reasoning_text', text: 'Need to inspect config.' }],
        },
        // Preserved: whitespace-only summary + real reasoning_text.
        {
          id: 'rs_blank_summary',
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: '   ' }],
          content: [{ type: 'reasoning_text', text: 'Checking edge cases.' }],
        },
        // Stripped content: non-empty summary + real reasoning_text -> summary remains replayable.
        {
          id: 'rs_has_summary',
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'Summarized plan' }],
          encrypted_content: '550e8400-e29b-41d4-a716-446655440000-0',
          content: [{ type: 'reasoning_text', text: 'Verbose chain of thought' }],
        },
        // Stripped content: empty summary + real encrypted_content + whitespace-only reasoning_text.
        {
          id: 'rs_real_enc_blank_rt',
          type: 'reasoning',
          summary: [],
          encrypted_content: 'gAAAAABnOpaqueEncryptedPayload',
          content: [{ type: 'reasoning_text', text: ' ' }],
        },
        // Stripped reasoning_text only: other replayable content part remains in content.
        {
          id: 'rs_mixed_content',
          type: 'reasoning',
          summary: [],
          content: [
            { type: 'reasoning_text', text: ' ' },
            { type: 'summary_text', text: 'Kept content part' },
          ],
        },
        // Dropped: empty summary + no encrypted_content + whitespace-only reasoning_text.
        {
          id: 'rs_empty_shell',
          type: 'reasoning',
          summary: [],
          content: [{ type: 'reasoning_text', text: ' ' }],
        },
        // Dropped: empty summary + placeholder UUID encrypted_content + whitespace-only reasoning_text.
        {
          id: 'rs_uuid_empty_shell',
          type: 'reasoning',
          summary: [],
          encrypted_content: '550e8400-e29b-41d4-a716-446655440000-0',
          content: [{ type: 'reasoning_text', text: '   ' }],
        },
        // Non-reasoning message still strips reasoning_text as before.
        {
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'reasoning_text', text: 'should be stripped from messages' },
            { type: 'output_text', text: 'Final answer' },
          ],
        },
      ],
    }

    expect(sanitize({ payload: mixedPayload })).toEqual({
      model: 'deepseek-flash',
      input: [
        {
          id: 'rs_placeholder_opaque',
          type: 'reasoning',
          summary: [],
          encrypted_content: 'rs_placeholder_token',
          content: [{ type: 'reasoning_text', text: 'Need to inspect config.' }],
        },
        {
          id: 'rs_blank_summary',
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: '   ' }],
          content: [{ type: 'reasoning_text', text: 'Checking edge cases.' }],
        },
        {
          id: 'rs_has_summary',
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'Summarized plan' }],
          encrypted_content: '550e8400-e29b-41d4-a716-446655440000-0',
        },
        {
          id: 'rs_real_enc_blank_rt',
          type: 'reasoning',
          summary: [],
          encrypted_content: 'gAAAAABnOpaqueEncryptedPayload',
        },
        {
          id: 'rs_mixed_content',
          type: 'reasoning',
          summary: [],
          content: [{ type: 'summary_text', text: 'Kept content part' }],
        },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Final answer' }],
        },
      ],
    })
  })

  it('loads skill roots from manifest file via resources_discover, unlinks it, and survives reload (#7456)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-pi-skills-'))
    dirs.push(dir)
    const skillRoots = Array.from(
      { length: 150 },
      (_, i) =>
        `C:\\Users\\alice\\AppData\\Roaming\\Kettu\\marketplace\\skills\\local-00000000-0000-0000-0000-${String(i).padStart(12, '0')}-abcdef12`,
    )
    const manifest = await writePiSkillRootsFile(dir, skillRoots)
    process.env[SKILL_ROOTS_FILE_VARIABLE] = manifest

    const extension = await written()
    const discoverHandlers: (() => { skillPaths?: string[] } | undefined)[] = []
    const pi = {
      on: (name: string, handler: () => { skillPaths?: string[] } | undefined) => {
        if (name === 'resources_discover') discoverHandlers.push(handler)
      },
    }
    extension(pi)

    // Env var is cleared and temp manifest file is deleted right after loading.
    expect(process.env[SKILL_ROOTS_FILE_VARIABLE]).toBeUndefined()
    await expect(access(manifest)).rejects.toThrow()
    expect(discoverHandlers).toHaveLength(1)
    expect(discoverHandlers[0]!()).toEqual({ skillPaths: skillRoots })

    // Reloading in the same Pi process keeps all 150 skill paths from globalThis without the file.
    extension(pi)
    expect(discoverHandlers).toHaveLength(2)
    expect(discoverHandlers[1]!()).toEqual({ skillPaths: skillRoots })

    // Without skill roots, resources_discover is not registered.
    delete (globalThis as Record<symbol, unknown>)[HELD]
    const plain = await written()
    const plainHandlers: unknown[] = []
    plain({
      on: (name: string, handler: unknown) => {
        if (name === 'resources_discover') plainHandlers.push(handler)
      },
    })
    expect(plainHandlers).toEqual([])
  })

  it('waits briefly for enabled 3rd-party MCP servers on resume/rewind without blocking fresh sessions (#11245)', async () => {
    const servers = [
      ...piServers([
        KETTU,
        { type: 'http', name: 'dbx', url: 'https://dbx.example/mcp', headers: [] },
      ]),
      { name: 'disabled-mcp', config: { url: 'https://off.example/mcp', enabled: false } },
    ]
    process.env.KETTU_MCP_SERVERS = JSON.stringify(servers)
    process.env[MCP_RESUME_WAIT_VARIABLE] = '1'
    process.env[MCP_RESUME_WAIT_MS_VARIABLE] = '1500'

    const extension = await written()
    const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>()
    let tools: { name: string }[] = [{ name: 'mcp__kettu__set_plan' }]
    extension({
      getAllTools: () => tools,
      registerMcpServer: () => {},
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        const list = handlers.get(name) ?? []
        list.push(handler)
        handlers.set(name, list)
      },
    })

    // Env vars are stripped immediately.
    expect(process.env[MCP_RESUME_WAIT_VARIABLE]).toBeUndefined()
    expect(process.env[MCP_RESUME_WAIT_MS_VARIABLE]).toBeUndefined()
    const beforeStart = handlers.get('before_agent_start')![0]!

    // 1. On resume, before_agent_start waits until dbx tools appear (ignoring disabled-mcp), then resolves early.
    setTimeout(() => {
      tools = [{ name: 'mcp__kettu__set_plan' }, { name: 'mcp__dbx__dbx_query' }]
    }, 30)
    const t0 = Date.now()
    const res = await beforeStart({}, {})
    expect(res).toBeUndefined()
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(tools.some((t) => t.name === 'mcp__dbx__dbx_query')).toBe(true)

    // 2. Subsequent turns in the same session do not wait even if a tool list changes.
    tools = [{ name: 'mcp__kettu__set_plan' }]
    const t1 = Date.now()
    await beforeStart({}, {})
    expect(Date.now() - t1).toBeLessThan(40)

    // 3. Rewind/branch navigation (`session_tree`) re-arms the bounded wait and returns cleanly at the cap.
    const sessionTree = handlers.get('session_tree')![0]!
    delete (globalThis as Record<symbol, unknown>)[HELD]
    process.env.KETTU_MCP_SERVERS = JSON.stringify(servers)
    process.env[MCP_RESUME_WAIT_MS_VARIABLE] = '120'
    const extBounded = await written()
    const boundedHandlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>()
    extBounded({
      getAllTools: () => [{ name: 'mcp__kettu__set_plan' }],
      registerMcpServer: () => {},
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        const list = boundedHandlers.get(name) ?? []
        list.push(handler)
        boundedHandlers.set(name, list)
      },
    })

    // Fresh empty session without resume flag does not wait.
    const freshStart = Date.now()
    await boundedHandlers.get('before_agent_start')![0]!(
      {},
      { sessionManager: { getBranch: () => [] } },
    )
    expect(Date.now() - freshStart).toBeLessThan(40)

    // After session_tree (rewind), waits up to the bounded timeout and returns cleanly.
    boundedHandlers.get('session_tree')![0]!({}, {})
    const boundedStart = Date.now()
    await boundedHandlers.get('before_agent_start')![0]!({}, {})
    const elapsed = Date.now() - boundedStart
    expect(elapsed).toBeGreaterThanOrEqual(80)
    expect(elapsed).toBeLessThan(1000)
    expect(sessionTree).toBeTypeOf('function')
  })
})
