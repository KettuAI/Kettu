import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  ToolListChangedNotificationSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { KETTU_BUILTIN_GROUPS, type BuiltinMcpFilter } from '@shared/kettu-builtin'
import { GUIDE_TOOL, kettuSkills } from '../guide/guide'
import { answerOf, DeviceBrowserCalls } from '../device-browser'
import { isThreadEntry } from '@shared/thread'
import type { MarketTools } from '../marketplace/publish-tools'
import type { PluginTools } from '../plugin-runtime/tools'
import { SUGGEST_MARKER_PROMPT, SUGGEST_PROMPT, SUGGEST_TOOL } from '../next-message'
import { WorkflowTools } from '../workflow/tools'
import { PLAN_PROMPT, PLAN_TOOL } from '../plan-tool'
import {
  CORE_TOOLS,
  declared,
  FIND_TOOL,
  GATEWAY_TOOL,
  STEP_CORE_TOOLS,
  type ToolListing,
} from '../tool-gateway'
import {
  ArtifactService,
  type AgentProcess,
  type ArtifactServiceDeps,
  type ServiceSuggestMode,
} from './service'

const services: ArtifactService[] = []

async function started(): Promise<ArtifactService> {
  const deps = { log: () => {}, plan: {}, sessions: {} } as unknown as ArtifactServiceDeps
  const service = new ArtifactService(deps)
  services.push(service)
  await service.start()
  return service
}

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()))
})

describe('the servers a session attaches with', () => {
  // An agent that writes its servers onto a command line would show the token to every user.
  it('mark the token as a secret', async () => {
    const service = await started()
    const process = { closed: new Promise<void>(() => {}) } as AgentProcess
    const servers = [
      ...service.servers('s1', '/repo'),
      ...service.folderServers(process, '/repo', 's2'),
    ]
    expect(servers).toHaveLength(2)
    for (const server of servers) expect(server.secret).toBe(true)
  })

  // Allowed tools run without asking the user, so none may reach past Kettu's own data.
  it("allow without asking only Kettu's safe read-only, thread, memory, session, workflow, Marketplace and settings tools, and gate reversible edits to Auto mode", async () => {
    const service = await started()
    const process = { closed: new Promise<void>(() => {}) } as AgentProcess
    const expected = [
      'set_plan',
      // It only keeps a line for the composer of the calling session.
      'suggest_next_message',
      'read_artifact',
      'list_artifacts',
      'list_artifact_versions',
      'list_artifact_types',
      'read_artifact_type',
      'read_comments',
      'read_artifact_data',
      // A terminal of the user's asks them in Kettu's own card before these reach it.
      'terminal_list',
      'terminal_read',
      'terminal_wait',
      'terminal_rename',
      'browser_targets',
      'browser_snapshot',
      'browser_take_screenshot',
      'browser_wait_for',
      'browser_console_messages',
      'browser_network_requests',
      // Uploading local files always asks the user in Kettu's own mandatory security card.
      'browser_upload_file',
      'device_list',
      'device_snapshot',
      'device_screenshot',
      'device_logs',
      'computer_list_apps',
      'report_problem',
      'list_memories',
      'read_memory',
      'remember',
      'update_memory',
      'forget_memory',
      'list_targets',
      'list_agents',
      'list_sessions',
      'get_session',
      'rename_session',
      'archive_session',
      'attach_reply_files',
      'archive_completed_subsessions',
      'unarchive_session',
      'mark_session_read',
      'start_session',
      'read_session_history',
      'send_message',
      'set_session_visibility',
      'stop_session',
      'switch_session_agent',
      'list_workflows',
      'suggest_workflow',
      'revoke_workflow_suggestion',
      'get_workflow',
      'list_tasks',
      'get_task',
      'manage_task',
      'create_workflow',
      'report_step',
      'pick_step_agents',
      'marketplace_check',
      'marketplace_mine',
      // Publishing, unlisting and deleting private listings ask the user in Kettu's own card before anything leaves.
      'marketplace_publish',
      'marketplace_unlist',
      'marketplace_delete',
      'search_marketplace',
      'list_extensions',
      'install_extension',
      'switch_extension',
      'create_plugin',
      'reload_plugin',
      'check_plugin',
      'find_settings',
      'open_settings',
      'change_settings',
      // Every change of a Routine asks the user in Kettu's own card, in every mode.
      'list_routines',
      'create_routine',
      'update_routine',
      'delete_routine',
      'run_routine',
      // Adding and switching an MCP server ask the user in Kettu's own card, in every mode.
      'list_mcp_servers',
      'read_mcp_server',
      'check_mcp_server',
      'add_mcp_server',
      'switch_mcp_servers',
      // Every change of a Bot asks the user in Kettu's own card, in every mode.
      'list_bots',
      'get_bot',
      'request_bot_target_access',
      'register_project',
      'unregister_project',
      'report_delivery',
      'read_bot_work',
      'answer_work_request',
      'escalate_work_request',
      'handoff_to_bot',
      'open_bot_chat',
      'list_bot_channel_targets',
      'create_bot',
      'update_bot',
      'delete_bot',
      // Declarative inline GenUI cards are pure safe UI and never execute arbitrary code.
      'render_ui',
      // Decision cards always wait for the user's explicit choice in Kettu.
      'request_decision',
      // Non-blocking inbox messages never pause the turn or execute side effects.
      'save_card',
      'post_inbox',
      // File access requests wait for the user's explicit choice in Kettu.
      'request_file_access',
      // Managed SSH tools gate access and commands through Kettu's own approval cards.
      'ssh_list_servers',
      'ssh_request_access',
      'ssh_read_file',
      'ssh_exec',
      'ssh_list_ports',
      'ssh_forward_port',
      'ssh_stop_forward',
      'read_kettu_guide',
      // It only searches the descriptions of the tools behind the gateway.
      'find_tools',
      // They only read the skills the user turned on for the session's agent.
      'list_skills',
      'read_skill',
    ]
    const expectedAutoMode = [
      'create_artifact',
      'update_artifact',
      'create_artifact_from_type',
      'restore_artifact_version',
      'reply_comment',
      'resolve_comment',
      'browser_select_target',
      'browser_navigate',
      'browser_navigate_back',
      'browser_reload',
      'browser_click',
      'browser_type',
      'browser_press_key',
      'browser_scroll',
      'browser_select_option',
      'browser_evaluate',
      'browser_ask_user',
      'browser_tabs',
      'browser_resize',
      'device_open',
      'device_close',
      'device_tap',
      'device_fill',
      'device_type',
      'device_scroll',
      'device_swipe',
      'device_press_button',
      'device_rotate',
      'device_install_app',
      'device_launch_app',
      'device_terminate_app',
      'device_open_url',
      'device_set_appearance',
      'device_set_location',
      'device_set_permission',
      'terminal_stop',
      'computer_list_windows',
      'computer_get_window_state',
      'computer_screen_snapshot',
    ]
    const guarded = [
      'delete_artifact',
      'write_artifact_data',
      'terminal_run',
      'terminal_input',
      'computer_click',
      'computer_type_text',
      'computer_press_key',
      'computer_hotkey',
      'computer_scroll',
      'computer_drag',
      'computer_invoke_menu',
      'computer_screen_act',
      'send_bot_channel_message',
    ]
    for (const server of [
      ...service.servers('s1', '/repo'),
      ...service.folderServers(process, '/repo', 's2'),
    ]) {
      const always = server.type === 'stdio' ? [] : [...(server.autoAllow ?? [])].sort()
      const onAuto = server.type === 'stdio' ? [] : [...(server.autoModeAllow ?? [])].sort()
      expect(always).toEqual([...expected].sort())
      expect(onAuto).toEqual([...expectedAutoMode].sort())
      for (const name of guarded) {
        expect(always).not.toContain(name)
        expect(onAuto).not.toContain(name)
      }
    }
  })
})

/**
 * What the service answers a request of an agent's, as a session's token reaches it; `gateway` for
 * an agent given the short list, `suggests` for one that suggests the next message by the tool.
 */
async function answer<T>(
  service: ArtifactService,
  method: string,
  params: unknown,
  gateway: boolean | ToolListing = false,
  suggests: ServiceSuggestMode = false,
  plan = true,
): Promise<{ result?: T; error?: { message: string } }> {
  const listing = gateway === true ? 'core' : gateway === false ? 'all' : gateway
  const [server] = service.servers('s1', '/repo', listing, suggests, plan)
  if (!server || server.type !== 'http') throw new Error('No server')
  const response = await fetch(server.url, {
    method: 'POST',
    headers: {
      ...Object.fromEntries(server.headers.map((header) => [header.name, header.value])),
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  return (await response.json()) as { result?: T; error?: { message: string } }
}

async function rpc<T>(service: ArtifactService, method: string, params: unknown): Promise<T> {
  return (await answer<T>(service, method, params)).result!
}

/** A call of the gateway from a session given the short list. */
async function viaGateway(service: ArtifactService, args: unknown): Promise<CallToolResult> {
  const body = await answer<CallToolResult>(
    service,
    'tools/call',
    { name: GATEWAY_TOOL, arguments: args },
    true,
    true,
  )
  if (!body.result) throw new Error(body.error?.message ?? 'No result')
  return body.result
}

const texts = (result: CallToolResult): string =>
  result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')

const INITIALIZE = {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'test', version: '1' },
}

/**
 * A service with memory, the Marketplace, computer use, workflow suggestions and next-message
 * suggestions on.
 */
async function everythingOn(
  sessions: object = {},
  isStep = false,
  bots?: object,
): Promise<ArtifactService> {
  const deps = {
    log: () => {},
    plan: {},
    suggest: { note: () => true },
    sessions,
    memory: { service: { enabled: true } },
    market: { on: true },
    computer: { call: () => Promise.reject(new Error('not in this test')) },
    workflow: { library: { suggest: true }, isStep: () => isStep },
    genui: {},
    inbox: {},
    fileAccess: {},
    skills: { of: () => [] },
    ...(bots ? { bots } : {}),
  } as unknown as ArtifactServiceDeps
  const service = new ArtifactService(deps)
  services.push(service)
  await service.start()
  return service
}

describe("the service's instructions", () => {
  // Claude Code keeps only the first 4096 characters of a server's instructions.
  it('stay within 4096 characters with memory, the Marketplace and computer use on', async () => {
    const service = await everythingOn()
    const { instructions } = await rpc<{ instructions?: string }>(service, 'initialize', INITIALIZE)
    expect(instructions).toBeTypeOf('string')
    expect(instructions!.length).toBeLessThanOrEqual(4096)
  })
})

describe('what an agent reads before it searches its tools', () => {
  // Claude Code and Codex put a server's prompt into their own instructions.
  it("is Kettu's guide and the plan paragraph in the server's prompt", async () => {
    const service = await everythingOn()
    const [folderServer] = service.servers('s1', '/repo', 'all', false, true, true)
    const folderPrompt = folderServer?.type === 'http' ? folderServer.prompt : undefined
    expect(folderPrompt).toBe(service.guidePrompt(true, 'all', false, true, 's1'))
    expect(folderPrompt?.endsWith(`\n\n${PLAN_PROMPT}`)).toBe(true)

    const [guideServer] = service.servers('s2', '/repo', 'all', false, true, false)
    const guideServerPrompt = guideServer?.type === 'http' ? guideServer.prompt : undefined
    expect(guideServerPrompt).toBe(service.guidePrompt(false, 'all', false, true, 's2'))
    expect(guideServerPrompt).toContain(GUIDE_TOOL)
    expect(guideServerPrompt).not.toContain('kettu-* skills')
  })

  // set_plan 的描述不再携带规则，所以每种列法、每种引导写法都必须带上它们。
  it("gives every agent that lists set_plan the plan rules in the guide, not in the tool's description", async () => {
    const service = await everythingOn()
    for (const listing of ['all', 'core', 'tiered'] as const) {
      for (const skills of [true, false]) {
        expect(service.guidePrompt(skills, listing)).toContain(PLAN_PROMPT)
        expect(service.guidePrompt(skills, listing, false, false)).not.toContain(PLAN_PROMPT)
      }
    }
    const { tools } = await rpc<{ tools: Tool[] }>(service, 'tools/list', {})
    const plan = tools.find((tool) => tool.name === PLAN_TOOL)
    expect(plan?.description).toContain('Subagents must not call this tool.')
    expect(plan?.description).not.toContain('two or more steps')
  })

  it("offers agents and Bots no tool that disconnects the owner's devices or computers", async () => {
    const service = await everythingOn()
    const { tools } = await rpc<{ tools: Tool[] }>(service, 'tools/list', {})
    expect(tools.map((tool) => tool.name).filter((name) => /disconnect/i.test(name))).toEqual([])
  })

  it.each([
    ['an agent', { origin: 'user', startedBy: null }, false],
    ['a session an agent started', { origin: 'user', startedBy: 's0' }, false],
    ['a Bot', { origin: 'bot_main', startedBy: null, botId: 'b1' }, false],
    ["a Bot's work session", { origin: 'bot_work', startedBy: null, botId: 'b1' }, false],
    ['a routine', { origin: 'routine', startedBy: null, routineAllowSubsessions: true }, false],
    ['a workflow step', { origin: 'task', startedBy: null }, true],
  ])('gives %s no way to merge a pull request', async (_name, role, isStep) => {
    const info = { id: 's1', title: 's1', agentId: 'codex', projectPath: '/repo', ...role }
    const service = await everythingOn({ info: () => info }, isStep)
    const { tools } = await rpc<{ tools: Tool[] }>(service, 'tools/list', {})
    expect(tools.length).toBeGreaterThan(0)
    expect(tools.map((tool) => tool.name).filter((name) => /merge/i.test(name))).toEqual([])
    for (const name of ['git.mergePullRequest', 'mergePullRequest', 'merge_pull_request']) {
      const direct = await answer(service, 'tools/call', { name, arguments: {} })
      expect(direct.error?.message).toContain(name)
      const gateway = await viaGateway(service, { tool: name, arguments: {} })
      expect(gateway.isError).toBe(true)
    }
  })

  it("offers a Routine's session the way to another Bot only in the user's own turn (#10232)", async () => {
    const info = {
      id: 's1',
      title: 's1',
      agentId: 'codex',
      projectPath: '/repo',
      origin: 'routine',
      startedBy: null,
      routineOwnerTurn: false,
    }
    const call = vi.fn(async () => ({ content: [] }))
    const service = await everythingOn({ info: () => info }, false, { call })
    const look = async () => {
      const { tools } = await rpc<{ tools: Tool[] }>(service, 'tools/list', {})
      const names = tools.map((tool) => tool.name)
      return ['list_bots', 'handoff_to_bot', 'start_session', 'create_bot', 'read_bot_work'].filter(
        (name) => names.includes(name),
      )
    }
    const handOff = () =>
      rpc<CallToolResult>(service, 'tools/call', { name: 'handoff_to_bot', arguments: {} })

    expect(await look()).toEqual([])
    const refused = await handOff()
    expect(refused.isError).toBe(true)
    expect(texts(refused)).not.toMatch(/start_session|instead.*handoff_to_bot/)
    expect(call).not.toHaveBeenCalled()

    info.routineOwnerTurn = true
    expect(await look()).toEqual(['list_bots', 'handoff_to_bot'])
    expect(service.offersTool('s1', 'handoff_to_bot')).toBe(true)
    expect((await handOff()).isError).toBeUndefined()
    expect(call).toHaveBeenCalledTimes(1)

    // The turn ended: the agent's older list no longer counts.
    info.routineOwnerTurn = false
    expect((await handOff()).isError).toBe(true)
    expect(call).toHaveBeenCalledTimes(1)
  })

  // Claude Code 把其余 MCP 工具放在搜索后面按需加载；这里固定每次请求都完整发送的那几个。
  it('lists the plan tool, the entries to artifacts and the browser, and the memory tools from the start', async () => {
    const service = await everythingOn()
    const { tools } = await rpc<{ tools: Tool[] }>(service, 'tools/list', {})
    const expected = [
      'browser_navigate',
      'create_artifact',
      'forget_memory',
      'read_memory',
      'remember',
      'set_plan',
      'update_memory',
    ].sort()
    const loaded = tools
      .filter((tool) => tool._meta?.['anthropic/alwaysLoad'] === true)
      .map((tool) => tool.name)
    expect(loaded.sort()).toEqual(expected)
    const agyLoaded = tools
      .filter((tool) => tool._meta?.['antigravity/alwaysLoad'] === true)
      .map((tool) => tool.name)
    expect(agyLoaded.sort()).toEqual(expected)
  })

  it('marks every curated gateway core tool with antigravity/alwaysLoad for agy 1.5.26+ lazy MCP', async () => {
    const service = await everythingOn()
    const body = await answer<{ tools: Tool[] }>(service, 'tools/list', {}, true)
    const tools = body.result!.tools
    expect(tools.length).toBeGreaterThan(0)
    expect(tools.every((tool) => tool._meta?.['antigravity/alwaysLoad'] === true)).toBe(true)
    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        'read_kettu_guide',
        'list_skills',
        'archive_session',
        'call_kettu_tool',
      ]),
    )
  })

  it('lists all Kettu tools for native-lazy Antigravity >= 1.5.26 with alwaysLoad only on entry tools', async () => {
    const service = await everythingOn()
    const [server] = service.servers('s-agy-lazy', '/repo', 'all', 'marker', false, false, true)
    if (!server || server.type !== 'http') throw new Error('Expected HTTP server')
    const res = await fetch(server.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: server.headers[0]!.value,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const { tools } = ((await res.json()) as { result: { tools: Tool[] } }).result
    const names = tools.map((tool) => tool.name)
    expect(names.length).toBeGreaterThan(50)
    expect(names).not.toContain('call_kettu_tool')
    expect(names).not.toContain('find_tools')
    expect(names).toContain('update_artifact')
    expect(names).toContain('start_session')

    const eager = tools
      .filter((tool) => tool._meta?.['antigravity/alwaysLoad'] === true)
      .map((tool) => tool.name)
      .sort()
    expect(eager).toEqual(
      [
        'browser_navigate',
        'create_artifact',
        'forget_memory',
        'list_skills',
        'read_kettu_guide',
        'read_memory',
        'remember',
        'update_memory',
      ].sort(),
    )
    const eagerChars = tools
      .filter((tool) => tool._meta?.['antigravity/alwaysLoad'] === true)
      .reduce((sum, tool) => sum + JSON.stringify(declared(tool)).length, 0)
    expect(eagerChars).toBeLessThanOrEqual(8_000)

    const guide = service.guidePrompt(false, 'all', 'marker', false, 's-agy-lazy')
    expect(guide).not.toContain('call_kettu_tool')
    expect(guide).toContain('read_kettu_guide')
  })

  // Claude Code 每次请求都完整发送这些工具：守住 #4435 压下来的体积，新增或加长其中的工具时
  // 需要有意调整这里的上限。
  it('keeps the tools Claude Code loads up front in a user session within their budget', async () => {
    const service = await everythingOn({ info: () => ({ origin: 'user', startedBy: null }) })
    const { tools } = await rpc<{ tools: Tool[] }>(service, 'tools/list', {})
    const chars = tools
      .filter((tool) => tool._meta?.['anthropic/alwaysLoad'] === true)
      .reduce((sum, tool) => sum + JSON.stringify(declared(tool)).length, 0)
    expect(chars).toBeLessThanOrEqual(6_300)
  })
})

// 主机上没有设备工具时，device_* 工具与设备的说明都不列出；还不知道时照常列出。
describe('the device tools of a host', () => {
  async function withDevices(found?: () => boolean): Promise<ArtifactService> {
    const deps = {
      log: () => {},
      plan: {},
      sessions: {},
      devices: {
        call: () => Promise.reject(new Error('not in this test')),
        ...(found ? { found } : {}),
      },
    } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()
    return service
  }

  it('are listed while device tools are found or not yet known, and left out otherwise', async () => {
    const cases: [(() => boolean) | undefined, boolean][] = [
      [undefined, true],
      [() => true, true],
      [() => false, false],
    ]
    for (const [found, listed] of cases) {
      const service = await withDevices(found)
      const { tools } = await rpc<{ tools: Tool[] }>(service, 'tools/list', {})
      expect(tools.some((tool) => tool.name.startsWith('device_'))).toBe(listed)
      expect(service.guideFlags.devices).toBe(listed)
      expect(service.guidePrompt(true).includes('kettu-devices')).toBe(listed)
    }
  })
})

// 会话开始时记忆为空，只作用于已有条目的记忆工具不必每次请求都带上 schema。
describe('the memory tools of a session whose memory starts empty', () => {
  const ENTRY_TOOLS = ['read_memory', 'update_memory', 'forget_memory']

  async function withMemory(
    listsNothing: () => Promise<boolean>,
    { origin = 'user', bot = null }: { origin?: string; bot?: string | null } = {},
  ): Promise<ArtifactService> {
    const deps = {
      log: () => {},
      plan: {},
      sessions: { info: () => ({ origin, startedBy: null }) },
      memory: {
        service: { enabled: true, listsNothing },
        projectOf: () => '/repo',
        botOf: () => bot,
      },
    } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()
    return service
  }

  async function upFront(
    service: ArtifactService,
  ): Promise<{ listed: string[]; loaded: string[] }> {
    const { tools } = await rpc<{ tools: Tool[] }>(service, 'tools/list', {})
    return {
      listed: tools.map((tool) => tool.name),
      loaded: tools
        .filter((tool) => tool._meta?.['anthropic/alwaysLoad'] === true)
        .map((tool) => tool.name),
    }
  }

  it('lists the entry tools for a search and keeps remember up front', async () => {
    const { listed, loaded } = await upFront(await withMemory(async () => true))
    expect(listed).toEqual(expect.arrayContaining([...ENTRY_TOOLS, 'remember']))
    expect(loaded).toContain('remember')
    for (const name of ENTRY_TOOLS) expect(loaded).not.toContain(name)
  })

  it('keeps every memory tool up front when memory has entries, a Bot is in view, or the check fails', async () => {
    const cases = [
      await withMemory(async () => false),
      await withMemory(async () => true, { origin: 'bot_work' }),
      await withMemory(async () => true, { bot: 'bot-1' }),
      await withMemory(async () => Promise.reject(new Error('unreadable'))),
    ]
    for (const service of cases) {
      const { loaded } = await upFront(service)
      expect(loaded).toEqual(expect.arrayContaining([...ENTRY_TOOLS, 'remember']))
    }
  })

  // 工具块变化会让预先加载部分失去 prompt cache，所以同一授权内不随记忆变化翻转。
  it('keeps the first answer while the grant lasts, even once memory gains an entry', async () => {
    let empty = true
    const service = await withMemory(async () => empty)
    const first = await upFront(service)
    empty = false
    const again = await upFront(service)
    expect(again.loaded).toEqual(first.loaded)
    for (const name of ENTRY_TOOLS) expect(again.loaded).not.toContain(name)
  })

  it('exposes matching directToolsForSession for deferred hosts and keeps it stable across the grant (#5390)', async () => {
    let empty = true
    const service = await withMemory(async () => empty)
    service.servers('pi-s1', '/repo', 'all', false, true, true)
    const firstDirect = await service.directToolsForSession('pi-s1')
    expect(firstDirect).toEqual(expect.arrayContaining(['set_plan', 'create_artifact', 'remember']))
    for (const name of [
      ...ENTRY_TOOLS,
      'list_memories',
      'read_kettu_guide',
      'update_artifact',
      'read_artifact',
      'list_artifacts',
    ]) {
      expect(firstDirect).not.toContain(name)
    }

    // Memory becoming non-empty mid-session does not flip the grant's directTools list.
    empty = false
    expect(await service.directToolsForSession('pi-s1')).toEqual(firstDirect)

    // A fresh session with non-empty memory includes ENTRY_MEMORY_TOOLS in directTools.
    service.servers('pi-s2', '/repo', 'all', false, true, true)
    const nonEmptyDirect = await service.directToolsForSession('pi-s2')
    expect(nonEmptyDirect).toEqual(
      expect.arrayContaining(['set_plan', 'create_artifact', 'remember', ...ENTRY_TOOLS]),
    )

    // Bot sessions keep ENTRY_MEMORY_TOOLS preloaded even when listsNothing returns true.
    const botService = await withMemory(async () => true, { origin: 'bot_work' })
    botService.servers('pi-bot', '/repo', 'all', false, true, true)
    expect(await botService.directToolsForSession('pi-bot')).toEqual(
      expect.arrayContaining(['remember', ...ENTRY_TOOLS]),
    )

    // Unknown session returns undefined so deferred hosts can safely fall back.
    expect(await service.directToolsForSession('missing-session')).toBeUndefined()
  })
})

// Only an agent that cannot fork its session suggests by the tool, so no other is asked to call it.
describe('the next-message tool', () => {
  async function suggesting(note: (sessionId: string, message: string) => boolean) {
    const deps = { log: () => {}, plan: {}, suggest: { note }, sessions: {} }
    const service = new ArtifactService(deps as unknown as ArtifactServiceDeps)
    services.push(service)
    await service.start()
    return service
  }

  it('is listed and asked for only in a session that suggests by it', async () => {
    const service = await suggesting(() => true)
    for (const suggests of [false, true]) {
      const { result } = await answer<{ tools: Tool[] }>(service, 'tools/list', {}, false, suggests)
      expect(result!.tools.some((tool) => tool.name === SUGGEST_TOOL)).toBe(suggests)
      const [server] = service.servers('s1', '/repo', 'all', suggests)
      const prompt = server?.type === 'http' ? (server.prompt ?? '') : ''
      expect(prompt.includes(SUGGEST_PROMPT)).toBe(suggests)
      expect(service.guidePrompt(false, 'all', suggests).includes(SUGGEST_PROMPT)).toBe(suggests)
    }
  })

  it('keeps one line for the calling session and refuses anything else', async () => {
    const noted: [string, string][] = []
    const service = await suggesting((sessionId, message) => {
      noted.push([sessionId, message])
      return true
    })
    const call = async (args: unknown) => {
      const params = { name: SUGGEST_TOOL, arguments: args }
      return (await answer<CallToolResult>(service, 'tools/call', params, false, true)).result!
    }
    expect((await call({ message: '  Run the tests too ' })).isError).toBeFalsy()
    expect(noted).toEqual([['s1', 'Run the tests too']])
    for (const args of [
      {},
      { message: '' },
      { message: 'one\ntwo' },
      { message: 'x'.repeat(301) },
      { message: 'ok', extra: true },
      { message: 42 },
    ]) {
      expect((await call(args)).isError).toBe(true)
    }
    expect(noted).toHaveLength(1)
  })
})

describe('the Marketplace tools', () => {
  // Publishing needs the host's Kettu account, so agents see the tools only while it is in use.
  it('are listed only while the host is signed in with Kettu’s services on', () => {
    const signedIn = { current: false }
    const market = {
      get on() {
        return signedIn.current
      },
    } as unknown as MarketTools
    const deps = { log: () => {}, plan: {}, sessions: {}, market } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    const listed = () =>
      service
        .toolSummaries()
        .map((tool) => tool.name)
        .filter((name) => name.startsWith('marketplace_'))
    expect(listed()).toEqual([])
    signedIn.current = true
    expect(listed()).toEqual([
      'marketplace_check',
      'marketplace_convert',
      'marketplace_publish',
      'marketplace_mine',
      'marketplace_unlist',
      'marketplace_delete',
    ])
  })

  it('lists Marketplace extension tools in the marketplace group even while signed out and keeps them lazy-loaded', () => {
    const signedIn = { current: false }
    const market = {
      get on() {
        return signedIn.current
      },
    } as unknown as MarketTools
    const extensions = {
      call: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    }
    const deps = {
      log: () => {},
      plan: {},
      sessions: {},
      market,
      extensions,
    } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    const extSummaries = service
      .toolSummaries()
      .filter((tool) =>
        ['search_marketplace', 'list_extensions', 'install_extension', 'switch_extension'].includes(
          tool.name,
        ),
      )
    expect(extSummaries.map((t) => t.name)).toEqual([
      'search_marketplace',
      'list_extensions',
      'install_extension',
      'switch_extension',
    ])
    for (const summary of extSummaries) {
      expect(summary.group).toBe('marketplace')
      expect(summary.tiered).toBe(true)
      expect(summary.core).toBeUndefined()
      expect(summary.alwaysLoad).toBeUndefined()
    }
    expect(extSummaries.find((t) => t.name === 'search_marketplace')?.asks).toBe(false)
    expect(extSummaries.find((t) => t.name === 'list_extensions')?.asks).toBe(false)
    expect(extSummaries.find((t) => t.name === 'install_extension')?.asks).toBe(true)
    expect(extSummaries.find((t) => t.name === 'switch_extension')?.asks).toBe(true)
  })
})

// An agent that declares every MCP tool it is given gets the tools that act only when the user
// asks behind the gateway, which runs nothing else.
describe('an agent given the tiered list', () => {
  const HELD = [
    'find_settings',
    'open_settings',
    'change_settings',
    'list_routines',
    'create_routine',
    'list_mcp_servers',
    'add_mcp_server',
    'list_bots',
    'create_bot',
    'marketplace_publish',
  ]

  async function tieredOn(origin = 'user'): Promise<ArtifactService> {
    const ran = (name: string) => ({ content: [{ type: 'text', text: `ran ${name}` }] })
    const deps = {
      log: () => {},
      plan: {},
      suggest: { note: () => true },
      sessions: {
        info: (id: string) => ({ id, origin, startedBy: null, agentId: 'opencode' }),
      },
      memory: { service: { enabled: true } },
      market: { on: true },
      workflow: { library: { suggest: true }, isStep: () => false },
      genui: {},
      skills: { of: () => [] },
      settings: { call: async (_: unknown, name: string) => ran(name) },
      routines: { call: async (_: unknown, name: string) => ran(name) },
      mcp: { call: async (_: unknown, name: string) => ran(name) },
      bots: { call: async (_: unknown, name: string) => ran(name) },
    } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()
    return service
  }

  const listed = async (service: ArtifactService) =>
    (await answer<{ tools: Tool[] }>(service, 'tools/list', {}, 'tiered', true)).result!.tools

  const viaTiered = async (service: ArtifactService, args: unknown) =>
    (
      await answer<CallToolResult>(
        service,
        'tools/call',
        { name: GATEWAY_TOOL, arguments: args },
        'tiered',
        true,
      )
    ).result!

  it('lists every other tool, and a gateway that names the held ones', async () => {
    const service = await tieredOn()
    const tools = await listed(service)
    const names = tools.map((tool) => tool.name)
    for (const name of HELD) expect(names).not.toContain(name)
    // Not run unasked elsewhere, so not held back.
    expect(names).toContain('marketplace_convert')
    expect(names).toContain('create_artifact')
    expect(names).toContain('terminal_run')
    const gateway = tools.find((tool) => tool.name === GATEWAY_TOOL)!
    for (const name of HELD) expect(gateway.description).toContain(name)
    const all = service.toolSummaries().map((tool) => tool.name)
    expect(names.filter((name) => name !== GATEWAY_TOOL).length).toBeLessThan(all.length)
  })

  it('runs only the tools it holds back through the gateway', async () => {
    const service = await tieredOn()
    const ran = await viaTiered(service, { tool: 'create_routine', arguments: {} })
    expect(texts(ran)).toBe('ran create_routine')
    const described = await viaTiered(service, { tool: 'change_settings' })
    expect(texts(described)).toContain('Arguments of change_settings (JSON Schema): {')
    for (const tool of ['terminal_run', 'marketplace_convert', 'create_artifact']) {
      const refused = await viaTiered(service, { tool, arguments: {} })
      expect(refused.isError).toBe(true)
      expect(texts(refused)).toContain(`${tool} is in your function list: call it directly.`)
    }
    const unknown = await viaTiered(service, { tool: 'no_such_tool', arguments: {} })
    expect(unknown.isError).toBe(true)
    expect(texts(unknown)).toContain('no_such_tool is not a Kettu tool this session can use')
  })

  it('lets only a tiered entry run the gateway without the agent asking', async () => {
    const service = await tieredOn()
    const allowed = (listing: ToolListing) => {
      const [server] = service.servers('s1', '/repo', listing, true)
      return server?.type === 'http' ? (server.autoAllow ?? []) : []
    }
    expect(allowed('tiered')).toContain(GATEWAY_TOOL)
    expect(allowed('core')).not.toContain(GATEWAY_TOOL)
    expect(allowed('all')).not.toContain(GATEWAY_TOOL)
    // Everything the tiered gateway runs is run unasked when called directly too.
    for (const name of HELD) expect(allowed('all')).toContain(name)
  })

  it("keeps a Bot's own session's Bot tools listed", async () => {
    const service = await tieredOn('bot_main')
    const names = (await listed(service)).map((tool) => tool.name)
    expect(names).toContain('list_bots')
    expect(names).not.toContain('create_routine')
  })

  it('ends the topic of a held part with its tools and their arguments', async () => {
    const service = await tieredOn()
    const call = async (topic: string) =>
      texts(
        (
          await answer<CallToolResult>(
            service,
            'tools/call',
            { name: 'read_kettu_guide', arguments: { topic } },
            'tiered',
            true,
          )
        ).result!,
      )
    expect(await call('routines')).toContain('Arguments of create_routine (JSON Schema): {')
    expect(await call('artifacts')).not.toContain('Arguments of create_artifact')
    expect(await call('artifacts')).toContain('Artifacts are scoped to their project')
    expect(await call('sessions')).toContain('Artifacts are scoped to their project')
  })

  it('tells the agent where the held tools are', async () => {
    const service = await tieredOn()
    const [server] = service.servers('s1', '/repo', 'tiered', true)
    expect(server?.type === 'http' ? server.prompt : '').toContain(GATEWAY_TOOL)
    expect(service.guidePrompt(false, 'tiered')).toContain(GATEWAY_TOOL)
    expect(service.guidePrompt(false, 'all')).not.toContain(GATEWAY_TOOL)
  })
})

// agy drops the largest MCP tools past a budget of its own and cannot call a dropped one over ACP.
describe('an agent that drops tools past a budget of its own', () => {
  it('is listed the core tools and the gateway, within 16800 bytes, the gateway the smallest', async () => {
    const service = await everythingOn()
    const { result } = await answer<{ tools: Tool[] }>(service, 'tools/list', {}, true, true)
    const tools = result!.tools
    expect(tools.map((tool) => tool.name).sort()).toEqual([...CORE_TOOLS, GATEWAY_TOOL].sort())
    const size = (tool: Tool) => JSON.stringify(declared(tool)).length
    expect(tools.reduce((sum, tool) => sum + size(tool), 0)).toBeLessThanOrEqual(16800)
    const gateway = tools.find((tool) => tool.name === GATEWAY_TOOL)!
    for (const tool of tools) {
      if (tool !== gateway) expect(size(gateway)).toBeLessThan(size(tool))
    }
  })

  it('declares workflow step tools directly for step sessions on gateway agents within 16800 bytes', async () => {
    const deps = {
      log: () => {},
      plan: {},
      suggest: { note: () => true },
      sessions: {
        info: (id: string) => ({ id, origin: 'task', startedBy: null, agentId: 'antigravity' }),
      },
      memory: { service: { enabled: true } },
      market: { on: true },
      computer: { call: () => Promise.reject(new Error('not in this test')) },
      workflow: { library: { suggest: true }, isStep: () => true },
      genui: {},
      fileAccess: {},
      skills: { of: () => [] },
    } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()
    const { result } = await answer<{ tools: Tool[] }>(service, 'tools/list', {}, true, false)
    const tools = result!.tools
    const names = tools.map((tool) => tool.name)
    for (const name of STEP_CORE_TOOLS) expect(names).toContain(name)
    expect(names).toContain(GATEWAY_TOOL)
    expect(names).not.toContain('list_workflows')
    expect(names).not.toContain('suggest_workflow')
    const size = (tool: Tool) => JSON.stringify(declared(tool)).length
    expect(tools.reduce((sum, tool) => sum + size(tool), 0)).toBeLessThanOrEqual(16800)
    const gateway = tools.find((tool) => tool.name === GATEWAY_TOOL)!
    for (const tool of tools) {
      if (tool !== gateway) expect(size(gateway)).toBeLessThan(size(tool))
    }
  })

  it("leaves every other agent's list as it is", async () => {
    const service = await everythingOn()
    const { result } = await answer<{ tools: Tool[] }>(service, 'tools/list', {}, false, true)
    const names = result!.tools.map((tool) => tool.name)
    expect(names).not.toContain(GATEWAY_TOOL)
    expect(names).toEqual(service.toolSummaries().map((tool) => tool.name))
  })

  it("runs only a tool of the session's full list", async () => {
    const service = await everythingOn()
    // A step's own tool, which a session outside a workflow step is not given.
    for (const tool of ['report_step', 'no_such_tool', GATEWAY_TOOL]) {
      const result = await viaGateway(service, { tool, arguments: {} })
      expect(result.isError).toBe(true)
      expect(texts(result)).toContain(`${tool} is not a Kettu tool this session can use`)
    }
    const odd = await viaGateway(service, { tool: 'list_agents', arguments: [] })
    expect(odd.isError).toBe(true)
  })

  it('describes a tool without running it when the call has no arguments', async () => {
    // Memory has no store here, so running a memory tool would fail.
    const service = await everythingOn()
    const result = await viaGateway(service, { tool: 'forget_memory' })
    expect(result.isError).toBeUndefined()
    expect(texts(result)).toContain('Arguments of forget_memory (JSON Schema): {')
  })

  it("runs a tool as a direct call does, and a topic lists its part's tools with their arguments", async () => {
    const service = await everythingOn()
    const result = await viaGateway(service, {
      tool: 'read_kettu_guide',
      arguments: { topic: 'devices' },
    })
    expect(result.isError).toBeUndefined()
    expect(texts(result)).toContain('### device_tap')
    expect(texts(result)).toContain('Arguments of device_tap (JSON Schema): {')
    // The harness may drop a core tool too, so the topic gives its arguments as well.
    const artifacts = await viaGateway(service, {
      tool: 'read_kettu_guide',
      arguments: { topic: 'artifacts' },
    })
    expect(texts(artifacts)).toContain('Arguments of create_artifact (JSON Schema): {')
    expect(texts(artifacts)).not.toContain(`### ${GATEWAY_TOOL}`)

    const direct = await rpc<CallToolResult>(service, 'tools/call', {
      name: 'read_kettu_guide',
      arguments: { topic: 'devices' },
    })
    expect(texts(direct)).not.toContain(GATEWAY_TOOL)
  })

  it('adds the arguments to a call that failed', async () => {
    const service = await everythingOn()
    const result = await viaGateway(service, {
      tool: 'read_kettu_guide',
      arguments: { topic: 'nope' },
    })
    expect(result.isError).toBe(true)
    expect(texts(result)).toContain('Arguments of read_kettu_guide (JSON Schema)')
  })

  it('is no tool for a session given the full list', async () => {
    const service = await everythingOn()
    const body = await answer(service, 'tools/call', {
      name: GATEWAY_TOOL,
      arguments: { tool: 'list_agents', arguments: {} },
    })
    expect(body.error?.message).toContain(`Unknown tool ${GATEWAY_TOOL}`)
  })
})

describe("a plugin's tools", () => {
  const tool: Tool = {
    name: 'acme__lookup',
    description: 'Looks a word up.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
  }
  const calls: unknown[] = []
  const plugins = {
    listed: () => [tool],
    has: (name: string) => name === tool.name,
    argumentsWrong: (_name: string, input: unknown) =>
      Object.keys(input as object).some((key) => key !== 'query'),
    call: (name: string, input: unknown): CallToolResult => {
      calls.push([name, input])
      if ((input as { query?: string }).query === 'boom') {
        return {
          content: [{ type: 'text', text: 'lookup failed: the script broke' }],
          isError: true,
        }
      }
      if (Object.keys(input as object).some((key) => key !== 'query')) {
        return { content: [{ type: 'text', text: 'Unknown argument "word".' }], isError: true }
      }
      return { content: [{ type: 'text', text: 'found' }] }
    },
  } as unknown as PluginTools

  async function withPlugins(): Promise<ArtifactService> {
    const deps = {
      log: () => {},
      plan: {},
      sessions: {},
      plugins,
    } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()
    return service
  }

  it('are listed in their own group, asked about, and never allowed without asking', async () => {
    const service = await withPlugins()
    expect(service.toolSummaries().find((entry) => entry.name === tool.name)).toMatchObject({
      group: 'plugins',
    })
    for (const server of service.servers('s1', '/repo')) {
      expect(server.type === 'stdio' ? [] : (server.autoAllow ?? [])).not.toContain(tool.name)
      expect(server.type === 'stdio' ? [] : (server.autoModeAllow ?? [])).not.toContain(tool.name)
    }
    const { tools } = await rpc<{ tools: Tool[] }>(service, 'tools/list', {})
    expect(tools.map((entry) => entry.name)).toContain(tool.name)
  })

  it('run as a direct call does, and an error of the script is an error result', async () => {
    const service = await withPlugins()
    const ok = await rpc<CallToolResult>(service, 'tools/call', {
      name: tool.name,
      arguments: { query: 'clock' },
    })
    expect(texts(ok)).toBe('found')
    const failed = await rpc<CallToolResult>(service, 'tools/call', {
      name: tool.name,
      arguments: { query: 'boom' },
    })
    expect(failed.isError).toBe(true)
    expect(texts(failed)).toContain('the script broke')
  })

  it('reach an agent given the short list through the gateway, which describes them first', async () => {
    const service = await withPlugins()
    const { result } = await answer<{ tools: Tool[] }>(service, 'tools/list', {}, true)
    expect(result!.tools.map((entry) => entry.name)).not.toContain(tool.name)
    const described = await viaGateway(service, { tool: tool.name })
    expect(texts(described)).toContain(`Arguments of ${tool.name} (JSON Schema): {`)
    const ran = await viaGateway(service, { tool: tool.name, arguments: { query: 'clock' } })
    expect(texts(ran)).toBe('found')
  })

  it('come back through the gateway with their arguments only when the call was wrong', async () => {
    const service = await withPlugins()
    const broke = await viaGateway(service, { tool: tool.name, arguments: { query: 'boom' } })
    expect(broke.isError).toBe(true)
    expect(texts(broke)).toBe('lookup failed: the script broke')
    const wrong = await viaGateway(service, { tool: tool.name, arguments: { word: 'clock' } })
    expect(wrong.isError).toBe(true)
    expect(texts(wrong)).toContain(`Arguments of ${tool.name} (JSON Schema): {`)
    const describedWithNulls = await viaGateway(service, {
      tool: tool.name,
      server: null,
      arguments: null,
    })
    expect(describedWithNulls.isError).toBeUndefined()
    expect(texts(describedWithNulls)).toContain(`Arguments of ${tool.name} (JSON Schema): {`)
  })

  it('pushes notifications/tools/list_changed to live MCP sessions and isolates sessions per grant', async () => {
    const listedTools: Tool[] = []
    const dynamicPlugins = {
      listed: () => [...listedTools],
      has: (name: string) => listedTools.some((entry) => entry.name === name),
      argumentsWrong: () => false,
      call: () => ({ content: [{ type: 'text', text: 'ok' }] }),
    } as unknown as PluginTools
    const deps = {
      log: () => {},
      appVersion: '0.1.36',
      plan: {},
      sessions: {},
      plugins: dynamicPlugins,
    } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()

    const [s1Server] = service.servers('s1', '/repo')
    const [s2Server] = service.servers('s2', '/repo')
    if (!s1Server || s1Server.type !== 'http' || !s2Server || s2Server.type !== 'http') {
      throw new Error('Expected HTTP servers')
    }
    const headersOf = (srv: typeof s1Server) =>
      Object.fromEntries(srv.headers.map((header) => [header.name, header.value]))

    // Session 1 connects with a full Streamable HTTP client (which opens the GET SSE stream).
    const notifications: number[] = []
    const client = new Client({ name: 'test-client', version: '1' })
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      notifications.push(Date.now())
    })
    const transport = new StreamableHTTPClientTransport(new URL(s1Server.url), {
      requestInit: { headers: headersOf(s1Server) },
    })
    await client.connect(transport)
    try {
      expect(client.getServerCapabilities()?.tools).toMatchObject({ listChanged: true })
      const before = await client.listTools()
      expect(before.tools.map((entry) => entry.name)).not.toContain(tool.name)

      // Session 2 initializes without opening a GET SSE stream: notifyToolsChanged must still
      // succeed without throwing or disrupting session 1.
      const initRes = await fetch(s2Server.url, {
        method: 'POST',
        headers: {
          ...headersOf(s2Server),
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INITIALIZE }),
      })
      expect(initRes.status).toBe(200)
      const s2McpId = initRes.headers.get('mcp-session-id')
      expect(s2McpId).toBeTruthy()

      // A different grant token must not reach session 2's MCP session id.
      const crossGrant = await fetch(s1Server.url, {
        method: 'POST',
        headers: {
          ...headersOf(s1Server),
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Mcp-Session-Id': s2McpId!,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      })
      expect(crossGrant.status).toBe(404)

      // Add a plugin tool and notify live sessions.
      listedTools.push(tool)
      await service.notifyToolsChanged()
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 10_000
        const check = () => {
          if (notifications.length >= 1) return resolve()
          if (Date.now() > deadline) return reject(new Error('Did not receive tools/list_changed'))
          setTimeout(check, 10)
        }
        check()
      })
      const after = await client.listTools()
      expect(after.tools.map((entry) => entry.name)).toContain(tool.name)

      // Revoking session 2 tears down its stateful MCP session.
      service.revoke('s2')
      const afterRevoke = await fetch(s2Server.url, {
        method: 'POST',
        headers: {
          ...headersOf(s2Server),
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Mcp-Session-Id': s2McpId!,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
      })
      expect(afterRevoke.status).toBe(401)

      // Async DELETE cleanup with the recently revoked token succeeds idempotently with 204 (#5536),
      // while GET/POST with the revoked token and DELETE with an unknown bearer token return 401.
      const getAfterRevoke = await fetch(s2Server.url, {
        method: 'GET',
        headers: {
          ...headersOf(s2Server),
          Accept: 'text/event-stream',
          'Mcp-Session-Id': s2McpId!,
        },
      })
      expect(getAfterRevoke.status).toBe(401)

      const deleteAfterRevoke = await fetch(s2Server.url, {
        method: 'DELETE',
        headers: {
          ...headersOf(s2Server),
          'Mcp-Session-Id': s2McpId!,
        },
      })
      expect(deleteAfterRevoke.status).toBe(204)

      const deleteUnknown = await fetch(s2Server.url, {
        method: 'DELETE',
        headers: {
          Authorization: 'Bearer unknown-token-000000',
          'Mcp-Session-Id': s2McpId!,
        },
      })
      expect(deleteUnknown.status).toBe(401)
    } finally {
      await client.close()
    }
  })
})

describe("a terminal's bridge", () => {
  const KEY = 'terminal-key-0123456789'

  async function terminalService(caller: (agent: string | null, cwd: string) => unknown) {
    const upgrades: string[] = []
    const deps = {
      log: () => {},
      plan: {},
      sessions: {},
      router: {
        handle: () => {},
        upgrade: (
          socket: import('node:stream').Duplex,
          _head: Buffer,
          _caller: unknown,
          name: string,
        ) => {
          upgrades.push(name)
          socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n')
        },
        upgradeEmpty: (socket: import('node:stream').Duplex, _head: Buffer, name: string) => {
          upgrades.push(`empty:${name}`)
          socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n')
        },
        forget: () => {},
        tools: async () => [],
        call: async () => ({ content: [] }),
      },
      terminal: { key: () => KEY, caller },
    } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()
    return { service, upgrades }
  }

  async function connect(
    service: ArtifactService,
    headers: Record<string, string>,
  ): Promise<string> {
    const net = await import('node:net')
    const port = service.listeningPort!
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1')
      let answer = ''
      socket.on('data', (chunk) => (answer += chunk.toString()))
      socket.on('end', () => resolve(answer.split('\r\n')[0] ?? ''))
      socket.on('error', reject)
      const lines = Object.entries({
        Host: `127.0.0.1:${port}`,
        Connection: 'Upgrade',
        Upgrade: 'kettu-mcp',
        ...headers,
      }).map(([name, value]) => `${name}: ${value}`)
      socket.write(`GET /bridge/github HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`)
    })
  }

  it('is refused without the key of the connect file', async () => {
    const { service, upgrades } = await terminalService(() => null)
    expect(await connect(service, { 'Kettu-Agent': 'claude-code' })).toContain('401')
    expect(await connect(service, { Authorization: 'Bearer wrong-key-000000' })).toContain('401')
    expect(upgrades).toEqual([])
  })

  it("never reaches Kettu's own tools with that key", async () => {
    const { service } = await terminalService(() => null)
    const answer = await fetch(service.url!, {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(answer.status).toBe(401)
  })

  it("answers with no tools inside Kettu's sessions and while the takeover is off", async () => {
    const caller = { key: 'k', sessionId: null, folder: '/', servers: new Set(['github']) }
    const { service, upgrades } = await terminalService((agent) =>
      agent === 'claude-code' ? caller : null,
    )
    const auth = { Authorization: `Bearer ${KEY}`, 'Kettu-Cwd': '%2Frepo' }
    expect(await connect(service, { ...auth, 'Kettu-Agent': 'claude-code' })).toContain('101')
    expect(
      await connect(service, { ...auth, 'Kettu-Agent': 'claude-code', 'Kettu-Session': '1' }),
    ).toContain('101')
    expect(await connect(service, { ...auth, 'Kettu-Agent': 'codex' })).toContain('101')
    expect(upgrades).toEqual(['github', 'empty:github', 'empty:github'])
  })
})

describe('per-grant built-in plan and hidden-marker suggestions (#3185)', () => {
  it('hides set_plan and PLAN_PROMPT per-grant for gateway and non-gateway sessions while keeping toolSummaries intact', async () => {
    const service = await everythingOn()
    for (const gateway of ['all', 'core'] as const) {
      const { result } = await answer<{ tools: Tool[] }>(
        service,
        'tools/list',
        {},
        gateway,
        'marker',
        false,
      )
      const names = result!.tools.map((tool) => tool.name)
      expect(names).not.toContain(PLAN_TOOL)
      expect(names).not.toContain(SUGGEST_TOOL)

      const init = await answer<{ instructions?: string }>(
        service,
        'initialize',
        INITIALIZE,
        gateway,
        'marker',
        false,
      )
      expect(init.result!.instructions).not.toContain(`Plan: ${PLAN_TOOL}`)

      const [server] = service.servers('s1', '/repo', gateway, 'marker', false)
      expect(server?.type).toBe('http')
      if (server?.type === 'http') {
        expect(server.prompt).not.toContain(PLAN_PROMPT)
        expect(server.prompt).not.toContain(SUGGEST_PROMPT)
        expect(server.prompt).toContain(SUGGEST_MARKER_PROMPT)
        expect(server.autoAllow).not.toContain(PLAN_TOOL)
        expect(server.autoAllow).not.toContain(SUGGEST_TOOL)
      }

      const guide = service.guidePrompt(false, gateway, 'marker', false)
      expect(guide).not.toContain(PLAN_PROMPT)
      expect(guide).not.toContain(SUGGEST_PROMPT)
      expect(guide).toContain(SUGGEST_MARKER_PROMPT)
    }

    // Gateway rejects set_plan and suggest_next_message lookups and omits them from topic tools.
    const gatedPlan = await answer<CallToolResult>(
      service,
      'tools/call',
      { name: GATEWAY_TOOL, arguments: { tool: PLAN_TOOL } },
      true,
      'marker',
      false,
    )
    expect(gatedPlan.result?.isError).toBe(true)

    const sessionsGuide = await answer<CallToolResult>(
      service,
      'tools/call',
      { name: 'read_kettu_guide', arguments: { topic: 'sessions' } },
      true,
      'marker',
      false,
    )
    expect(texts(sessionsGuide.result!)).not.toContain(`### ${PLAN_TOOL}`)
    expect(texts(sessionsGuide.result!)).not.toContain(`### ${SUGGEST_TOOL}`)

    // Marketplace tool summary list (where grant is omitted) still lists both tools.
    const summaryNames = service.toolSummaries().map((tool) => tool.name)
    expect(summaryNames).toContain(PLAN_TOOL)
    expect(summaryNames).toContain(SUGGEST_TOOL)
  })

  it('keeps set_plan and PLAN_PROMPT when plan is enabled and switches between marker, tool, and none', async () => {
    const service = await everythingOn()
    const legacy = await answer<{ tools: Tool[] }>(service, 'tools/list', {}, true, 'tool', true)
    const legacyNames = legacy.result!.tools.map((tool) => tool.name)
    expect(legacyNames).toContain(PLAN_TOOL)
    expect(legacyNames).toContain(SUGGEST_TOOL)

    const legacyGuide = service.guidePrompt(false, 'core', 'tool', true)
    expect(legacyGuide).toContain(PLAN_PROMPT)
    expect(legacyGuide).toContain(SUGGEST_PROMPT)
    expect(legacyGuide).not.toContain(SUGGEST_MARKER_PROMPT)

    const offGuide = service.guidePrompt(false, 'core', 'none', false)
    expect(offGuide).not.toContain(PLAN_PROMPT)
    expect(offGuide).not.toContain(SUGGEST_PROMPT)
    expect(offGuide).not.toContain(SUGGEST_MARKER_PROMPT)
  })
})

describe('structuredContent text fallback through call_kettu_tool', () => {
  it('appends serialized structuredContent text when a gated server returns empty content', async () => {
    const gatedTool: Tool = {
      name: 'lookup_item',
      description: 'Looks up an item.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    }
    const serverRecord = {
      id: 'srv-1',
      name: 'ext',
      title: 'External',
      on: true,
      agents: 'all' as const,
      spec: {
        type: 'http' as const,
        url: 'http://127.0.0.1:9999',
        transport: 'streamable-http' as const,
        headers: [],
      },
    }
    const deps = {
      log: () => {},
      plan: {},
      sessions: {},
      libraryServer: (id: string) => (id === 'srv-1' ? serverRecord : undefined),
      router: {
        handle: () => {},
        upgrade: () => {},
        upgradeEmpty: () => {},
        forget: () => {},
        tools: async () => [gatedTool],
        call: async (_server: unknown, _caller: unknown, _name: string, args: { id?: string }) =>
          args.id === 'empty'
            ? { content: [], structuredContent: { id: 'item-99', status: 'ok' } }
            : {
                content: [{ type: 'text', text: 'already has text' }],
                structuredContent: { id: 'item-100', status: 'ok' },
              },
      },
    } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()

    const [server] = service.servers('s1', '/repo', 'core', false, true)
    service.routerAccess('s1', '/repo', null)!.gate(['srv-1'])
    if (!server || server.type !== 'http') throw new Error('Expected HTTP server')
    const call = async (args: Record<string, unknown>) => {
      const response = await fetch(server.url, {
        method: 'POST',
        headers: {
          ...Object.fromEntries(server.headers.map((header) => [header.name, header.value])),
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: GATEWAY_TOOL, arguments: args },
        }),
      })
      return ((await response.json()) as { result: CallToolResult }).result
    }

    const fallback = await call({ server: 'ext', tool: 'lookup_item', arguments: { id: 'empty' } })
    expect(fallback.isError).toBeUndefined()
    expect(texts(fallback)).toBe('{"id":"item-99","status":"ok"}')
    expect(fallback.structuredContent).toEqual({ id: 'item-99', status: 'ok' })

    const preserved = await call({ server: 'ext', tool: 'lookup_item', arguments: { id: 'text' } })
    expect(preserved.isError).toBeUndefined()
    expect(texts(preserved)).toBe('already has text')
    expect(preserved.structuredContent).toEqual({ id: 'item-100', status: 'ok' })
  })
})

describe('MCP tool exposure by session role', () => {
  it('crops SESSION_TOOLS and BOT_TOOLS cleanly for normal, bot_main, and derived child sessions', async () => {
    const infoById: Record<
      string,
      {
        origin: 'user' | 'bot_main' | 'bot_work'
        startedBy: string | null
        parentId?: string | null
        worktreePath?: string
      }
    > = {
      'user-top': { origin: 'user', startedBy: null },
      'bot-main': { origin: 'bot_main', startedBy: null },
      'bot-work-wt': { origin: 'bot_work', startedBy: null, worktreePath: '/tmp/wt-1' },
      'bot-work-inplace': { origin: 'bot_work', startedBy: null },
      'derived-child': { origin: 'user', startedBy: 'user-top', parentId: 'user-top' },
      'manual-child': { origin: 'user', startedBy: null, parentId: 'user-top' },
      'remote-derived': { origin: 'user', startedBy: 'remote:host-b:parent-1', parentId: null },
    }
    const deps = {
      log: () => {},
      appVersion: '0.0.0-test',
      store: { list: async () => [] },
      types: { list: async () => [], get: async () => null },
      templates: { list: () => [] },
      sessionTitle: () => 'Session',
      runningTurn: () => false,
      sessionOf: () => null,
      subagentCall: () => false,
      plan: { set: async () => {} },
      report: { add: async () => ({ id: 'r1' }) },
      sessions: {
        info: (id: string) => {
          const role = infoById[id]
          if (!role) return null
          return {
            id,
            title: id,
            agentId: 'claude-code',
            projectPath: '/repo',
            status: 'ready',
            updatedAt: 1,
            parentId: role.parentId ?? null,
            startedBy: role.startedBy,
            archived: false,
            origin: role.origin,
            ...(role.worktreePath ? { worktreePath: role.worktreePath } : {}),
          }
        },
      },
      bots: {
        call: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      },
    } as unknown as ArtifactServiceDeps

    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()

    const listAndCall = async (sessionId: string) => {
      const [server] = service.servers(sessionId, '/repo', 'all')
      if (!server || server.type !== 'http') throw new Error('Expected HTTP server')
      const post = async (method: string, params: Record<string, unknown> = {}) => {
        const res = await fetch(server.url, {
          method: 'POST',
          headers: {
            ...Object.fromEntries(server.headers.map((h) => [h.name, h.value])),
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
        return (await res.json()) as { result: { tools?: Tool[] } & CallToolResult }
      }
      const listed = (await post('tools/list')).result.tools?.map((tool) => tool.name) ?? []
      return { listed, call: (name: string) => post('tools/call', { name, arguments: {} }) }
    }

    // 普通顶层会话：完整 SESSION_TOOLS + 交接/管理类 BOT 工具，严禁 Bot 专属派活工具
    const userTop = await listAndCall('user-top')
    expect(userTop.listed).toContain('list_targets')
    expect(userTop.listed).toContain('start_session')
    expect(userTop.listed).toContain('unarchive_session')
    expect(userTop.listed).toContain('mark_session_read')
    expect(userTop.listed).toContain('switch_session_agent')
    expect(userTop.listed).toContain('handoff_to_bot')
    expect(userTop.listed).toContain('list_bots')
    expect(userTop.listed).toContain('get_bot')
    expect(userTop.listed).toContain('list_bot_channel_targets')
    expect(userTop.listed).toContain('send_bot_channel_message')
    expect(userTop.listed).not.toContain('read_bot_work')
    expect(userTop.listed).not.toContain('request_bot_target_access')
    expect(userTop.listed).not.toContain('report_delivery')
    expect(userTop.listed).not.toContain('answer_work_request')
    expect(userTop.listed).not.toContain('escalate_work_request')
    expect(userTop.listed).not.toContain('open_bot_chat')
    const denied = await userTop.call('read_bot_work')
    expect(denied.result.isError).toBe(true)
    expect(denied.result.structuredContent).toMatchObject({ code: 'not_allowed' })

    // Bot main chat: unified SESSION_TOOLS plus Bot management and 1-hop peer handoff tools.
    const botMain = await listAndCall('bot-main')
    expect(botMain.listed).toContain('list_targets')
    expect(botMain.listed).toContain('start_session')
    expect(botMain.listed).toContain('unarchive_session')
    expect(botMain.listed).toContain('mark_session_read')
    expect(botMain.listed).toContain('switch_session_agent')
    expect(botMain.listed).toContain('read_bot_work')
    expect(botMain.listed).toContain('answer_work_request')
    expect(botMain.listed).toContain('escalate_work_request')
    expect(botMain.listed).toContain('list_bots')
    expect(botMain.listed).toContain('get_bot')
    expect(botMain.listed).toContain('request_bot_target_access')
    expect(botMain.listed).toContain('handoff_to_bot')
    expect(botMain.listed).toContain('create_bot')
    expect(botMain.listed).toContain('open_bot_chat')
    expect(botMain.listed).toContain('list_bot_channel_targets')
    expect(botMain.listed).toContain('send_bot_channel_message')
    expect(botMain.listed).not.toContain('report_delivery')

    // Bot work sessions: report_delivery is exposed only when the session owns an active worktree (#6622).
    const botWorkWt = await listAndCall('bot-work-wt')
    expect(botWorkWt.listed).toContain('report_delivery')
    expect(botWorkWt.listed).not.toContain('list_bot_channel_targets')
    expect(botWorkWt.listed).not.toContain('send_bot_channel_message')
    const deniedPushWork = await botWorkWt.call('send_bot_channel_message')
    expect(deniedPushWork.result.isError).toBe(true)
    expect(deniedPushWork.result.structuredContent).toMatchObject({ code: 'not_allowed' })
    const botWorkInPlace = await listAndCall('bot-work-inplace')
    expect(botWorkInPlace.listed).not.toContain('report_delivery')
    const deniedDelivery = await botWorkInPlace.call('report_delivery')
    expect(deniedDelivery.result.isError).toBe(true)
    expect(deniedDelivery.result.structuredContent).toMatchObject({
      code: 'not_allowed',
      message:
        'This work does not change code in a worktree of its own, so it has nothing to deliver.',
    })

    // Derived child user session (leaf): self-management + target/agent lookup + detached-only
    // start_session (#7787) + create_bot only (#5226); coordination tools stay hidden.
    const child = await listAndCall('derived-child')
    expect(child.listed).toContain('get_session')
    expect(child.listed).toContain('read_session_history')
    expect(child.listed).toContain('rename_session')
    expect(child.listed).toContain('archive_session')
    expect(child.listed).toContain('list_targets')
    expect(child.listed).toContain('list_agents')
    expect(child.listed).toContain('start_session')
    expect(child.listed).toContain('create_bot')
    expect(child.listed).not.toContain('send_message')
    expect(child.listed).not.toContain('switch_session_agent')
    expect(child.listed).not.toContain('stop_session')
    expect(child.listed).not.toContain('archive_completed_subsessions')
    expect(child.listed).not.toContain('unarchive_session')
    expect(child.listed).not.toContain('mark_session_read')
    expect(child.listed).not.toContain('list_bots')
    expect(child.listed).not.toContain('get_bot')
    expect(child.listed).not.toContain('answer_work_request')
    expect(child.listed).not.toContain('escalate_work_request')
    expect(child.listed).not.toContain('handoff_to_bot')
    expect(child.listed).not.toContain('update_bot')
    expect(child.listed).not.toContain('delete_bot')
    expect(child.listed).not.toContain('open_bot_chat')
    expect(child.listed).not.toContain('list_bot_channel_targets')
    expect(child.listed).not.toContain('send_bot_channel_message')
    expect((await child.call('create_bot')).result.isError).toBeUndefined()
    for (const blocked of [
      'update_bot',
      'delete_bot',
      'handoff_to_bot',
      'list_bot_channel_targets',
      'send_bot_channel_message',
    ]) {
      const res = await child.call(blocked)
      expect(res.result.isError).toBe(true)
      expect(res.result.structuredContent).toMatchObject({ code: 'not_allowed' })
    }

    // Manual child sub-session & remote-started derived session share the same create_bot-only Bot boundary.
    for (const id of ['manual-child', 'remote-derived'] as const) {
      const sub = await listAndCall(id)
      expect(sub.listed).toContain('create_bot')
      expect(sub.listed).not.toContain('list_bots')
      expect(sub.listed).not.toContain('get_bot')
      expect(sub.listed).not.toContain('update_bot')
      expect(sub.listed).not.toContain('delete_bot')
      expect(sub.listed).not.toContain('handoff_to_bot')
      expect(sub.listed).not.toContain('open_bot_chat')
      expect(sub.listed).not.toContain('list_bot_channel_targets')
      expect(sub.listed).not.toContain('send_bot_channel_message')
      expect((await sub.call('create_bot')).result.isError).toBeUndefined()
      const deniedUpdate = await sub.call('update_bot')
      expect(deniedUpdate.result.isError).toBe(true)
      expect(deniedUpdate.result.structuredContent).toMatchObject({ code: 'not_allowed' })
    }

    // External HTTP MCP clients must never see or call proactive Bot channel tools (#7500).
    const externalNames = service.externalTools().map((tool) => tool.name)
    expect(externalNames).not.toContain('list_bot_channel_targets')
    expect(externalNames).not.toContain('send_bot_channel_message')
  })

  it('lists start_session, list_targets, and list_agents for top-level Codex scratch sessions and explains omissions for derived/routine roles', async () => {
    const infoById: Record<
      string,
      {
        origin: 'user' | 'routine' | 'task'
        startedBy: string | null
        scratch?: boolean
        routineAllowSubsessions?: boolean
      }
    > = {
      'codex-scratch': { origin: 'user', startedBy: null, scratch: true },
      'codex-derived': { origin: 'user', startedBy: 'parent-1', scratch: true },
      'codex-task-derived': { origin: 'task', startedBy: 'parent-1' },
      'codex-routine': { origin: 'routine', startedBy: null, routineAllowSubsessions: false },
    }
    const deps = {
      log: () => {},
      appVersion: '0.1.65',
      store: { list: async () => [], get: async () => null },
      templates: { list: () => [] },
      sessionTitle: () => 'Session',
      runningTurn: () => false,
      sessionOf: () => null,
      subagentCall: () => false,
      plan: { set: async () => {} },
      report: { add: async () => ({ id: 'r1' }) },
      sessions: {
        info: (id: string) => {
          const role = infoById[id]
          if (!role) return null
          return {
            id,
            title: id,
            agentId: 'codex',
            projectPath: '/scratch/session',
            scratch: role.scratch,
            status: 'ready',
            updatedAt: 1,
            createdAt: 1,
            parentId: null,
            startedBy: role.startedBy,
            archived: false,
            origin: role.origin,
            ...(role.routineAllowSubsessions !== undefined
              ? { routineAllowSubsessions: role.routineAllowSubsessions }
              : {}),
          }
        },
      },
      router: {
        tools: async () => [],
        call: async () => ({ content: [] }),
        forget: () => {},
        handle: async () => {},
        upgrade: () => {},
        upgradeEmpty: () => {},
      },
      libraryServer: () => ({ id: 'srv-1', name: 'extra' }),
    } as unknown as ArtifactServiceDeps

    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()

    const inspectSession = async (sessionId: string, listing: 'all' | 'core' = 'all') => {
      const [server] = service.servers(sessionId, '/scratch/session', listing, false, true, true)
      if (!server || server.type !== 'http') throw new Error('Expected HTTP server')
      if (listing === 'core') {
        service.routerAccess(sessionId, '/scratch/session', null)?.gate(['srv-1'])
      }
      const post = async (method: string, params: Record<string, unknown> = {}) => {
        const res = await fetch(server.url, {
          method: 'POST',
          headers: {
            ...Object.fromEntries(server.headers.map((h) => [h.name, h.value])),
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
        return (await res.json()) as {
          result: { instructions?: string; tools?: Tool[] } & CallToolResult
        }
      }
      const init = await post('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'codex', version: '0.166.0' },
      })
      const listed = (await post('tools/list')).result.tools?.map((tool) => tool.name) ?? []
      return {
        instructions: init.result.instructions ?? '',
        listed,
        call: (name: string, args: Record<string, unknown>) =>
          post('tools/call', { name, arguments: args }),
      }
    }

    // 1. Top-level Codex scratch session exposes all dispatch and inspection session tools.
    const top = await inspectSession('codex-scratch', 'all')
    expect(top.listed).toEqual(
      expect.arrayContaining([
        'start_session',
        'list_targets',
        'list_agents',
        'get_session',
        'read_session_history',
        'list_sessions',
        'archive_session',
        'archive_completed_subsessions',
      ]),
    )
    expect(top.instructions).not.toContain('Session scope:')

    // 2. Derived user leaf session exposes detached-only start_session + target/agent discovery,
    //    omits coordination tools, and explains depth-1 + detach: true rules in instructions & guide.
    const derived = await inspectSession('codex-derived', 'all')
    expect(derived.listed).toEqual(
      expect.arrayContaining([
        'get_session',
        'read_session_history',
        'list_sessions',
        'archive_session',
        'list_targets',
        'list_agents',
        'start_session',
      ]),
    )
    expect(derived.listed).not.toContain('send_message')
    expect(derived.listed).not.toContain('switch_session_agent')
    expect(derived.listed).not.toContain('stop_session')
    expect(derived.listed).not.toContain('archive_completed_subsessions')
    expect(derived.listed).not.toContain('unarchive_session')
    expect(derived.listed).not.toContain('mark_session_read')
    expect(derived.instructions).toContain('Session scope:')
    expect(derived.instructions).toContain('start_session')
    expect(derived.instructions).toContain('detach: true')
    const derivedGuide = await derived.call('read_kettu_guide', { topic: 'sessions' })
    const derivedGuideText =
      derivedGuide.result.content[0]?.type === 'text' ? derivedGuide.result.content[0].text : ''
    expect(derivedGuideText).toContain('Session scope:')
    expect(derivedGuideText).toContain('max nesting depth is 1')
    expect(derivedGuideText).toContain('detach: true')

    // 2b. Non-user derived leaf session (e.g. task) keeps start_session/list_targets/list_agents hidden.
    const derivedTask = await inspectSession('codex-task-derived', 'all')
    expect(derivedTask.listed).not.toContain('start_session')
    expect(derivedTask.listed).not.toContain('list_targets')
    expect(derivedTask.listed).not.toContain('list_agents')
    expect(derivedTask.instructions).toContain('Session scope:')
    expect(derivedTask.instructions).toContain('list_targets')

    // 3. Routine without allowSubsessions exposes list_targets/list_agents and explains start_session omission.
    const routine = await inspectSession('codex-routine', 'all')
    expect(routine.listed).toContain('list_targets')
    expect(routine.listed).toContain('list_agents')
    expect(routine.listed).not.toContain('start_session')
    expect(routine.instructions).toContain('Allow sub-sessions')
    const routineGuide = await routine.call('read_kettu_guide', { topic: 'sessions' })
    const routineGuideText =
      routineGuide.result.content[0]?.type === 'text' ? routineGuide.result.content[0].text : ''
    expect(routineGuideText).toContain('Allow sub-sessions')

    // 4. Gateway find_tools explains why omitted session tools were not found instead of a bare miss.
    const derivedCore = await inspectSession('codex-derived', 'core')
    const findSend = await derivedCore.call('find_tools', { query: 'send_message' })
    const findSendText =
      findSend.result.content[0]?.type === 'text' ? findSend.result.content[0].text : ''
    expect(findSendText).toContain('Session scope:')
    expect(findSendText).toContain('detach: true')
    const derivedTaskCore = await inspectSession('codex-task-derived', 'core')
    const findTargets = await derivedTaskCore.call('find_tools', { query: 'list_targets' })
    const findTargetsText =
      findTargets.result.content[0]?.type === 'text' ? findTargets.result.content[0].text : ''
    expect(findTargetsText).toContain('Session scope:')
    expect(findTargetsText).toContain('list_targets')
  })
})

describe('workflow report_step MCP deadline, AbortSignal propagation, and session close safety (#4362)', () => {
  it('enforces server-side deadline for hung report_step, propagates HTTP disconnect AbortSignal, and logs sanitized diagnostics', async () => {
    const logs: { level: string; message: string }[] = []
    let capturedTimeoutMs: number | undefined
    let capturedFirstSignal: AbortSignal | undefined
    let reportStartedResolve: ((signal: AbortSignal | undefined) => void) | null = null
    let reportStarted: Promise<AbortSignal | undefined> = Promise.resolve(undefined)
    const nextReportStarted = () => {
      reportStarted = new Promise<AbortSignal | undefined>((resolve) => {
        reportStartedResolve = resolve
      })
    }
    const deps = {
      log: (level: string, message: string) => {
        logs.push({ level, message })
      },
      appVersion: '0.0.0-test',
      store: { list: async () => [] },
      types: { list: async () => [], get: async () => null },
      templates: { list: () => [] },
      sessionTitle: () => 'Step session',
      runningTurn: () => false,
      sessionOf: () => null,
      subagentCall: () => false,
      plan: { set: async () => {} },
      report: { add: async () => ({ id: 'r1' }) },
      sessions: {},
      reportStepTimeoutMs: 60,
      workflow: {
        library: { suggest: false, list: async () => [] },
        marketplace: { publicWorkflows: async () => ({ status: 'signed_out', items: [] }) },
        suggestions: {
          suggest: async () => {
            throw new Error('unused')
          },
          draft: async () => ({ problems: [] }),
          keep: async () => ({ problems: [] }),
        },
        report: async (
          _sessionId: string,
          _input: unknown,
          options?: { signal?: AbortSignal; timeoutMs?: number },
        ) => {
          capturedFirstSignal ??= options?.signal
          capturedTimeoutMs = options?.timeoutMs
          reportStartedResolve?.(options?.signal)
          return await new Promise<never>(() => {})
        },
        pick: async () => ({ accepted: true, checks: [], next: { kind: 'start', steps: [] } }),
        isStep: (sessionId: string) => sessionId === 'step-s1',
        agentOf: () => 'claude-code',
      },
    } as unknown as ArtifactServiceDeps

    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()

    const [server] = service.servers('step-s1', '/repo', 'all')
    if (!server || server.type !== 'http') throw new Error('Expected HTTP server')
    const baseHeaders = {
      ...Object.fromEntries(server.headers.map((h) => [h.name, h.value])),
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    }

    // 1. 服务端超时兜底：report_step 卡住时在 reportStepTimeoutMs 内返回明确超时错误，且日志不含敏感 note/路径。
    const sensitiveNote = 'SECRET_MCP_NOTE_DO_NOT_LOG'
    const sensitivePath = '/Users/secret/private-deliverable.zip'
    const timeoutRes = await fetch(server.url, {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'report_step',
          arguments: {
            outcome: 'Done',
            note: sensitiveNote,
            deliverables: [{ title: 'Secret', path: sensitivePath }],
          },
        },
      }),
    })
    const timeoutBody = (await timeoutRes.json()) as { result: CallToolResult }
    expect(timeoutBody.result.isError).toBe(true)
    expect(timeoutBody.result.structuredContent).toMatchObject({ code: 'timeout' })
    expect(capturedTimeoutMs).toBe(60)
    expect(capturedFirstSignal).toBeDefined()

    const joinedLogs = logs.map((l) => l.message).join('\n')
    expect(joinedLogs).toContain('workflow.report_step mcp_received')
    expect(joinedLogs).toContain('workflow.report_step mcp_responded')
    expect(joinedLogs).not.toContain(sensitiveNote)
    expect(joinedLogs).not.toContain(sensitivePath)

    // 2. 有状态 MCP 会话下，客户端主动取消 HTTP 连接（AbortController）会向下透传并触发 signal.aborted。
    const initRes = await fetch(server.url, {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    })
    const mcpSessionId = initRes.headers.get('mcp-session-id')
    expect(mcpSessionId).toBeTruthy()
    await initRes.text()

    nextReportStarted()
    // 调长服务端超时以确保是客户端断连而非定时器触发 signal.aborted。
    ;(deps as { reportStepTimeoutMs?: number }).reportStepTimeoutMs = 5_000
    const clientAbort = new AbortController()
    const inFlightFetch = fetch(server.url, {
      method: 'POST',
      headers: { ...baseHeaders, 'mcp-session-id': mcpSessionId! },
      signal: clientAbort.signal,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'report_step', arguments: { outcome: 'Done' } },
      }),
    })
    const disconnectSignal = await reportStarted
    expect(disconnectSignal).toBeDefined()
    expect(disconnectSignal?.aborted).toBe(false)

    clientAbort.abort()
    await expect(inFlightFetch).rejects.toThrow()
    // 等待 Node HTTP 服务端收到 socket close 事件并触发 httpAbort。
    await new Promise<void>((resolve, reject) => {
      if (disconnectSignal?.aborted) return resolve()
      const timer = setTimeout(() => reject(new Error('Expected server signal to abort')), 10_000)
      disconnectSignal!.addEventListener(
        'abort',
        () => {
          clearTimeout(timer)
          resolve()
        },
        { once: true },
      )
    })
    expect(disconnectSignal?.aborted).toBe(true)

    // 3. 有状态 MCP 会话在途 POST 遭遇服务端 revoke(session) 时，不会永久悬挂而是立即回 404 并中止 signal。
    nextReportStarted()
    const evictedFetch = fetch(server.url, {
      method: 'POST',
      headers: { ...baseHeaders, 'mcp-session-id': mcpSessionId! },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'report_step', arguments: { outcome: 'Done' } },
      }),
    })
    const revokeSignal = await reportStarted
    service.revoke('step-s1')
    const evictedRes = await evictedFetch
    expect(evictedRes.status).toBe(404)
    expect(revokeSignal?.aborted).toBe(true)
  })
})

describe('workflow step report_step exposure across FolderGrant, gateway/tiered, release re-attach, and Windows paths (#4271)', () => {
  const SESSION_META_KEY = 'ai.opencode/sessionID'

  async function postJsonRpc<T>(
    url: string,
    headers: Record<string, string>,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<{ result?: T; error?: { message: string } }> {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    return (await res.json()) as { result?: T; error?: { message: string } }
  }

  function makeWorkflowService(options: {
    stepIds: Set<string>
    sessionMap?: Map<string, string>
    subagentIds?: Set<string>
    platform?: 'win32' | 'darwin' | 'linux'
    reported?: { sessionId: string; input: unknown }[]
  }) {
    const reported = options.reported ?? []
    const sessionMap = options.sessionMap ?? new Map<string, string>()
    const subagentIds = options.subagentIds ?? new Set<string>()
    const deps = {
      log: () => {},
      appVersion: '0.1.55',
      ...(options.platform ? { platform: options.platform } : {}),
      plan: {},
      sessions: {
        info: (id: string) => ({
          id,
          origin: options.stepIds.has(id) ? 'task' : 'user',
          startedBy: null,
          agentId: 'opencode',
        }),
      },
      sessionOf: (_proc: AgentProcess, externalId: string) => sessionMap.get(externalId) ?? null,
      subagentCall: (_proc: AgentProcess, externalId: string) => subagentIds.has(externalId),
      workflow: {
        library: { suggest: true, list: async () => [] },
        marketplace: { publicWorkflows: async () => ({ status: 'signed_out', items: [] }) },
        suggestions: {
          suggest: async () => {
            throw new Error('unused')
          },
          draft: async () => ({ problems: [] }),
          keep: async () => ({ problems: [] }),
        },
        report: async (sessionId: string, input: unknown) => {
          reported.push({ sessionId, input })
          return { accepted: true, checks: [], next: { kind: 'end', end: 'done' }, facts: null }
        },
        pick: async () => ({ accepted: true, checks: [], next: { kind: 'start', steps: [] } }),
        isStep: (sessionId: string) => options.stepIds.has(sessionId),
        agentOf: () => 'opencode',
      },
      settings: { call: async () => ({ content: [{ type: 'text', text: 'ok' }] }) },
      routines: { call: async () => ({ content: [{ type: 'text', text: 'ok' }] }) },
      mcp: { call: async () => ({ content: [{ type: 'text', text: 'ok' }] }) },
      bots: { call: async () => ({ content: [{ type: 'text', text: 'ok' }] }) },
      libraryServer: (id: string) =>
        id === 'srv-ext'
          ? {
              id: 'srv-ext',
              name: 'ext',
              title: 'External',
              on: true,
              agents: 'all' as const,
              spec: {
                type: 'http' as const,
                url: 'http://127.0.0.1:9999',
                transport: 'streamable-http' as const,
                headers: [],
              },
            }
          : undefined,
      router: {
        handle: () => {},
        upgrade: () => {},
        upgradeEmpty: () => {},
        forget: () => {},
        tools: async () => [],
        call: async () => ({ content: [] }),
      },
    } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    services.push(service)
    return { service, reported }
  }

  it('OpenCode FolderGrant（tiered）在步骤会话接入、同目录混合共存与 release 重连后均暴露并允许调用 report_step', async () => {
    const stepIds = new Set(['step-1'])
    const sessionMap = new Map<string, string>([
      ['oc-user', 'user-1'],
      ['oc-step', 'step-1'],
      ['oc-sub', 'step-1'],
    ])
    const subagentIds = new Set(['oc-sub'])
    const { service, reported } = makeWorkflowService({ stepIds, sessionMap, subagentIds })
    await service.start()

    const proc: AgentProcess = { closed: new Promise<void>(() => {}) }
    const headersOf = (srv: { headers: { name: string; value: string }[] }) =>
      Object.fromEntries(srv.headers.map((h) => [h.name, h.value]))

    // 1. 同目录先挂载普通会话 user-1：tools/list 不含 report_step，且无修订头。
    const [userSrv] = service.folderServers(proc, '/repo', 'user-1', 'tiered', false, true, true)
    if (!userSrv || userSrv.type !== 'http') throw new Error('Expected HTTP server')
    expect(headersOf(userSrv)['X-Kettu-Tools-Revision']).toBeUndefined()

    // 通过完整 Streamable HTTP 客户端建立有状态 SSE 会话，监听 tools/list_changed 通知。
    let listChangedCount = 0
    const client = new Client({ name: 'opencode-test', version: '1' })
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      listChangedCount++
    })
    const transport = new StreamableHTTPClientTransport(new URL(userSrv.url), {
      requestInit: { headers: headersOf(userSrv) },
    })
    await client.connect(transport)
    try {
      const beforeNames = (await client.listTools()).tools.map((t) => t.name)
      expect(beforeNames).toContain('list_workflows')
      expect(beforeNames).not.toContain('report_step')
      expect(beforeNames).not.toContain('pick_step_agents')

      // 2. 同目录启动工作流步骤会话 step-1：复用同一 Authorization token，但递增修订头并推送 tools/list_changed。
      const [stepSrv] = service.folderServers(proc, '/repo', 'step-1', 'tiered', false, true, true)
      if (!stepSrv || stepSrv.type !== 'http') throw new Error('Expected HTTP server')
      expect(headersOf(stepSrv).Authorization).toBe(headersOf(userSrv).Authorization)
      expect(headersOf(stepSrv)['X-Kettu-Tools-Revision']).toBe('1')

      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 10_000
        const check = () => {
          if (listChangedCount >= 1) return resolve()
          if (Date.now() > deadline) return reject(new Error('Expected tools/list_changed on join'))
          setTimeout(check, 10)
        }
        check()
      })

      // 混合目录的 tools/list 同时暴露普通工作流工具与步骤工具。
      const mixedNames = (await client.listTools()).tools.map((t) => t.name)
      expect(mixedNames).toContain('report_step')
      expect(service.sessionToolStatus('step-1')).toMatchObject({
        connected: true,
        shared: true,
        listedTools: mixedNames,
      })
      expect(mixedNames).toContain('pick_step_agents')
      expect(mixedNames).toContain('list_workflows')

      // 步骤会话可直接调用 report_step，也可以通过 call_kettu_tool 查询参数并执行 report_step。
      const described = await postJsonRpc<CallToolResult>(
        stepSrv.url,
        headersOf(stepSrv),
        'tools/call',
        {
          name: GATEWAY_TOOL,
          arguments: { tool: 'report_step' },
          _meta: { [SESSION_META_KEY]: 'oc-step' },
        },
      )
      expect(described.result?.isError).toBeUndefined()
      expect(texts(described.result!)).toContain('Arguments of report_step (JSON Schema)')

      const viaGatewayCall = await postJsonRpc<CallToolResult>(
        stepSrv.url,
        headersOf(stepSrv),
        'tools/call',
        {
          name: GATEWAY_TOOL,
          arguments: { tool: 'report_step', arguments: { outcome: 'Done', note: 'via gateway' } },
          _meta: { [SESSION_META_KEY]: 'oc-step' },
        },
      )
      expect(viaGatewayCall.result?.isError).toBeUndefined()
      expect(reported).toHaveLength(1)
      expect(reported[0]).toMatchObject({ sessionId: 'step-1' })

      // read_kettu_guide(workflows) 在 tiered 模式下也为步骤会话附上 report_step 参数定义。
      const guide = await postJsonRpc<CallToolResult>(
        stepSrv.url,
        headersOf(stepSrv),
        'tools/call',
        {
          name: 'read_kettu_guide',
          arguments: { topic: 'workflows' },
          _meta: { [SESSION_META_KEY]: 'oc-step' },
        },
      )
      expect(texts(guide.result!)).toContain('### report_step')

      // 权限边界校验：同目录普通会话既不能直接调也不能经 call_kettu_tool 调 report_step；
      // 步骤会话也不能绕过权限边界经 call_kettu_tool 调非收起工具（如 terminal_run）；子代理也不能调 report_step。
      const userBlockedGateway = await postJsonRpc<CallToolResult>(
        stepSrv.url,
        headersOf(stepSrv),
        'tools/call',
        {
          name: GATEWAY_TOOL,
          arguments: { tool: 'report_step', arguments: { outcome: 'Done' } },
          _meta: { [SESSION_META_KEY]: 'oc-user' },
        },
      )
      expect(userBlockedGateway.result?.isError).toBe(true)
      expect(texts(userBlockedGateway.result!)).toContain('not a Kettu tool this session can use')

      const stepBlockedTerminal = await postJsonRpc<CallToolResult>(
        stepSrv.url,
        headersOf(stepSrv),
        'tools/call',
        {
          name: GATEWAY_TOOL,
          arguments: { tool: 'terminal_run', arguments: {} },
          _meta: { [SESSION_META_KEY]: 'oc-step' },
        },
      )
      expect(stepBlockedTerminal.result?.isError).toBe(true)
      expect(texts(stepBlockedTerminal.result!)).toContain('call it directly')

      const subagentBlocked = await postJsonRpc<CallToolResult>(
        stepSrv.url,
        headersOf(stepSrv),
        'tools/call',
        {
          name: GATEWAY_TOOL,
          arguments: { tool: 'report_step', arguments: { outcome: 'Done' } },
          _meta: { [SESSION_META_KEY]: 'oc-sub' },
        },
      )
      expect(subagentBlocked.result?.isError).toBe(true)
      expect(texts(subagentBlocked.result!)).toContain('Only the main agent')

      // 3. 模拟 account changed 触发 step-1 release（同目录 user-1 仍存活）后再重新 attach：
      // revoke 期间修订号递增并推送 list_changed；re-attach 后修订号再次递增且 report_step 恢复暴露与可调用。
      const countBeforeRevoke = listChangedCount
      service.revoke('step-1')
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 10_000
        const check = () => {
          if (listChangedCount > countBeforeRevoke) return resolve()
          if (Date.now() > deadline)
            return reject(new Error('Expected tools/list_changed on leave'))
          setTimeout(check, 10)
        }
        check()
      })
      const afterRevokeNames = (await client.listTools()).tools.map((t) => t.name)
      expect(afterRevokeNames).not.toContain('report_step')

      const countBeforeReattach = listChangedCount
      const [reattachedSrv] = service.folderServers(
        proc,
        '/repo',
        'step-1',
        'tiered',
        false,
        true,
        true,
      )
      if (!reattachedSrv || reattachedSrv.type !== 'http') throw new Error('Expected HTTP server')
      expect(headersOf(reattachedSrv)['X-Kettu-Tools-Revision']).toBe('3')
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 10_000
        const check = () => {
          if (listChangedCount > countBeforeReattach) return resolve()
          if (Date.now() > deadline) {
            return reject(new Error('Expected tools/list_changed on re-attach'))
          }
          setTimeout(check, 10)
        }
        check()
      })
      const reattachedNames = (await client.listTools()).tools.map((t) => t.name)
      expect(reattachedNames).toContain('report_step')

      const directAfterReattach = await postJsonRpc<CallToolResult>(
        reattachedSrv.url,
        headersOf(reattachedSrv),
        'tools/call',
        {
          name: 'report_step',
          arguments: { outcome: 'Done', note: 'after reattach' },
          _meta: { [SESSION_META_KEY]: 'oc-step' },
        },
      )
      expect(directAfterReattach.result?.isError).toBeUndefined()
      expect(reported).toHaveLength(2)
    } finally {
      await client.close()
    }
  })

  it('FolderGrant 在 gateway(core) 模式下按 caller.sessionId 精确服务 find_tools 与 call_kettu_tool', async () => {
    const stepIds = new Set(['step-1'])
    const sessionMap = new Map<string, string>([
      ['oc-user', 'user-1'],
      ['oc-step', 'step-1'],
    ])
    const { service, reported } = makeWorkflowService({ stepIds, sessionMap })
    await service.start()

    const proc: AgentProcess = { closed: new Promise<void>(() => {}) }
    service.folderServers(proc, '/repo', 'user-1', 'core', false, true, false)
    const [stepSrv] = service.folderServers(proc, '/repo', 'step-1', 'core', false, true, false)
    service.routerAccess('step-1', '/repo', proc)!.gate(['srv-ext'])
    if (!stepSrv || stepSrv.type !== 'http') throw new Error('Expected HTTP server')
    const headers = Object.fromEntries(stepSrv.headers.map((h) => [h.name, h.value]))

    const foundByStep = await postJsonRpc<CallToolResult>(stepSrv.url, headers, 'tools/call', {
      name: FIND_TOOL,
      arguments: { query: 'report_step' },
      _meta: { [SESSION_META_KEY]: 'oc-step' },
    })
    expect(texts(foundByStep.result!)).toContain('tool "report_step"')

    const foundByUser = await postJsonRpc<CallToolResult>(stepSrv.url, headers, 'tools/call', {
      name: FIND_TOOL,
      arguments: { query: 'report_step' },
      _meta: { [SESSION_META_KEY]: 'oc-user' },
    })
    expect(texts(foundByUser.result!)).toContain('No tool has')

    const callByStep = await postJsonRpc<CallToolResult>(stepSrv.url, headers, 'tools/call', {
      name: GATEWAY_TOOL,
      arguments: { tool: 'report_step', arguments: { outcome: 'Done', note: 'from core' } },
      _meta: { [SESSION_META_KEY]: 'oc-step' },
    })
    expect(callByStep.result?.isError).toBeUndefined()
    expect(reported).toHaveLength(1)
  })

  it('Windows 路径大小写与分隔符变体复用同一 FolderGrant 与 SessionGrant，不会分裂或误撤销 token', async () => {
    const stepIds = new Set(['step-win'])
    const sessionMap = new Map<string, string>([
      ['oc-user', 'user-win'],
      ['oc-step', 'step-win'],
    ])
    const { service } = makeWorkflowService({ stepIds, sessionMap, platform: 'win32' })
    await service.start()

    const proc: AgentProcess = { closed: new Promise<void>(() => {}) }
    const [folderA] = service.folderServers(proc, 'C:\\Work\\DemoRepo', 'user-win', 'tiered')
    const [folderB] = service.folderServers(proc, 'c:/work/demorepo/', 'step-win', 'tiered')
    if (!folderA || folderA.type !== 'http' || !folderB || folderB.type !== 'http') {
      throw new Error('Expected HTTP servers')
    }
    const authA = folderA.headers.find((h) => h.name === 'Authorization')?.value
    const authB = folderB.headers.find((h) => h.name === 'Authorization')?.value
    expect(authB).toBe(authA)

    // SessionGrant（如 Codex）在路径大小写/分隔符变化时也必须保留原 token，不得误 revoke 活跃会话。
    const [sessA] = service.servers('step-win-codex', 'C:\\Work\\DemoRepo', 'all')
    const [sessB] = service.servers('step-win-codex', 'c:/work/demorepo/', 'all')
    if (!sessA || sessA.type !== 'http' || !sessB || sessB.type !== 'http') {
      throw new Error('Expected HTTP servers')
    }
    expect(sessB.headers[0]?.value).toBe(sessA.headers[0]?.value)
  })

  it.each(['core', 'tiered'] as const)(
    'checks the current %s gateway catalog for report_step',
    async (listing) => {
      const stepIds = new Set(['s1'])
      const { service } = makeWorkflowService({ stepIds })
      await service.start()
      const status = () => service.sessionToolStatus('s1')
      const describeReport = async () => {
        const params = { name: GATEWAY_TOOL, arguments: { tool: 'report_step' } }
        return (await answer<CallToolResult>(service, 'tools/call', params, listing)).result!
      }
      service.servers('s1', '/repo', listing)
      expect(status()?.reportViaGateway).toBe(false)
      await answer(service, 'tools/list', {}, listing)
      expect(status()?.listedTools).toContain(GATEWAY_TOOL)
      expect(status()?.reportViaGateway).toBe(true)
      expect(texts(await describeReport())).toContain('Arguments of report_step')

      const listed = vi.spyOn(WorkflowTools.prototype, 'listed').mockReturnValue([])
      try {
        expect(status()?.reportViaGateway).toBe(false)
        expect((await describeReport()).isError).toBe(true)
      } finally {
        listed.mockRestore()
      }
      stepIds.clear()
      expect(status()?.reportViaGateway).toBe(false)
      expect((await describeReport()).isError).toBe(true)
    },
  )

  it('SessionGrant（Codex all 模式）在动态绑定通知与 release 重连后均正确暴露并执行 report_step', async () => {
    const stepIds = new Set<string>()
    const { service, reported } = makeWorkflowService({ stepIds })
    await service.start()

    const [firstSrv] = service.servers('codex-step', '/repo', 'all')
    if (!firstSrv || firstSrv.type !== 'http') throw new Error('Expected HTTP server')
    const firstHeaders = Object.fromEntries(firstSrv.headers.map((h) => [h.name, h.value]))

    let notified = 0
    const client = new Client({ name: 'codex-test', version: '1' })
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      notified++
    })
    const transport = new StreamableHTTPClientTransport(new URL(firstSrv.url), {
      requestInit: { headers: firstHeaders },
    })
    await client.connect(transport)
    try {
      await service.directToolsForSession('codex-step')
      expect(service.sessionToolStatus('codex-step')).toMatchObject({
        connected: true,
        shared: false,
        listedTools: null,
      })
      const before = (await client.listTools()).tools.map((t) => t.name)
      expect(before).not.toContain('report_step')
      expect(service.sessionToolStatus('codex-step')?.listedTools).toEqual(before)

      // 绑定为工作流步骤会话并推送单会话刷新通知。
      stepIds.add('codex-step')
      await service.notifySessionToolsChanged('codex-step')
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 10_000
        const check = () => {
          if (notified >= 1) return resolve()
          if (Date.now() > deadline) return reject(new Error('Expected tools/list_changed'))
          setTimeout(check, 10)
        }
        check()
      })
      const after = (await client.listTools()).tools.map((t) => t.name)
      expect(after).toContain('report_step')
      expect(service.sessionToolStatus('codex-step')?.listedTools).toEqual(after)
    } finally {
      await client.close()
    }

    // 模拟 release 撤销旧 token 后重新 attach，新 token 依然暴露并可执行 report_step。
    service.revoke('codex-step')
    const [reconnectedSrv] = service.servers('codex-step', '/repo', 'all')
    if (!reconnectedSrv || reconnectedSrv.type !== 'http') throw new Error('Expected HTTP server')
    const reHeaders = Object.fromEntries(reconnectedSrv.headers.map((h) => [h.name, h.value]))
    expect(reHeaders.Authorization).not.toBe(firstHeaders.Authorization)
    expect(service.sessionToolStatus('codex-step')).toMatchObject({
      connected: false,
      listedTools: null,
    })

    const listed = await postJsonRpc<{ tools: Tool[] }>(reconnectedSrv.url, reHeaders, 'tools/list')
    const names = listed.result!.tools.map((t) => t.name)
    expect(names).toContain('report_step')
    expect(names).toContain('pick_step_agents')

    const callRes = await postJsonRpc<CallToolResult>(reconnectedSrv.url, reHeaders, 'tools/call', {
      name: 'report_step',
      arguments: { outcome: 'Done', note: 'codex reconnected' },
    })
    expect(callRes.result?.isError).toBeUndefined()
    expect(reported).toHaveLength(1)
    expect(reported[0]).toMatchObject({ sessionId: 'codex-step' })
  })

  it('scopes SessionGrant MCP URLs by workflow role and session so Codex never reuses an ordinary tool list for a step (#6237)', async () => {
    const stepIds = new Set(['codex-step-3'])
    const { service, reported } = makeWorkflowService({ stepIds })
    await service.start()

    const [userSrv] = service.servers('codex-user-1', '/repo', 'all')
    const [stepSrv] = service.servers('codex-step-3', '/repo', 'all')
    if (!userSrv || userSrv.type !== 'http' || !stepSrv || stepSrv.type !== 'http') {
      throw new Error('Expected HTTP servers')
    }

    // Distinct scoped URLs prevent shared app-servers from caching the user thread's tool list onto a workflow step.
    expect(userSrv.url).not.toBe(stepSrv.url)
    expect(new URL(userSrv.url).searchParams.get('scope')).toBe('session')
    expect(new URL(userSrv.url).searchParams.get('session')).toBe('codex-user-1')
    expect(new URL(stepSrv.url).searchParams.get('scope')).toBe('step')
    expect(new URL(stepSrv.url).searchParams.get('session')).toBe('codex-step-3')

    const userHeaders = Object.fromEntries(userSrv.headers.map((h) => [h.name, h.value]))
    const stepHeaders = Object.fromEntries(stepSrv.headers.map((h) => [h.name, h.value]))

    const userTools = await postJsonRpc<{ tools: Tool[] }>(userSrv.url, userHeaders, 'tools/list')
    const stepTools = await postJsonRpc<{ tools: Tool[] }>(stepSrv.url, stepHeaders, 'tools/list')
    expect(userTools.result!.tools.map((t) => t.name)).not.toContain('report_step')
    expect(stepTools.result!.tools.map((t) => t.name)).toContain('report_step')
    expect(stepTools.result!.tools.map((t) => t.name)).toContain('pick_step_agents')

    const reportRes = await postJsonRpc<CallToolResult>(stepSrv.url, stepHeaders, 'tools/call', {
      name: 'report_step',
      arguments: { outcome: 'Done', note: 'step 3/3 completed on codex' },
    })
    expect(reportRes.result?.isError).toBeUndefined()
    expect(reported).toHaveLength(1)
    expect(reported[0]).toMatchObject({ sessionId: 'codex-step-3' })
  })
})

describe('内置 MCP 能力组与单工具裁剪及运行时保护 (#4472)', () => {
  it('按能力组与单工具裁剪 tools/list、autoAllow、网关与系统提示词，并在 tools/call 硬拦截', async () => {
    let filter: { disabledGroups?: ('devices' | 'plan' | 'genui')[]; disabledTools?: string[] } = {
      disabledGroups: ['devices', 'plan', 'genui'],
      disabledTools: ['browser_navigate'],
    }
    const deps = {
      log: () => {},
      plan: {},
      suggest: { note: () => true },
      sessions: {},
      memory: { service: { enabled: true } },
      market: { on: true },
      computer: { call: () => Promise.reject(new Error('not in this test')) },
      workflow: { library: { suggest: true }, isStep: () => false },
      genui: {},
      skills: { of: () => [] },
      builtinFilter: () => filter,
    } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()

    // 1. tools/list 剔除被禁用的整组工具与单工具
    const { tools } = await rpc<{ tools: Tool[] }>(service, 'tools/list', {})
    const names = tools.map((tool) => tool.name)
    expect(names).not.toContain('device_list')
    expect(names).not.toContain('set_plan')
    expect(names).not.toContain('render_ui')
    expect(names).not.toContain('browser_navigate')
    expect(names).toContain('browser_snapshot')

    // 2. toolSummaries 仍返回全量主机工具并附带 bytes/off/alwaysLoad/core/locked 元数据
    const summaries = service.toolSummaries()
    expect(summaries.find((t) => t.name === 'device_list')).toMatchObject({
      group: 'devices',
      off: true,
      core: true,
    })
    expect(summaries.find((t) => t.name === 'browser_navigate')).toMatchObject({
      group: 'browser',
      off: true,
      alwaysLoad: true,
    })
    expect(summaries.find((t) => t.name === 'render_ui')).toMatchObject({
      group: 'genui',
      off: true,
    })
    expect(summaries.find((t) => t.name === 'set_plan')).toMatchObject({
      group: 'plan',
      off: true,
    })
    expect(summaries.find((t) => t.name === 'read_kettu_guide')?.locked).toBe(true)
    const createSummary = summaries.find((t) => t.name === 'create_artifact')
    const createTool = tools.find((t) => t.name === 'create_artifact')!
    // toolSummaries.bytes 仅统计实际声明给模型的字段（declared），不含 outputSchema 等本地校验元数据。
    expect(createSummary?.bytes).toBe(
      Buffer.byteLength(JSON.stringify(declared(createTool)), 'utf8'),
    )
    expect(createSummary?.bytes).toBeLessThan(Buffer.byteLength(JSON.stringify(createTool), 'utf8'))

    // 3. 系统提示词与 autoAllow 同步移除被禁用的能力与 PLAN_PROMPT
    const [server] = service.servers('s1', '/repo', 'all', false, true, true)
    expect(server?.type).toBe('http')
    if (server?.type === 'http') {
      expect(server.prompt).not.toContain(PLAN_PROMPT)
      expect(server.prompt).not.toContain('browser_navigate')
      expect(server.prompt).not.toContain('kettu-devices')
      expect(server.prompt).not.toContain('kettu-genui')
      expect(server.autoAllow).not.toContain('device_list')
      expect(server.autoAllow).not.toContain('set_plan')
      expect(server.autoAllow).not.toContain('render_ui')
    }

    // 4. 硬拦截对已关闭工具的直接调用
    const blocked = await rpc<CallToolResult>(service, 'tools/call', {
      name: 'device_list',
      arguments: {},
    })
    expect(blocked.isError).toBe(true)
    expect(blocked.structuredContent).toMatchObject({ code: 'disabled' })

    // 5. 动态恢复配置后立即放行
    filter = {}
    const { tools: restored } = await rpc<{ tools: Tool[] }>(service, 'tools/list', {})
    expect(restored.map((t) => t.name)).toContain('device_list')
    expect(restored.map((t) => t.name)).toContain('render_ui')
  })

  it('运行时保护：关闭 workflows/bots/sessions 后，步骤会话与 Bot 主会话仍强制保留必需工具', async () => {
    const deps = {
      log: () => {},
      plan: {},
      sessions: {
        info: (id: string) =>
          id === 'bot-main'
            ? { id, origin: 'bot_main', startedBy: null }
            : { id, origin: 'user', startedBy: null },
      },
      bots: { call: async () => ({ content: [{ type: 'text', text: 'ok' }] }) },
      fileAccess: {},
      workflow: {
        library: { suggest: true },
        isStep: (id: string) => id === 'step-1',
        report: async () => ({ content: [{ type: 'text', text: 'reported' }] }),
        pick: async () => ({ content: [{ type: 'text', text: 'picked' }] }),
      },
      builtinFilter: () => ({ disabledGroups: ['workflows', 'bots', 'sessions'] as const }),
    } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()

    const listToolsFor = async (sessionId: string): Promise<string[]> => {
      const [srv] = service.servers(sessionId, '/repo', 'all')
      if (!srv || srv.type !== 'http') throw new Error('Expected HTTP server')
      const headers = Object.fromEntries(srv.headers.map((h) => [h.name, h.value]))
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })
      const body = (await res.json()) as { result: { tools: Tool[] } }
      return body.result.tools.map((t) => t.name)
    }

    // 普通会话无法看到 workflows / bots / sessions 工具
    const userNames = await listToolsFor('user-1')
    expect(userNames).not.toContain('list_bots')
    expect(userNames).not.toContain('start_session')
    expect(userNames).not.toContain('list_workflows')
    // Core infrastructure tools remain available even when every optional group is disabled.
    expect(userNames).toContain('request_file_access')
    const init = await answer<{ instructions?: string }>(service, 'initialize', INITIALIZE)
    expect(init.result?.instructions).toContain('request_file_access')
    expect(init.result?.instructions).toContain('Operation not permitted')

    // Workflow 步骤会话强制保留 report_step / pick_step_agents
    const stepNames = await listToolsFor('step-1')
    expect(stepNames).toContain('report_step')
    expect(stepNames).toContain('pick_step_agents')

    // Bot 主会话强制保留 Bot 与会话派发工具
    const botNames = await listToolsFor('bot-main')
    expect(botNames).toContain('list_bots')
    expect(botNames).toContain('start_session')
  })
})

describe('browser_targets 与 browser_select_target 工具目录、审批门禁、隔离标记与指南 (#4814)', () => {
  it('正确注册到 browser 组、可经 find_tools 发现、遵循懒加载预算并在 guide(browser) 中区分 Bot 主对话与隔离工作会话', async () => {
    const service = await everythingOn()

    // 1. toolSummaries 归属 browser 组且不塞进首屏 CORE_TOOLS / alwaysLoad。
    const summaries = service.toolSummaries()
    expect(summaries.find((t) => t.name === 'browser_targets')).toMatchObject({
      group: 'browser',
      readOnly: true,
      off: false,
    })
    expect(summaries.find((t) => t.name === 'browser_targets')?.alwaysLoad).toBeUndefined()
    expect(summaries.find((t) => t.name === 'browser_targets')?.core).toBeUndefined()
    expect(summaries.find((t) => t.name === 'browser_select_target')).toMatchObject({
      group: 'browser',
      off: false,
    })
    expect(summaries.find((t) => t.name === 'browser_select_target')?.alwaysLoad).toBeUndefined()
    expect(summaries.find((t) => t.name === 'browser_select_target')?.core).toBeUndefined()

    // 2. 通过 find_tools 可检索到 browser_targets 与 browser_select_target。
    service.servers('s1', '/repo', 'core')
    service.routerAccess('s1', '/repo', null)!.gate(['srv-ext'])
    const search = await answer<CallToolResult>(
      service,
      'tools/call',
      { name: FIND_TOOL, arguments: { query: 'browser profile' } },
      'core',
    )
    const searchText =
      search.result?.content
        .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
        .map((block) => block.text)
        .join('\n') ?? ''
    expect(searchText).toContain('browser_targets')
    expect(searchText).toContain('browser_select_target')

    // 3. read_kettu_guide(topic="browser") 清晰区分 Bot 主对话与隔离 Bot 工作会话并说明两个新工具。
    const guide = await rpc<CallToolResult>(service, 'tools/call', {
      name: GUIDE_TOOL,
      arguments: { topic: 'browser' },
    })
    expect(guide.isError).not.toBe(true)
    const guideBody =
      guide.content
        .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
        .map((block) => block.text)
        .join('\n') ?? ''
    expect(guideBody).toContain('Bot main chat')
    expect(guideBody).toContain('isolated Bot work session')
    expect(guideBody).toContain('browser_targets')
    expect(guideBody).toContain('browser_select_target')

    // 4. 在 minimal 预设（关闭 browser 组）下两个工具同步随 browser 组下线。
    const minimalService = new ArtifactService({
      log: () => {},
      plan: {},
      sessions: {},
      builtinFilter: () => ({ disabledGroups: ['browser'] }),
    } as unknown as ArtifactServiceDeps)
    services.push(minimalService)
    await minimalService.start()
    const { tools: minimalTools } = await rpc<{ tools: Tool[] }>(minimalService, 'tools/list', {})
    const minimalNames = minimalTools.map((t) => t.name)
    expect(minimalNames).not.toContain('browser_targets')
    expect(minimalNames).not.toContain('browser_select_target')
    const [minimalSrv] = minimalService.servers('s-min', '/repo', 'all')
    if (minimalSrv?.type === 'http') {
      expect(minimalSrv.autoAllow).not.toContain('browser_targets')
      expect(minimalSrv.autoModeAllow).not.toContain('browser_select_target')
    }
  })

  it('browser_select_target 复用跨 Profile 审批卡门禁，并为 bot_work 自动注入 isolated 标记（bot_main 不隔离）', async () => {
    const seenRequests: Array<{
      sessionId: string
      tool: string
      args: Record<string, unknown>
      allowTarget?: string
      isolated?: boolean
    }> = []
    let askDecision: 'allow' | 'deny' = 'allow'
    const askTarget = vi.fn(async () => askDecision)
    const used = vi.fn()
    let isFullAccess = false

    const deps = {
      log: () => {},
      plan: {},
      sessions: {
        info: (id: string) =>
          id === 'bot-work-1'
            ? { id, origin: 'bot_work', startedBy: null }
            : id === 'bot-main-1'
              ? { id, origin: 'bot_main', startedBy: null }
              : { id, origin: 'user', startedBy: null },
      },
      browserCall: async (req: {
        sessionId: string
        tool: string
        args: Record<string, unknown>
        allowTarget?: string
        isolated?: boolean
      }) => {
        seenRequests.push({
          sessionId: req.sessionId,
          tool: req.tool,
          args: req.args,
          allowTarget: req.allowTarget,
          isolated: req.isolated,
        })
        if (req.tool === 'browser_select_target' && req.isolated) {
          return {
            error: {
              code: 'not_allowed' as const,
              message: 'Isolated Bot work sessions are restricted to Kettu built-in browser.',
            },
          }
        }
        if (req.tool === 'browser_select_target' && !req.allowTarget) {
          return {
            error: {
              code: 'needs_allow' as const,
              message: 'Needs user confirmation',
              target: { id: 'prof-test2', name: 'Google Chrome · test2' },
            },
          }
        }
        return {
          result: {
            text: 'Switched to Google Chrome · test2',
            value: {
              switched: true,
              engine: 'extension',
              isolated: false,
              currentTarget: {
                id: 'prof-test2',
                engine: 'extension',
                name: 'Google Chrome · test2',
                profileName: 'test2',
                browserId: 'chrome',
                browserName: 'Google Chrome',
                mode: 'extension',
                online: true,
              },
            },
          },
        }
      },
      browserAccess: {
        fullAccess: () => isFullAccess,
        ask: vi.fn(async () => 'deny' as const),
        askTarget,
        used,
        shared: () => false,
      },
    } as unknown as ArtifactServiceDeps

    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()

    const callFor = async (
      sessionId: string,
      tool: string,
      args: Record<string, unknown>,
    ): Promise<CallToolResult> => {
      const [srv] = service.servers(sessionId, '/repo', 'all')
      if (!srv || srv.type !== 'http') throw new Error('Expected HTTP server')
      const headers = Object.fromEntries(srv.headers.map((h) => [h.name, h.value]))
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: tool, arguments: args },
        }),
      })
      const body = (await res.json()) as { result: CallToolResult }
      return body.result
    }

    // 1. 普通会话首次切换：触发 askTarget 审批卡，批准后带 allowTarget 重试并成功。
    const allowedRes = await callFor('user-1', 'browser_select_target', { target: 'test2' })
    expect(allowedRes.isError).not.toBe(true)
    expect(askTarget).toHaveBeenCalledWith('user-1', {
      id: 'prof-test2',
      name: 'Google Chrome · test2',
    })
    expect(seenRequests.slice(-2)).toEqual([
      expect.objectContaining({ sessionId: 'user-1', allowTarget: undefined, isolated: undefined }),
      expect.objectContaining({ sessionId: 'user-1', allowTarget: 'prof-test2' }),
    ])

    // 2. 用户拒绝审批卡：返回 not_allowed，不重发切换请求。
    askDecision = 'deny'
    const deniedRes = await callFor('user-2', 'browser_select_target', { target: 'test2' })
    expect(deniedRes.isError).toBe(true)
    expect(deniedRes.structuredContent).toMatchObject({ code: 'not_allowed' })

    // 3. Full access 模式下（如 Bot 主对话）免审批卡放行并记录 used 审计。
    isFullAccess = true
    const botMainRes = await callFor('bot-main-1', 'browser_select_target', { target: 'test2' })
    expect(botMainRes.isError).not.toBe(true)
    expect(used).toHaveBeenCalledWith('bot-main-1', 'Google Chrome · test2')
    expect(seenRequests.at(-1)?.isolated).toBeUndefined()

    // 4. 隔离 Bot 工作会话（origin: 'bot_work'）：自动注入 isolated: true，即使在 Full access 下也被硬拒绝。
    const botWorkRes = await callFor('bot-work-1', 'browser_select_target', { target: 'test2' })
    expect(botWorkRes.isError).toBe(true)
    expect(botWorkRes.structuredContent).toMatchObject({ code: 'not_allowed' })
    expect(seenRequests.at(-1)?.isolated).toBe(true)

    // 5. 跨设备回包 answerOf 正确解析 needs_allow 携带的 target，并拒绝畸形 target。
    expect(
      answerOf(undefined, {
        code: 'needs_allow',
        message: 'Confirm switch',
        target: { id: 'prof-test2', name: 'Google Chrome · test2' },
      }),
    ).toEqual({
      error: {
        code: 'needs_allow',
        message: 'Confirm switch',
        target: { id: 'prof-test2', name: 'Google Chrome · test2' },
      },
    })
    expect(
      answerOf(undefined, {
        code: 'needs_allow',
        message: 'Bad payload',
        target: { id: '' },
      }),
    ).toMatchObject({ error: { code: 'invalid' } })
  })
})

describe('browser_upload_file 工具目录、首屏预算、强制审批卡与安全边界 (#4602)', () => {
  it('归属 browser 组、标记 asks、不入 CORE_TOOLS/alwaysLoad、可经 find_tools 发现且不超首屏预算', async () => {
    const service = await everythingOn()

    const summaries = service.toolSummaries()
    const uploadSummary = summaries.find((t) => t.name === 'browser_upload_file')
    expect(uploadSummary).toMatchObject({
      group: 'browser',
      asks: true,
      off: false,
    })
    expect(uploadSummary?.alwaysLoad).toBeUndefined()
    expect(uploadSummary?.core).toBeUndefined()

    // 确认首屏上下文预算（gateway <= 16,800 B；Claude Code alwaysLoad <= 6,300 字符）持续守住。
    const gateway = await answer<{ tools: Tool[] }>(service, 'tools/list', {}, true, true)
    const gatewayTools = gateway.result!.tools
    expect(gatewayTools.map((t) => t.name)).not.toContain('browser_upload_file')
    const gatewayBytes = gatewayTools.reduce(
      (sum, tool) => sum + JSON.stringify(declared(tool)).length,
      0,
    )
    expect(gatewayBytes).toBeLessThanOrEqual(16_800)

    const full = await rpc<{ tools: Tool[] }>(service, 'tools/list', {})
    const alwaysLoadChars = full.tools
      .filter((tool) => tool._meta?.['anthropic/alwaysLoad'] === true)
      .reduce((sum, tool) => sum + JSON.stringify(declared(tool)).length, 0)
    expect(alwaysLoadChars).toBeLessThanOrEqual(6_300)

    // 通过 find_tools 可检索到 browser_upload_file。
    service.servers('s1', '/repo', 'core')
    service.routerAccess('s1', '/repo', null)!.gate(['srv-ext'])
    const search = await answer<CallToolResult>(
      service,
      'tools/call',
      { name: FIND_TOOL, arguments: { query: 'upload file' } },
      'core',
    )
    const searchText =
      search.result?.content
        .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
        .map((block) => block.text)
        .join('\n') ?? ''
    expect(searchText).toContain('browser_upload_file')

    // read_kettu_guide(topic="browser") 完整说明 browser_upload_file 与扩展模式回退。
    const guide = await rpc<CallToolResult>(service, 'tools/call', {
      name: GUIDE_TOOL,
      arguments: { topic: 'browser' },
    })
    const guideBody =
      guide.content
        .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
        .map((block) => block.text)
        .join('\n') ?? ''
    expect(guideBody).toContain('browser_upload_file')
    expect(guideBody).toContain('browser_ask_user')
  })

  it('每次上传强制弹安全审批卡（Full access 亦不跳过、不跨次复用），并校验参数、隔离标记与跨机拦截', async () => {
    const seenRequests: Array<{
      sessionId: string
      tool: string
      args: Record<string, unknown>
      allowUpload?: string
      isolated?: boolean
    }> = []
    let askDecision: 'allow' | 'deny' = 'allow'
    let uploadSeq = 0
    const askUpload = vi.fn(async () => askDecision)
    let isFullAccess = false

    const deps = {
      log: () => {},
      plan: {},
      sessions: {
        info: (id: string) =>
          id === 'bot-work-1'
            ? { id, origin: 'bot_work', startedBy: null }
            : { id, origin: 'user', startedBy: null },
      },
      sessionFolder: () => '/worktree/demo',
      browserCall: async (req: {
        sessionId: string
        tool: string
        args: Record<string, unknown>
        allowUpload?: string
        isolated?: boolean
      }) => {
        seenRequests.push({
          sessionId: req.sessionId,
          tool: req.tool,
          args: req.args,
          allowUpload: req.allowUpload,
          isolated: req.isolated,
        })
        if (req.tool === 'browser_upload_file' && !req.allowUpload) {
          uploadSeq += 1
          const paths = (req.args.paths as string[]) ?? []
          return {
            error: {
              code: 'needs_allow' as const,
              message: 'Needs upload approval',
              upload: {
                id: `up-${uploadSeq}`,
                site: 'gemini.google.com',
                url: 'https://gemini.google.com/app',
                files: paths.map((p) => ({
                  path: p,
                  name: p.split('/').pop() ?? p,
                  size: 2048,
                })),
              },
            },
          }
        }
        return {
          result: {
            text: 'Attached report.docx to the file input.',
            value: {
              url: 'https://gemini.google.com/app',
              title: 'Gemini',
              snapshot: '- Page: Gemini (https://gemini.google.com/app)',
              files: ((req.args.paths as string[]) ?? []).map((p) => ({
                path: p,
                name: p.split('/').pop() ?? p,
                size: 2048,
              })),
            },
          },
        }
      },
      browserAccess: {
        fullAccess: () => isFullAccess,
        ask: vi.fn(async () => 'deny' as const),
        askUpload,
        used: vi.fn(),
        shared: () => false,
      },
    } as unknown as ArtifactServiceDeps

    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()

    const callFor = async (
      sessionId: string,
      args: Record<string, unknown>,
    ): Promise<CallToolResult> => {
      const [srv] = service.servers(sessionId, '/repo', 'all')
      if (!srv || srv.type !== 'http') throw new Error('Expected HTTP server')
      const headers = Object.fromEntries(srv.headers.map((h) => [h.name, h.value]))
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'browser_upload_file', arguments: args },
        }),
      })
      const body = (await res.json()) as { result: CallToolResult }
      return body.result
    }

    // 1. 参数校验：缺少定位器 / 同时提供 ref 与 selector / 空 paths / 含控制字符。
    const missingLocator = await callFor('user-1', { paths: ['/tmp/a.pdf'] })
    expect(missingLocator.isError).toBe(true)
    expect(missingLocator.structuredContent).toMatchObject({ code: 'invalid' })

    const bothLocators = await callFor('user-1', {
      ref: 'e1',
      selector: 'input[type="file"]',
      paths: ['/tmp/a.pdf'],
    })
    expect(bothLocators.isError).toBe(true)
    expect(bothLocators.structuredContent).toMatchObject({ code: 'invalid' })

    const ctrlPath = await callFor('user-1', {
      selector: 'input[type="file"]',
      paths: ['/tmp/bad\0.pdf'],
    })
    expect(ctrlPath.isError).toBe(true)
    expect(ctrlPath.structuredContent).toMatchObject({ code: 'invalid' })

    // 2. 普通会话上传（含相对路径基于 sessionFolder 解析）：弹出审批卡并带 allowUpload 重试成功。
    const firstOk = await callFor('user-1', {
      selector: 'input[type="file"]',
      paths: ['docs/report.docx'],
    })
    expect(firstOk.isError).not.toBe(true)
    expect(askUpload).toHaveBeenCalledTimes(1)
    expect(askUpload).toHaveBeenLastCalledWith('user-1', {
      id: 'up-1',
      site: 'gemini.google.com',
      url: 'https://gemini.google.com/app',
      files: [{ path: '/worktree/demo/docs/report.docx', name: 'report.docx', size: 2048 }],
    })
    expect(seenRequests.slice(-2)).toEqual([
      expect.objectContaining({ sessionId: 'user-1', allowUpload: undefined }),
      expect.objectContaining({ sessionId: 'user-1', allowUpload: 'up-1' }),
    ])

    // 3. 即使切换到 Full access 且上传同一个文件，也必须再次弹出全新的安全审批卡（严禁跳过或跨次复用）。
    isFullAccess = true
    const secondOk = await callFor('user-1', {
      selector: 'input[type="file"]',
      paths: ['docs/report.docx'],
    })
    expect(secondOk.isError).not.toBe(true)
    expect(askUpload).toHaveBeenCalledTimes(2)
    expect(seenRequests.at(-1)?.allowUpload).toBe('up-2')

    // 4. 用户拒绝审批卡：返回 not_allowed，不重发上传调用。
    askDecision = 'deny'
    const countBeforeDeny = seenRequests.length
    const denied = await callFor('user-1', {
      ref: 'e3',
      paths: ['/tmp/secret.pdf'],
    })
    expect(denied.isError).toBe(true)
    expect(denied.structuredContent).toMatchObject({ code: 'not_allowed' })
    expect(seenRequests.length).toBe(countBeforeDeny + 1)

    // 5. 隔离 Bot 工作会话：自动注入 isolated: true 标记，且即使 Full access 也走审批卡。
    askDecision = 'allow'
    const botRes = await callFor('bot-work-1', {
      selector: 'input[type="file"]',
      paths: ['/tmp/bot.pdf'],
    })
    expect(botRes.isError).not.toBe(true)
    expect(seenRequests.at(-1)?.isolated).toBe(true)

    // 6. answerOf 正确解析 needs_allow 携带的 upload，并拒绝畸形 upload 载荷。
    expect(
      answerOf(undefined, {
        code: 'needs_allow',
        message: 'Confirm upload',
        upload: {
          id: 'up-9',
          site: 'example.com',
          url: 'https://example.com/upload',
          files: [{ path: '/tmp/a.pdf', name: 'a.pdf', size: 123 }],
        },
      }),
    ).toEqual({
      error: {
        code: 'needs_allow',
        message: 'Confirm upload',
        upload: {
          id: 'up-9',
          site: 'example.com',
          url: 'https://example.com/upload',
          files: [{ path: '/tmp/a.pdf', name: 'a.pdf', size: 123 }],
        },
      },
    })
    expect(
      answerOf(undefined, {
        code: 'needs_allow',
        message: 'Bad upload payload',
        upload: { id: 'up-bad', site: 'example.com', url: 'https://example.com', files: [] },
      }),
    ).toMatchObject({ error: { code: 'invalid' } })

    // 7. 跨主机 DeviceBrowserCalls 直接拒绝 browser_upload_file 并引导 browser_ask_user。
    const send = vi.fn()
    const deviceCalls = new DeviceBrowserCalls({ send, servicePort: () => null })
    const crossHost = await deviceCalls.call('port-remote', {
      callId: 99,
      sessionId: 's-remote',
      tool: 'browser_upload_file',
      args: { selector: 'input[type="file"]', paths: ['/tmp/a.pdf'] },
      projectPath: '/repo',
    })
    expect('error' in crossHost && crossHost.error.code).toBe('unavailable')
    if ('error' in crossHost) expect(crossHost.error.message).toContain('browser_ask_user')
    expect(send).not.toHaveBeenCalled()

    // 8. SurfaceAccessEntry.browserUpload 经 isThreadEntry 校验通过，畸形记录被拒绝。
    expect(
      isThreadEntry({
        kind: 'surface_access',
        id: 'sa-1',
        surface: 'browser',
        targetId: 'up-1',
        targetName: 'gemini.google.com',
        browserUpload: {
          url: 'https://gemini.google.com/app',
          files: [{ path: '/tmp/a.pdf', name: 'a.pdf', size: 42 }],
        },
        decision: null,
        after: null,
      }),
    ).toBe(true)
    expect(
      isThreadEntry({
        kind: 'surface_access',
        id: 'sa-2',
        surface: 'browser',
        targetId: 'up-2',
        targetName: 'gemini.google.com',
        browserUpload: { url: 'https://gemini.google.com/app', files: [] },
        decision: null,
        after: null,
      }),
    ).toBe(false)
  })
})

describe('browser and terminal lifecycle guidance (#5907)', () => {
  it('documents reuse and cleanup expectations across guides, service instructions, and tool descriptions', async () => {
    const service = await everythingOn()
    const { instructions } = await rpc<{ instructions?: string }>(service, 'initialize', INITIALIZE)
    expect(instructions).toContain('browser_tabs (action: "close")')
    expect(instructions).toContain('reuse idle terminals')
    expect(instructions).toContain('terminal_stop close: true')

    const browserGuide = await rpc<CallToolResult>(service, 'tools/call', {
      name: GUIDE_TOOL,
      arguments: { topic: 'browser' },
    })
    const browserBody = browserGuide.content
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
    expect(browserBody).toContain('browser_tabs(action: "new")')
    expect(browserBody).toContain('browser_tabs(action: "close")')
    expect(browserBody).toContain('Kettu` tab group')
    expect(browserBody).toContain('Never close user-shared tabs')

    const terminalGuide = await rpc<CallToolResult>(service, 'tools/call', {
      name: GUIDE_TOOL,
      arguments: { topic: 'terminals' },
    })
    const terminalBody = terminalGuide.content
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
    expect(terminalBody).toContain('ordinary one-shot commands')
    expect(terminalBody).toContain('reusing the previous idle terminal')
    expect(terminalBody).toContain('terminal_stop(close: true)')

    const { tools } = await rpc<{ tools: Tool[] }>(service, 'tools/list', {})
    const byName = new Map(tools.map((tool) => [tool.name, tool.description ?? '']))
    expect(byName.get('browser_navigate')).toContain('reusing your active tab')
    expect(byName.get('browser_navigate')).toContain('keep_open')
    expect(byName.get('browser_navigate')).toContain('browser_tabs (action: "close")')
    expect(byName.get('browser_tabs')).toContain('Kettu tab group')
    expect(byName.get('browser_tabs')).toContain('keep_open: true')
    expect(byName.get('browser_tabs')).toContain('Never close user-shared tabs')
    expect(byName.get('terminal_run')).toContain('ordinary one-shot commands')
    expect(byName.get('terminal_run')).toContain('reusing the previous idle terminal')
    expect(byName.get('terminal_stop')).toContain('close temporary agent terminals')
  })
})

describe('on-demand browser verification guidance (#7489)', () => {
  it('recommends browser verification only for visible UI/interaction changes and lets project AGENTS.md override', async () => {
    const service = await everythingOn()

    for (const skills of [true, false]) {
      const prompt = service.guidePrompt(skills, 'all', false, true)
      expect(prompt).toContain('visible UI rendering or user interaction')
      expect(prompt).toContain('browser_navigate')
      expect(prompt).toContain('AGENTS.md')
      expect(prompt).toContain('take precedence')
      expect(prompt).not.toContain('even a small change')
      expect(prompt).not.toContain('check it rather than report that you did not')
    }

    const { instructions } = await rpc<{ instructions?: string }>(service, 'initialize', INITIALIZE)
    expect(instructions).toContain('visible UI or interaction changes')
    expect(instructions).toContain('AGENTS.md')
    expect(instructions).not.toContain('check it unasked')

    const browserGuide = await rpc<CallToolResult>(service, 'tools/call', {
      name: GUIDE_TOOL,
      arguments: { topic: 'browser' },
    })
    const browserBody = browserGuide.content
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
    expect(browserBody).toContain('visible UI rendering or user interaction')
    expect(browserBody).toContain('AGENTS.md')
    expect(browserBody).toContain('take precedence')
    expect(browserBody).not.toContain('Use it without being asked')

    const browserSkill = kettuSkills({
      computer: false,
      memory: false,
      market: false,
      extensions: false,
      suggest: false,
      passwords: false,
    }).find((skill) => skill.name === 'kettu-browser')
    expect(browserSkill?.description).toContain('visible UI rendering or user interaction')
    expect(browserSkill?.description).toContain('AGENTS.md')
    expect(browserSkill?.description).not.toContain('before you finish')

    const { tools } = await rpc<{ tools: Tool[] }>(service, 'tools/list', {})
    const navigateDesc = tools.find((tool) => tool.name === 'browser_navigate')?.description ?? ''
    expect(navigateDesc).toContain('visible UI or interaction changes')
    expect(navigateDesc).toContain('AGENTS.md')
    expect(navigateDesc).not.toContain('Check changed web pages here')
  })
})

describe('strict computerUse.enabled gating (#6145)', () => {
  it('hides all 12 computer_* tools, guide flags/topics, find_tools, call_kettu_tool, autoAllow, and direct calls when disabled', async () => {
    let computerEnabled = false
    const computerCall = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }))
    const deps = {
      log: () => {},
      plan: {},
      sessions: {},
      computer: {
        call: computerCall,
        enabled: () => computerEnabled,
      },
      libraryServer: (id: string) =>
        id === 'srv-ext'
          ? {
              id: 'srv-ext',
              name: 'ext',
              on: true,
              spec: { type: 'http', url: 'http://127.0.0.1:1/ext' },
            }
          : null,
      router: {
        tools: async () => [],
        call: async () => ({ content: [{ type: 'text' as const, text: 'ext' }] }),
        forget: () => {},
      },
    } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()

    // 1. Disabled: tools/list omits all 12 computer_* tools, guideFlags.computer is false,
    //    and prompts/instructions do not advertise computer use.
    const listedOff = await rpc<{ tools: Tool[] }>(service, 'tools/list', {})
    expect(listedOff.tools.some((tool) => tool.name.startsWith('computer_'))).toBe(false)
    expect(service.guideFlags.computer).toBe(false)
    expect(service.guidePrompt(true)).not.toContain('kettu-computer-use')
    expect(service.guidePrompt(false)).not.toContain('desktop apps')
    const initOff = await rpc<{ instructions?: string }>(service, 'initialize', INITIALIZE)
    expect(initOff.instructions).not.toContain('computer_*')

    const [serverOff] = service.servers('s-off', '/repo')
    expect(serverOff?.type).toBe('http')
    if (serverOff?.type === 'http') {
      expect(serverOff.autoAllow?.some((name) => name.startsWith('computer_'))).toBe(false)
      expect(serverOff.autoModeAllow?.some((name) => name.startsWith('computer_'))).toBe(false)
    }

    // 2. read_kettu_guide rejects topic "computer" when disabled.
    const guideOff = await rpc<CallToolResult>(service, 'tools/call', {
      name: GUIDE_TOOL,
      arguments: { topic: 'computer' },
    })
    expect(guideOff.isError).toBe(true)

    // 3. Gateway find_tools and call_kettu_tool hide and refuse all computer_* tools.
    const access = service.routerAccess('s-gw', '/repo', null)
    access?.gate(['srv-ext'])
    const [gwServer] = service.servers('s-gw', '/repo', 'core')
    const gwHeaders = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: gwServer?.type === 'http' ? gwServer.headers[0]!.value : '',
    }
    const gwCall = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(service.url!, {
        method: 'POST',
        headers: gwHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      })
      return ((await res.json()) as { result: CallToolResult }).result
    }
    const foundOff = await gwCall(FIND_TOOL, { query: 'computer' })
    const foundOffText = foundOff.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
    expect(foundOffText).not.toContain('computer_list_apps')
    expect(foundOffText).not.toContain('computer_click')

    const gatewayDescribeOff = await gwCall(GATEWAY_TOOL, { tool: 'computer_list_apps' })
    expect(gatewayDescribeOff.isError).toBe(true)
    const gatewayRunOff = await gwCall(GATEWAY_TOOL, {
      tool: 'computer_list_apps',
      arguments: {},
    })
    expect(gatewayRunOff.isError).toBe(true)

    // 4. Direct MCP tools/call to any computer_* tool returns an explicit unavailable error
    //    without invoking the computer service.
    const directOff = await rpc<CallToolResult>(service, 'tools/call', {
      name: 'computer_list_apps',
      arguments: {},
    })
    expect(directOff.isError).toBe(true)
    expect(directOff.structuredContent).toMatchObject({ code: 'unavailable' })
    expect(computerCall).not.toHaveBeenCalled()

    // 5. Re-enabling dynamically restores all 12 tools, guideFlags, gateway lookup, and execution.
    computerEnabled = true
    const listedOn = await rpc<{ tools: Tool[] }>(service, 'tools/list', {})
    const computerNames = listedOn.tools
      .map((tool) => tool.name)
      .filter((name) => name.startsWith('computer_'))
    expect(computerNames).toHaveLength(12)
    expect(service.guideFlags.computer).toBe(true)
    expect(service.guidePrompt(true)).toContain('kettu-computer-use')

    const guideOn = await rpc<CallToolResult>(service, 'tools/call', {
      name: GUIDE_TOOL,
      arguments: { topic: 'computer' },
    })
    expect(guideOn.isError).toBeUndefined()

    const directOn = await rpc<CallToolResult>(service, 'tools/call', {
      name: 'computer_list_apps',
      arguments: {},
    })
    expect(directOn.isError).toBeUndefined()
    expect(computerCall).toHaveBeenCalledTimes(1)
  })
})

describe('OpenCode FolderGrant lifecycle across close/reopen, Windows casing, and process exit (#6422)', () => {
  const SESSION_META_KEY = 'ai.opencode/sessionID'

  function makeFolderService(options: {
    platform?: 'win32' | 'darwin' | 'linux'
    sessionMap: Map<string, string>
    stepIds?: Set<string>
  }) {
    const stepIds = options.stepIds ?? new Set<string>()
    const forgotten: string[] = []
    const deps = {
      log: () => {},
      appVersion: '0.1.77',
      ...(options.platform ? { platform: options.platform } : {}),
      plan: {},
      sessions: {
        info: (id: string) => ({
          id,
          origin: stepIds.has(id) ? 'task' : 'user',
          startedBy: null,
          agentId: 'opencode',
        }),
      },
      sessionOf: (_proc: AgentProcess, externalId: string) =>
        options.sessionMap.get(externalId) ?? null,
      workflow: {
        library: { suggest: true, list: async () => [] },
        marketplace: { publicWorkflows: async () => ({ status: 'signed_out', items: [] }) },
        suggestions: {
          suggest: async () => {
            throw new Error('unused')
          },
          draft: async () => ({ problems: [] }),
          keep: async () => ({ problems: [] }),
        },
        report: async () => ({
          accepted: true,
          checks: [],
          next: { kind: 'end', end: 'done' },
          facts: null,
        }),
        pick: async () => ({ accepted: true, checks: [], next: { kind: 'start', steps: [] } }),
        isStep: (sessionId: string) => stepIds.has(sessionId),
        agentOf: () => 'opencode',
      },
      router: {
        handle: () => {},
        upgrade: () => {},
        upgradeEmpty: () => {},
        forget: (key: string) => forgotten.push(key),
        tools: async () => [],
        call: async () => ({ content: [] }),
      },
    } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    services.push(service)
    return { service, forgotten }
  }

  it('retains FolderGrant across last-session close and reopen without 401 while gating tools/call until a session rejoins', async () => {
    const sessionMap = new Map([
      ['oc-1', 's1'],
      ['oc-2', 's2'],
    ])
    const { service, forgotten } = makeFolderService({ sessionMap })
    await service.start()

    let resolveClosed!: () => void
    const proc: AgentProcess = {
      closed: new Promise<void>((resolve) => {
        resolveClosed = resolve
      }),
    }
    const headersOf = (srv: { headers: { name: string; value: string }[] }) =>
      Object.fromEntries(srv.headers.map((h) => [h.name, h.value]))

    const [first] = service.folderServers(proc, '/repo', 's1', 'tiered')
    if (!first || first.type !== 'http') throw new Error('Expected HTTP server')
    const authHeaders = headersOf(first)

    // Establish a stateful Streamable HTTP MCP session (as OpenCode does on mount).
    const initRes = await fetch(first.url, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INITIALIZE }),
    })
    expect(initRes.status).toBe(200)
    const mcpSessionId = initRes.headers.get('mcp-session-id')
    expect(mcpSessionId).toBeTruthy()
    await initRes.body?.cancel()

    // Close the only session in the folder while OpenCode stays running.
    service.revoke('s1')
    expect(forgotten).toHaveLength(0)

    // OpenCode's SSE GET reconnect with the mounted folder token must NOT get 401.
    const sseAbort = new AbortController()
    const sseRes = await fetch(first.url, {
      method: 'GET',
      headers: {
        ...authHeaders,
        Accept: 'text/event-stream',
        'Mcp-Session-Id': mcpSessionId!,
      },
      signal: sseAbort.signal,
    })
    expect(sseRes.status).toBe(200)
    sseAbort.abort()
    await sseRes.body?.cancel().catch(() => {})

    // While no session is active in the folder, tools/call for the closed session is refused.
    const blockedCall = await fetch(first.url, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': mcpSessionId!,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'list_workflows', arguments: {}, _meta: { [SESSION_META_KEY]: 'oc-1' } },
      }),
    })
    expect(blockedCall.status).toBe(200)
    const blockedBody = (await blockedCall.json()) as { error?: { message: string } }
    expect(blockedBody.error?.message).toContain('no session of this agent in this folder')

    // Reopening a new session in the same folder reuses the exact same FolderGrant token.
    const [reopened] = service.folderServers(proc, '/repo', 's2', 'tiered')
    if (!reopened || reopened.type !== 'http') throw new Error('Expected HTTP server')
    expect(headersOf(reopened).Authorization).toBe(authHeaders.Authorization)

    // The reopened session can call tools immediately over the existing MCP session.
    const okCall = await fetch(reopened.url, {
      method: 'POST',
      headers: {
        ...headersOf(reopened),
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': mcpSessionId!,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'list_workflows', arguments: {}, _meta: { [SESSION_META_KEY]: 'oc-2' } },
      }),
    })
    expect(okCall.status).toBe(200)
    const okBody = (await okCall.json()) as { result?: CallToolResult; error?: unknown }
    expect(okBody.error).toBeUndefined()
    expect(okBody.result?.isError).toBeUndefined()

    // When the OpenCode server process exits, the FolderGrant is cleanly revoked.
    resolveClosed()
    await new Promise((resolve) => setImmediate(resolve))
    expect(forgotten).toHaveLength(1)

    const getAfterExit = await fetch(first.url, {
      method: 'GET',
      headers: {
        ...authHeaders,
        Accept: 'text/event-stream',
        'Mcp-Session-Id': mcpSessionId!,
      },
    })
    expect(getAfterExit.status).toBe(401)

    const deleteAfterExit = await fetch(first.url, {
      method: 'DELETE',
      headers: {
        ...authHeaders,
        'Mcp-Session-Id': mcpSessionId!,
      },
    })
    expect(deleteAfterExit.status).toBe(204)

    // A newly started process in the same folder gets a fresh token.
    const proc2: AgentProcess = { closed: new Promise<void>(() => {}) }
    const [fresh] = service.folderServers(proc2, '/repo', 's2', 'tiered')
    if (!fresh || fresh.type !== 'http') throw new Error('Expected HTTP server')
    expect(headersOf(fresh).Authorization).not.toBe(authHeaders.Authorization)
  })

  it('reuses the retained FolderGrant across Windows drive-letter casing and separator variants after close/reopen', async () => {
    const sessionMap = new Map([
      ['oc-win-1', 'win-1'],
      ['oc-win-2', 'win-2'],
    ])
    const { service } = makeFolderService({ platform: 'win32', sessionMap })
    await service.start()

    const proc: AgentProcess = { closed: new Promise<void>(() => {}) }
    const headersOf = (srv: { headers: { name: string; value: string }[] }) =>
      Object.fromEntries(srv.headers.map((h) => [h.name, h.value]))

    const [first] = service.folderServers(proc, 'C:\\Work\\DemoRepo', 'win-1', 'tiered')
    if (!first || first.type !== 'http') throw new Error('Expected HTTP server')
    service.revoke('win-1')

    const [second] = service.folderServers(proc, 'c:/work/demorepo/', 'win-2', 'tiered')
    if (!second || second.type !== 'http') throw new Error('Expected HTTP server')
    expect(headersOf(second).Authorization).toBe(headersOf(first).Authorization)
  })

  it('retracts workflow step tools via tools/list_changed when the sole workflow step session leaves a FolderGrant', async () => {
    const stepIds = new Set(['step-only'])
    const sessionMap = new Map([['oc-step', 'step-only']])
    const { service } = makeFolderService({ stepIds, sessionMap })
    await service.start()

    const proc: AgentProcess = { closed: new Promise<void>(() => {}) }
    const headersOf = (srv: { headers: { name: string; value: string }[] }) =>
      Object.fromEntries(srv.headers.map((h) => [h.name, h.value]))

    const [stepSrv] = service.folderServers(proc, '/repo', 'step-only', 'tiered')
    if (!stepSrv || stepSrv.type !== 'http') throw new Error('Expected HTTP server')

    let notified = 0
    const client = new Client({ name: 'opencode-step-test', version: '1' })
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      notified++
    })
    const transport = new StreamableHTTPClientTransport(new URL(stepSrv.url), {
      requestInit: { headers: headersOf(stepSrv) },
    })
    await client.connect(transport)
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toContain('report_step')
      service.revoke('step-only')
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 10_000
        const check = () => {
          if (notified >= 1) return resolve()
          if (Date.now() > deadline) return reject(new Error('Expected tools/list_changed'))
          setTimeout(check, 10)
        }
        check()
      })
      expect((await client.listTools()).tools.map((t) => t.name)).not.toContain('report_step')
    } finally {
      await client.close()
    }
  })
})

describe('Gemini FunctionDeclaration inputSchema projection (#6548)', () => {
  const VALID_SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object'])

  function assertGeminiSchema(node: unknown, context: string): void {
    expect(typeof node === 'object' && node !== null && !Array.isArray(node), context).toBe(true)
    const schema = node as Record<string, unknown>
    expect(typeof schema.type, `${context}.type`).toBe('string')
    expect(VALID_SCALAR_TYPES.has(schema.type as string), `${context}.type`).toBe(true)
    for (const combinator of ['anyOf', 'oneOf', 'allOf', 'not']) {
      expect(schema[combinator], `${context}.${combinator}`).toBeUndefined()
    }
    if (schema.enum !== undefined) {
      expect(schema.type, `${context}.enum`).toBe('string')
      expect(Array.isArray(schema.enum), `${context}.enum`).toBe(true)
      const values = schema.enum as unknown[]
      expect(values.length, `${context}.enum`).toBeGreaterThan(0)
      for (const value of values) {
        expect(typeof value === 'string' && value.length > 0, `${context}.enum`).toBe(true)
      }
    }
    if (schema.type === 'array') {
      assertGeminiSchema(schema.items, `${context}.items`)
    }
    if (schema.properties && typeof schema.properties === 'object') {
      for (const [key, prop] of Object.entries(schema.properties as Record<string, unknown>)) {
        assertGeminiSchema(prop, `${context}.properties.${key}`)
      }
    }
    if (
      schema.additionalProperties &&
      typeof schema.additionalProperties === 'object' &&
      !Array.isArray(schema.additionalProperties)
    ) {
      assertGeminiSchema(schema.additionalProperties, `${context}.additionalProperties`)
    }
  }

  async function listWithGrant(
    service: ArtifactService,
    sessionId: string,
    listing: ToolListing,
    geminiSchema: boolean,
  ): Promise<Tool[]> {
    const [server] = service.servers(sessionId, '/repo', listing, false, true, false, geminiSchema)
    if (!server || server.type !== 'http') throw new Error('Expected HTTP server')
    const response = await fetch(server.url, {
      method: 'POST',
      headers: {
        ...Object.fromEntries(server.headers.map((header) => [header.name, header.value])),
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const body = (await response.json()) as { result: { tools: Tool[] } }
    return body.result.tools
  }

  it('projects tools/list inputSchemas when geminiSchema=true while keeping CORE_TOOLS and STEP_CORE_TOOLS within 16,800 bytes', async () => {
    const service = await everythingOn()

    const coreTools = await listWithGrant(service, 's-gemini-core', 'core', true)
    expect(coreTools.length).toBeGreaterThan(0)
    for (const tool of coreTools) {
      assertGeminiSchema(tool.inputSchema, `core:${tool.name}`)
    }
    const coreBytes = coreTools.reduce(
      (sum, tool) => sum + JSON.stringify(declared(tool)).length,
      0,
    )
    expect(coreBytes).toBeLessThanOrEqual(16_800)

    const listAgents = coreTools.find((tool) => tool.name === 'list_agents')!
    const listAgentsProps = listAgents.inputSchema.properties as Record<
      string,
      Record<string, unknown>
    >
    expect(listAgentsProps.host.type).toBe('string')
    expect(listAgentsProps.host.nullable).toBeUndefined()

    const startSession = coreTools.find((tool) => tool.name === 'start_session')!
    const startProps = startSession.inputSchema.properties as Record<
      string,
      Record<string, unknown>
    >
    expect(startProps.project.type).toBe('string')
    expect(startProps.project.nullable).toBe(true)
    expect(startProps.replaces).toEqual({
      type: 'array',
      items: { type: 'string' },
      description: 'Idle child id(s) to auto-archive.',
    })

    // Step-core tools under Gemini projection also stay valid and within 16,800 bytes.
    const stepService = new ArtifactService({
      log: () => {},
      appVersion: '0.1.77',
      plan: {},
      suggest: { note: () => true },
      sessions: {
        info: (id: string) => ({ id, origin: 'task', startedBy: null, agentId: 'antigravity' }),
      },
      memory: { service: { enabled: true } },
      market: { on: true },
      computer: { call: () => Promise.reject(new Error('not in this test')) },
      workflow: { library: { suggest: true }, isStep: () => true },
      genui: {},
      fileAccess: {},
      skills: { of: () => [] },
    } as unknown as ArtifactServiceDeps)
    services.push(stepService)
    await stepService.start()

    const stepTools = await listWithGrant(stepService, 's-gemini-step', 'core', true)
    for (const name of STEP_CORE_TOOLS) {
      expect(stepTools.map((tool) => tool.name)).toContain(name)
    }
    for (const tool of stepTools) {
      assertGeminiSchema(tool.inputSchema, `step:${tool.name}`)
    }
    const stepBytes = stepTools.reduce(
      (sum, tool) => sum + JSON.stringify(declared(tool)).length,
      0,
    )
    expect(stepBytes).toBeLessThanOrEqual(16_800)

    // On-demand gateway tool docs (`call_kettu_tool` without arguments) keep canonical JSON Schema.
    const [gwServer] = service.servers('s-gemini-core', '/repo', 'core', false, true, false, true)
    if (!gwServer || gwServer.type !== 'http') throw new Error('Expected HTTP server')
    const describedRes = await fetch(gwServer.url, {
      method: 'POST',
      headers: {
        ...Object.fromEntries(gwServer.headers.map((header) => [header.name, header.value])),
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: GATEWAY_TOOL, arguments: { tool: 'start_session' } },
      }),
    })
    const describedBody = (await describedRes.json()) as { result: CallToolResult }
    expect(texts(describedBody.result)).toContain('"type":["string","null"]')
  })

  it('preserves canonical JSON Schema when geminiSchema=false', async () => {
    const service = await everythingOn()
    const tools = await listWithGrant(service, 's-canonical', 'all', false)
    const startSession = tools.find((tool) => tool.name === 'start_session')!
    const startProps = startSession.inputSchema.properties as Record<
      string,
      Record<string, unknown>
    >
    expect(startProps.project.type).toEqual(['string', 'null'])
    expect(startProps.project.nullable).toBeUndefined()
  })

  it('applies Gemini projection over External MCP for Gemini/Antigravity clients and preserves canonical schema for other clients', async () => {
    const service = new ArtifactService({
      log: () => {},
      appVersion: '0.1.77',
      plan: {},
      suggest: { note: () => true },
      sessions: {},
      memory: { service: { enabled: true } },
      market: { on: true },
      extensions: {},
      settings: {},
      routines: {},
      mcp: {},
      bots: {},
      workflow: { library: { suggest: true }, isStep: () => false },
      skills: { of: () => [] },
    } as unknown as ArtifactServiceDeps)
    services.push(service)
    await service.start()
    const token = 'kettu_mcp_gemini_test_token_0123456789'
    const configured = await service.configureExternal(
      { enabled: true, httpEnabled: true, port: 0 },
      token,
    )
    expect(configured.error).toBeNull()
    const url = service.externalHttpUrl!

    const listAsClient = async (clientName: string): Promise<Tool[]> => {
      const client = new Client({ name: clientName, version: '1.0.0' })
      const transport = new StreamableHTTPClientTransport(new URL(url), {
        requestInit: {
          headers: {
            Authorization: `Bearer ${token}`,
            'X-Kettu-Project': '/repo',
          },
        },
      })
      await client.connect(transport)
      try {
        return (await client.listTools()).tools
      } finally {
        await client.close()
      }
    }

    for (const geminiClientName of ['gemini-cli', 'Antigravity CLI']) {
      const geminiTools = await listAsClient(geminiClientName)
      expect(geminiTools.length).toBeGreaterThan(0)
      for (const tool of geminiTools) {
        assertGeminiSchema(tool.inputSchema, `external(${geminiClientName}):${tool.name}`)
      }
      const startProps = geminiTools.find((tool) => tool.name === 'start_session')!.inputSchema
        .properties as Record<string, Record<string, unknown>>
      expect(startProps.project.type).toBe('string')
      expect(startProps.project.nullable).toBe(true)
    }

    const claudeTools = await listAsClient('claude-code')
    const claudeStartProps = claudeTools.find((tool) => tool.name === 'start_session')!.inputSchema
      .properties as Record<string, Record<string, unknown>>
    expect(claudeStartProps.project.type).toEqual(['string', 'null'])
    expect(claudeStartProps.project.nullable).toBeUndefined()
  })
})

describe('内置 MCP 与内置 Skills 彻底关闭后的上下文裁剪 (#6109)', () => {
  it('仅保留 genui 与 plan 时，各链路提示词、MCP instructions、工具清单与跨主题引用均不泄露已关闭能力', async () => {
    const onlyUiAndPlan: BuiltinMcpFilter = {
      disabledGroups: KETTU_BUILTIN_GROUPS.filter((group) => group !== 'genui' && group !== 'plan'),
    }
    const deps = {
      log: () => {},
      plan: {},
      suggest: { note: () => true },
      sessions: { info: () => ({ id: 's1', origin: 'user', startedBy: null }) },
      memory: { service: { enabled: true } },
      market: { on: true },
      extensions: {},
      computer: { call: () => Promise.reject(new Error('not in this test')) },
      workflow: { library: { suggest: true }, isStep: () => false },
      genui: {},
      decision: {},
      inbox: {},
      settings: {},
      routines: {},
      mcp: {},
      bots: {},
      fileAccess: {},
      skills: { of: (id: string) => (id === 'agy-1' ? [] : null) },
      builtinFilter: () => onlyUiAndPlan,
    } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()

    // 1. memory 能力组关闭时，同步汇报禁用并清空可用记忆工具
    expect(service.isMemoryGroupDisabled()).toBe(true)
    expect(service.memoryAccessFor('codex-1')).toBeNull()
    expect(service.memoryAccessFor('agy-1')).toBeNull()

    // 2. Codex (skills=true, tiered)：server.prompt、initialize instructions 与 tools/list 均只含 genui/plan
    const [codexServer] = service.servers('codex-1', '/repo', 'tiered', false, true, true)
    expect(codexServer?.type).toBe('http')
    if (codexServer?.type !== 'http') throw new Error('Expected HTTP server')
    expect(codexServer.prompt).toContain('kettu-genui')
    expect(codexServer.prompt).toContain(PLAN_PROMPT)
    for (const leaked of [
      'kettu-terminals',
      'kettu-browser',
      'kettu-artifacts',
      'kettu-sessions',
      'kettu-devices',
      'kettu-workflows',
      'kettu-bots',
      'browser_navigate',
      'call_kettu_tool',
      'your memory',
    ]) {
      expect(codexServer.prompt).not.toContain(leaked)
    }

    const codexHeaders = {
      ...Object.fromEntries(codexServer.headers.map((h) => [h.name, h.value])),
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    }
    const codexInit = (await (
      await fetch(codexServer.url, {
        method: 'POST',
        headers: codexHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INITIALIZE }),
      })
    ).json()) as { result: { instructions?: string } }
    const codexInstr = codexInit.result.instructions ?? ''
    for (const leaked of [
      'a web page',
      'a device',
      'a terminal',
      'an artifact comment',
      'another session',
      'password',
      'call_kettu_tool',
      'Memory:',
      'Terminals:',
    ]) {
      expect(codexInstr).not.toContain(leaked)
    }

    const codexList = (await (
      await fetch(codexServer.url, {
        method: 'POST',
        headers: codexHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      })
    ).json()) as { result: { tools: Tool[] } }
    const codexNames = codexList.result.tools.map((t) => t.name)
    expect(codexNames).toContain('render_ui')
    expect(codexNames).toContain('set_plan')
    expect(codexNames).not.toContain(GATEWAY_TOOL)
    expect(codexNames).not.toContain('terminal_run')
    expect(codexNames).not.toContain('remember')
    expect(codexNames).not.toContain('browser_navigate')

    // 3. Antigravity (skills=false, core)：guidePrompt 不再提及 memory；genui 指南不再提及 create_artifact / request_decision
    const [agyServer] = service.servers('agy-1', '/repo', 'core', 'marker', false, false)
    expect(agyServer?.type).toBe('http')
    if (agyServer?.type !== 'http') throw new Error('Expected HTTP server')
    const agyGuide = service.guidePrompt(false, 'core', 'marker', false, 'agy-1')
    expect(agyGuide).toContain('(genui)')
    expect(agyGuide).toContain('such as one a topic names')
    expect(agyGuide).not.toContain('or your memory')
    expect(agyGuide).not.toContain('terminals')
    expect(agyGuide).not.toContain('browser_navigate')

    const agyHeaders = {
      ...Object.fromEntries(agyServer.headers.map((h) => [h.name, h.value])),
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    }
    const agyInit = (await (
      await fetch(agyServer.url, {
        method: 'POST',
        headers: agyHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INITIALIZE }),
      })
    ).json()) as { result: { instructions?: string } }
    const agyInstr = agyInit.result.instructions ?? ''
    expect(agyInstr).toContain('In-session GenUI:')
    expect(agyInstr).toContain('Topic genui.')
    for (const leaked of [
      'a web page',
      'a device',
      'a terminal',
      'an artifact comment',
      'another session',
      'password',
      'Memory:',
      'Terminals:',
      'Browser:',
      'Artifacts:',
      'Sessions:',
    ]) {
      expect(agyInstr).not.toContain(leaked)
    }

    const genuiGuideRes = (await (
      await fetch(agyServer.url, {
        method: 'POST',
        headers: agyHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: GUIDE_TOOL, arguments: { topic: 'genui' } },
        }),
      })
    ).json()) as { result: CallToolResult }
    const genuiText = texts(genuiGuideRes.result)
    expect(genuiText).toContain('render_ui')
    expect(genuiText).not.toContain('create_artifact')
    expect(genuiText).not.toContain('request_decision')

    const termGuideRes = (await (
      await fetch(agyServer.url, {
        method: 'POST',
        headers: agyHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: GUIDE_TOOL, arguments: { topic: 'terminals' } },
        }),
      })
    ).json()) as { result: CallToolResult }
    expect(termGuideRes.result.isError).toBe(true)
    expect(texts(termGuideRes.result)).toBe('topic must be one of genui.')
  })

  it('全部内置能力组关闭时，清空 read_kettu_guide 与空网关 call_kettu_tool，且引导段不残留多余工具声明', async () => {
    const allOff: BuiltinMcpFilter = { disabledGroups: [...KETTU_BUILTIN_GROUPS] }
    const deps = {
      log: () => {},
      plan: {},
      sessions: { info: () => ({ id: 'child-1', origin: 'user', startedBy: 'parent-1' }) },
      memory: { service: { enabled: true } },
      builtinFilter: () => allOff,
    } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()

    const [server] = service.servers('child-1', '/repo', 'core', false, true, false)
    expect(server?.type).toBe('http')
    if (server?.type !== 'http') throw new Error('Expected HTTP server')
    expect(server.autoAllow).not.toContain(GUIDE_TOOL)
    expect(server.prompt).not.toContain('kettu MCP server')
    expect(server.prompt).not.toContain(GUIDE_TOOL)
    expect(server.prompt).not.toContain(GATEWAY_TOOL)
    expect(server.prompt).not.toContain('list_skills')
    expect(server.prompt).not.toContain(PLAN_PROMPT)

    const headers = {
      ...Object.fromEntries(server.headers.map((h) => [h.name, h.value])),
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    }
    const listed = (await (
      await fetch(server.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })
    ).json()) as { result: { tools: Tool[] } }
    expect(listed.result.tools).toEqual([])

    const init = (await (
      await fetch(server.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: INITIALIZE }),
      })
    ).json()) as { result: { instructions?: string } }
    const instr = init.result.instructions ?? ''
    expect(instr).not.toContain('Session scope:')
    expect(instr).not.toContain(GUIDE_TOOL)
    expect(instr).not.toContain('request_file_access')
    expect(instr).not.toContain('a terminal')

    const callGuideRes = (await (
      await fetch(server.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: GUIDE_TOOL, arguments: { topic: 'terminals' } },
        }),
      })
    ).json()) as { result: CallToolResult }
    expect(callGuideRes.result.isError).toBe(true)
    expect(texts(callGuideRes.result)).toBe('No Kettu guide topics are currently enabled.')
  })

  it('单独关闭内置 Skill 或单工具时，同步裁剪 read_kettu_guide 主题、跨主题指引与 memoryAccessFor', async () => {
    const disabledTools = ['terminal_run', 'remember', 'update_memory', 'forget_memory']
    const disabledBuiltinSkills = ['kettu-terminals', 'kettu-artifacts']
    const deps = {
      log: () => {},
      plan: {},
      sessions: {},
      memory: { service: { enabled: true } },
      builtinFilter: () => ({ disabledTools }),
      disabledBuiltinSkills: () => disabledBuiltinSkills,
    } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()

    // 1. 单独关闭 kettu-terminals / kettu-artifacts 后，非目录 Agent 的 read_kettu_guide 与引导段同步隐藏对应主题
    const { tools } = await rpc<{ tools: Tool[] }>(service, 'tools/list', {})
    const guide = tools.find((tool) => tool.name === GUIDE_TOOL)!
    const enumTopics = (guide.inputSchema.properties as { topic: { enum: string[] } }).topic.enum
    expect(enumTopics).not.toContain('terminals')
    expect(enumTopics).not.toContain('artifacts')
    expect(enumTopics).not.toContain('files')
    expect(enumTopics).not.toContain('canvas')
    expect(enumTopics).not.toContain('runtime')
    expect(enumTopics).toContain('browser')

    const nonSkillGuide = service.guidePrompt(false, 'all', false, true)
    expect(nonSkillGuide).not.toContain('terminals')
    expect(nonSkillGuide).not.toContain('(artifacts)')

    // 2. terminal_run 单关后，browser 指南不再引导到 Kettu 终端，MCP instructions 不再提及 terminal_run 或已关主题
    const browserGuide = await rpc<CallToolResult>(service, 'tools/call', {
      name: GUIDE_TOOL,
      arguments: { topic: 'browser' },
    })
    expect(texts(browserGuide)).not.toContain('terminal the user sees')
    expect(texts(browserGuide)).not.toContain('topic `terminals`')

    const init = await rpc<{ instructions?: string }>(service, 'initialize', INITIALIZE)
    expect(init.instructions).not.toContain('terminal_run')
    expect(init.instructions).not.toContain('Topic terminals.')
    expect(init.instructions).not.toContain('Topic artifacts;')

    // 3. 记忆仅关闭写工具时仍保留只读工具集，不误判为整组关闭
    expect(service.isMemoryGroupDisabled()).toBe(false)
    expect(service.memoryAccessFor()).toEqual({
      read: true,
      list: true,
      write: false,
      update: false,
      forget: false,
    })
  })

  it('exposes bot-only memory tools strictly to Bot sessions when enabled is false and botEnabled is true (#6496)', async () => {
    const state = { enabled: false, botEnabled: true }
    const deps = {
      log: () => {},
      plan: {},
      sessions: {
        info: (sessionId: string) => {
          if (sessionId === 'bot-main-1') return { origin: 'bot_main', startedBy: null }
          if (sessionId === 'bot-work-1') return { origin: 'bot_work', startedBy: null }
          if (sessionId === 'bot-routine-1') {
            return { origin: 'routine', startedBy: null, botId: 'bot-1' }
          }
          return { origin: 'user', startedBy: null }
        },
      },
      memory: {
        service: {
          get enabled() {
            return state.enabled
          },
          get botEnabled() {
            return state.botEnabled
          },
          listsNothing: async () => true,
        },
        projectOf: () => '/repo',
        botOf: (caller: { sessionId: string }) =>
          caller.sessionId.startsWith('bot-') ? 'bot-1' : null,
        written: () => {},
        proposed: () => 'added',
        agentOf: () => 'claude-code',
      },
    } as unknown as ArtifactServiceDeps
    const service = new ArtifactService(deps)
    services.push(service)
    await service.start()

    const rpcFor = async <T>(sessionId: string, method: string, params: unknown): Promise<T> => {
      const [server] = service.servers(sessionId, '/repo')
      if (!server || server.type !== 'http') throw new Error('expected http server')
      const headers = Object.fromEntries(server.headers.map((h) => [h.name, h.value]))
      const res = await fetch(server.url, {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      const body = (await res.json()) as { result: T }
      return body.result
    }
    const listFor = async (sessionId: string): Promise<Tool[]> =>
      (await rpcFor<{ tools: Tool[] }>(sessionId, 'tools/list', {})).tools

    // Regular session: no memory tools, no memory guide hint, no memory autoAllow, null access.
    const regularTools = await listFor('user-1')
    expect(regularTools.some((tool) => tool.name === 'remember')).toBe(false)
    expect(regularTools.some((tool) => tool.name === 'list_memories')).toBe(false)
    expect(service.memoryAccessFor('user-1')).toBeNull()
    expect(service.guidePrompt(false, 'core', false, true, 'user-1')).not.toContain(
      'or your memory names',
    )
    const regularInit = await rpcFor<{ instructions?: string }>('user-1', 'initialize', INITIALIZE)
    expect(regularInit.instructions).not.toContain('Memory:')
    const [regularServer] = service.servers('user-1', '/repo')
    expect(regularServer?.type === 'http' ? regularServer.autoAllow : []).not.toContain('remember')

    // External MCP: no memory tools when global/project memory is off.
    expect(service.externalTools().some((tool) => tool.name === 'remember')).toBe(false)

    // Bot sessions (bot_main, bot_work, Bot routine): receive bot-only narrowed memory tools + directTools.
    for (const sid of ['bot-main-1', 'bot-work-1', 'bot-routine-1']) {
      const botTools = await listFor(sid)
      const remember = botTools.find((tool) => tool.name === 'remember')
      expect(remember).toBeDefined()
      const layer = (remember!.inputSchema.properties as Record<string, Record<string, unknown>>)
        .layer
      expect(layer?.enum).toEqual(['bot'])
      expect(layer?.default).toBe('bot')
      expect(service.memoryAccessFor(sid)).toEqual({
        read: true,
        list: true,
        write: true,
        update: true,
        forget: true,
      })
      expect(service.guidePrompt(false, 'core', false, true, sid)).toContain('or your memory names')
      const botInit = await rpcFor<{ instructions?: string }>(sid, 'initialize', INITIALIZE)
      expect(botInit.instructions).toContain('Memory:')
      const [botServer] = service.servers(sid, '/repo')
      expect(botServer?.type === 'http' ? botServer.autoAllow : []).toContain('remember')
      expect(await service.directToolsForSession(sid)).toEqual(
        expect.arrayContaining(['remember', 'read_memory', 'update_memory', 'forget_memory']),
      )
    }

    // Turning botEnabled off as well removes memory tools from Bot sessions too.
    state.botEnabled = false
    await service.notifyMemoryConfigChanged()
    const botToolsOff = await listFor('bot-main-1')
    expect(botToolsOff.some((tool) => tool.name === 'remember')).toBe(false)
    expect(service.memoryAccessFor('bot-main-1')).toBeNull()
    expect(service.guidePrompt(false, 'core', false, true, 'bot-main-1')).not.toContain(
      'or your memory names',
    )
    const botInitOff = await rpcFor<{ instructions?: string }>(
      'bot-main-1',
      'initialize',
      INITIALIZE,
    )
    expect(botInitOff.instructions).not.toContain('Memory:')
  })

  it('tracks whether a session own-server MCP grant has received any authenticated request', async () => {
    const service = await started()

    // No grant yet -> null.
    expect(service.hasSessionConnected('s-1')).toBeNull()

    // Router-only grant (own = false) -> null.
    expect(service.routerAccess('s-router', '/repo', null)).not.toBeNull()
    expect(service.hasSessionConnected('s-router')).toBeNull()

    // Own-server grant issued, before any HTTP request -> false.
    const [server] = service.servers('s-1', '/repo')
    if (!server || server.type !== 'http') throw new Error('expected http MCP server')
    expect(service.hasSessionConnected('s-1')).toBe(false)

    // Authenticated HTTP request reaches /mcp -> true.
    const headers = Object.fromEntries(server.headers.map((h) => [h.name, h.value]))
    const res = await fetch(server.url, {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'antigravity-client', version: '1.6.0' },
        },
      }),
    })
    expect(res.ok).toBe(true)
    expect(service.hasSessionConnected('s-1')).toBe(true)

    // Revoking clears the grant -> null; issuing a fresh grant resets to false.
    service.revoke('s-1')
    expect(service.hasSessionConnected('s-1')).toBeNull()
    service.servers('s-1', '/repo')
    expect(service.hasSessionConnected('s-1')).toBe(false)
  })
})
