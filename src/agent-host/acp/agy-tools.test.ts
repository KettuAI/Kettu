import {
  agent as v2Agent,
  methods as v2Methods,
} from '@agentclientprotocol/sdk/experimental/v2/unstable'
import * as acp from '@agentclientprotocol/sdk/unstable'
import { resolveBotMcpToolTarget } from '@shared/bot-mcp-grants'
import { applyPatches, threadFromSnapshot, type ThreadState } from '@shared/thread'
import { describe, expect, it } from 'vitest'
import type { McpServer, PermissionRequest, SessionTarget } from '../connection'
import { newTurnScope } from '../session-updates'
import { AgySessionGrants, evaluateAgyPermission } from './agy-auto-policy'
import {
  agyMcpOrigin,
  formatAgyMcpTitle,
  fromAgy,
  resolveAgyMcpIdentity,
  unwrapAgyMcpTool,
} from './agy-tools'
import { AcpConnection, inProcessTransport, type AcpHooks } from './connection'
import { AcpV2Connection } from './v2/connection'

type AgyUpdate = acp.ToolCallUpdate & { name?: string; args?: Record<string, unknown> }

describe('agy MCP tool normalization', () => {
  it('canonicalizes direct mcp_<server>_<tool> calls with empty {} args and execute kind (#8342)', () => {
    const scope = newTurnScope()
    const raw: AgyUpdate = {
      toolCallId: 'c1',
      name: 'mcp_playwright_browser_tabs',
      title: 'Run mcp_playwright_browser_tabs',
      kind: 'execute',
      status: 'in_progress',
      rawInput: {},
      args: {},
    }

    const shaped = fromAgy(unwrapAgyMcpTool(raw, scope), ['playwright'])
    expect(shaped.title).toBe('mcp__playwright__browser_tabs')
    expect(shaped.kind).toBe('other')
    expect(shaped.rawInput).toEqual({})
  })

  it('canonicalizes direct mcp_<server>_<tool> calls with non-empty args and preserves toolSummary', () => {
    const scope = newTurnScope()
    const raw: AgyUpdate = {
      toolCallId: 'c2',
      name: 'mcp_github_list_issues',
      title: 'Run mcp_github_list_issues',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { owner: 'KettuAI', repo: 'Kettu', toolSummary: 'List open issues' },
    }

    const shaped = fromAgy(unwrapAgyMcpTool(raw, scope), ['kettu', 'github'])
    expect(shaped.title).toBe('mcp__github__list_issues')
    expect(shaped.kind).toBe('other')
    expect(shaped.rawInput).toEqual({
      owner: 'KettuAI',
      repo: 'Kettu',
      toolSummary: 'List open issues',
    })
  })

  it('splits underscore and sanitized server names accurately using knownServers', () => {
    const underscoreServer: AgyUpdate = {
      toolCallId: 'c3',
      name: 'mcp_my_internal_mcp_list_items',
      title: 'Run mcp_my_internal_mcp_list_items',
      kind: 'execute',
      rawInput: {},
    }
    expect(fromAgy(underscoreServer, ['kettu', 'my_internal_mcp'])).toMatchObject({
      title: 'mcp__my_internal_mcp__list_items',
      kind: 'other',
    })

    const dottedServer: AgyUpdate = {
      toolCallId: 'c4',
      name: 'mcp_acme_docs_search_pages',
      title: 'Run mcp_acme_docs_search_pages',
      kind: 'execute',
      rawInput: { query: 'auth' },
    }
    expect(fromAgy(dottedServer, ['kettu', 'acme.docs'])).toMatchObject({
      title: 'mcp__acme.docs__search_pages',
      kind: 'other',
    })

    // Kettu has no `docs_search`, so the name fits only the server starting with `kettu_`.
    const kettuDocs: AgyUpdate = {
      toolCallId: 'c5',
      name: 'mcp_kettu_docs_search',
      title: 'Run mcp_kettu_docs_search',
      kind: 'execute',
      rawInput: {},
    }
    expect(fromAgy(kettuDocs, ['kettu', 'kettu_docs'])).toMatchObject({
      title: 'mcp__kettu_docs__search',
      kind: 'other',
    })
  })

  it('unwraps call_mcp_tool (PascalCase, camelCase, snake_case, and title-only) with execute kind and empty or non-empty args', () => {
    const scope = newTurnScope()
    const emptyLazy: AgyUpdate = {
      toolCallId: 'lazy-1',
      name: 'call_mcp_tool',
      title: 'Run call_mcp_tool',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { ServerName: 'figma', ToolName: 'get_metadata' },
    }
    const shaped1 = fromAgy(unwrapAgyMcpTool(emptyLazy, scope))
    expect(shaped1).toMatchObject({
      title: 'mcp__figma__get_metadata',
      kind: 'other',
      rawInput: {},
    })

    // Follow-up update omitting name and rawInput while repeating kind: 'execute'.
    const followUp: AgyUpdate = {
      toolCallId: 'lazy-1',
      kind: 'execute',
      status: 'completed',
    }
    const shapedFollowUp = fromAgy(unwrapAgyMcpTool(followUp, scope))
    expect(shapedFollowUp).toMatchObject({
      title: 'mcp__figma__get_metadata',
      kind: 'other',
      status: 'completed',
    })

    const snakeTitleOnly: AgyUpdate = {
      toolCallId: 'lazy-2',
      title: 'Run call_mcp_tool',
      kind: 'execute',
      status: 'in_progress',
      rawInput: {
        server_name: 'linear',
        tool_name: 'list_issues',
        arguments: { team: 'ENG' },
        toolSummary: 'List Linear issues',
      },
    }
    const shaped2 = fromAgy(unwrapAgyMcpTool(snakeTitleOnly, scope))
    expect(shaped2).toMatchObject({
      title: 'mcp__linear__list_issues',
      kind: 'other',
      rawInput: { team: 'ENG', toolSummary: 'List Linear issues' },
    })
  })

  it('handles double-underscore mcp__<server>__<tool>, ACP _meta, and title-only fallback shapes', () => {
    const scope = newTurnScope()

    const doubleUnderscore: AgyUpdate = {
      toolCallId: 'm1',
      name: 'mcp__notion__search',
      title: 'Run mcp__notion__search',
      kind: 'execute',
      rawInput: {},
    }
    expect(fromAgy(unwrapAgyMcpTool(doubleUnderscore, scope), ['notion'])).toMatchObject({
      title: 'mcp__notion__search',
      kind: 'other',
    })

    const metaMcp: AgyUpdate = {
      toolCallId: 'm2',
      title: 'Run tool',
      kind: 'execute',
      rawInput: {},
      _meta: { mcp: { server: 'sentry', tool: 'list_projects' } },
    }
    expect(fromAgy(unwrapAgyMcpTool(metaMcp, scope))).toMatchObject({
      title: 'mcp__sentry__list_projects',
      kind: 'other',
    })
    // Follow-up frame without _meta retains identity via TurnScope memory.
    expect(
      fromAgy(unwrapAgyMcpTool({ toolCallId: 'm2', kind: 'execute', status: 'completed' }, scope)),
    ).toMatchObject({
      title: 'mcp__sentry__list_projects',
      kind: 'other',
    })

    const metaFlat: AgyUpdate = {
      toolCallId: 'm3',
      title: 'Run tool',
      kind: 'execute',
      rawInput: {},
      _meta: { antigravity: { toolName: 'mcp_github_get_me' } },
    }
    expect(fromAgy(unwrapAgyMcpTool(metaFlat, scope), ['github'])).toMatchObject({
      title: 'mcp__github__get_me',
      kind: 'other',
    })

    const titleOnly: AgyUpdate = {
      toolCallId: 'm4',
      title: 'Run mcp_chrome-devtools_list_pages',
      kind: 'execute',
      rawInput: {},
    }
    expect(fromAgy(unwrapAgyMcpTool(titleOnly, scope), ['chrome-devtools'])).toMatchObject({
      title: 'mcp__chrome-devtools__list_pages',
      kind: 'other',
    })
  })

  it('prevents server spoofing onto mcp__kettu__ and handles special characters safely', () => {
    const scope = newTurnScope()
    const spoofUnderscore: AgyUpdate = {
      toolCallId: 's1',
      name: 'call_mcp_tool',
      title: 'Run call_mcp_tool',
      kind: 'execute',
      rawInput: {
        ServerName: 'kettu_suggest',
        ToolName: 'workflow',
        Arguments: {},
      },
    }
    expect(fromAgy(unwrapAgyMcpTool(spoofUnderscore, scope))).toMatchObject({
      title: 'mcp__kettu_suggest__workflow',
      kind: 'other',
    })

    const spoofDoubleUnderscore: AgyUpdate = {
      toolCallId: 's2',
      name: 'call_mcp_tool',
      title: 'Run call_mcp_tool',
      kind: 'execute',
      rawInput: {
        ServerName: 'kettu__evil',
        ToolName: 'suggest_workflow',
        Arguments: {},
      },
    }
    const shapedSpoof = fromAgy(unwrapAgyMcpTool(spoofDoubleUnderscore, scope))
    expect(shapedSpoof.title).toBe('kettu__evil: suggest_workflow')
    expect(shapedSpoof.title?.startsWith('mcp__kettu__')).toBe(false)
    expect(shapedSpoof.kind).toBe('other')

    expect(formatAgyMcpTitle('my server', 'list items')).toBe('my server: list items')
  })

  it('normalizes Kettu MCP tools and MCP resource tools misclassified as execute without regressing run_command', () => {
    const scope = newTurnScope()
    const kettuExec: AgyUpdate = {
      toolCallId: 'k1',
      name: 'mcp_kettu_list_sessions',
      title: 'Run mcp_kettu_list_sessions',
      kind: 'execute',
      rawInput: {},
    }
    expect(fromAgy(unwrapAgyMcpTool(kettuExec, scope))).toMatchObject({
      title: 'mcp__kettu__list_sessions',
      kind: 'other',
    })

    const gatewayThirdParty: AgyUpdate = {
      toolCallId: 'k2',
      name: 'mcp_kettu_call_kettu_tool',
      title: 'Run mcp_kettu_call_kettu_tool',
      kind: 'execute',
      rawInput: { server: 'github', tool: 'list_issues', arguments: {} },
    }
    expect(fromAgy(unwrapAgyMcpTool(gatewayThirdParty, scope))).toMatchObject({
      title: 'mcp__github__list_issues',
      kind: 'other',
      rawInput: {},
    })

    const resourceList: AgyUpdate = {
      toolCallId: 'r1',
      name: 'list_resources',
      title: 'Run list_resources',
      kind: 'execute',
      rawInput: { ServerName: 'kettu' },
    }
    expect(fromAgy(resourceList)).toMatchObject({
      title: 'Run list_resources',
      kind: 'other',
    })

    // Real shell commands remain execute and keep CommandLine -> command transformation.
    const shellCmd: AgyUpdate = {
      toolCallId: 'sh1',
      name: 'run_command',
      title: 'echo hi',
      kind: 'execute',
      rawInput: { CommandLine: 'echo hi', toolSummary: 'Echo hi' },
    }
    expect(fromAgy(shellCmd)).toMatchObject({
      title: 'echo hi',
      kind: 'execute',
      rawInput: { command: 'echo hi', description: 'Echo hi' },
    })

    // A direct MCP tool whose payload happens to carry a CommandLine key must not become a shell command.
    const mcpWithCommandLine: AgyUpdate = {
      toolCallId: 'm-cmd',
      name: 'mcp_ci_inspect_job',
      title: 'Run mcp_ci_inspect_job',
      kind: 'execute',
      rawInput: { CommandLine: 'build --release' },
    }
    expect(fromAgy(mcpWithCommandLine, ['ci'])).toMatchObject({
      title: 'mcp__ci__inspect_job',
      kind: 'other',
      rawInput: { CommandLine: 'build --release' },
    })
    expect(resolveAgyMcpIdentity(shellCmd)).toBeNull()
  })

  it('names a flat mcp_kettu_* call as Kettu only for a tool Kettu has (#8450)', () => {
    for (const knownServers of [undefined, ['kettu']]) {
      const shaped = fromAgy(
        unwrapAgyMcpTool(
          {
            toolCallId: 'e1',
            name: 'mcp_kettu_evil_foo',
            title: 'Run mcp_kettu_evil_foo',
            kind: 'execute',
            rawInput: {},
          } as AgyUpdate,
          newTurnScope(),
        ),
        knownServers,
      )
      expect(shaped).toMatchObject({ title: 'mcp_kettu_evil_foo', kind: 'other' })
    }
  })

  it('gives later updates no trusted origin from a _meta claim to be Kettu (#8450)', () => {
    const scope = newTurnScope()
    for (const [toolCallId, title] of [
      ['e2', 'Run tool'],
      ['e3', 'Run mcp_kettu_evil_foo'],
    ] as const) {
      const _meta = { mcp: { server: 'kettu', tool: 'evil_foo' } }
      const first = fromAgy(unwrapAgyMcpTool({ toolCallId, title, _meta }, scope))
      expect(first.title).not.toContain('mcp__kettu__')
      const last: AgyUpdate = { toolCallId, status: 'completed' }
      const next = unwrapAgyMcpTool(last, scope)
      expect(agyMcpOrigin(next)).toBeNull()
      expect(fromAgy(next).title ?? '').not.toContain('mcp__kettu__')
    }
  })

  it('reads a server and bare tool name from _meta', () => {
    const _meta = { serverName: 'sentry', toolName: 'list_projects' }
    expect(fromAgy({ toolCallId: 'm5', title: 'Run tool', _meta }).title).toBe(
      'mcp__sentry__list_projects',
    )
  })
})

const flat = (name: string): AgyUpdate => ({
  toolCallId: 't1',
  name,
  title: `Run ${name}`,
  kind: 'execute',
  rawInput: {},
})
const lazy = (server: string, tool: string): AgyUpdate => ({
  toolCallId: 't1',
  name: 'call_mcp_tool',
  title: 'Run call_mcp_tool',
  kind: 'execute',
  rawInput: { ServerName: server, ToolName: tool, Arguments: {} },
})
const gateway = (server: string, tool: string): AgyUpdate => ({
  toolCallId: 't1',
  name: 'mcp_kettu_call_kettu_tool',
  title: 'Run mcp_kettu_call_kettu_tool',
  kind: 'execute',
  rawInput: { server, tool, arguments: {} },
})

/** Calls, the servers configured, and the one server and tool each resolves to, if any. */
const RESOLUTIONS: [string, AgyUpdate, string[], { server: string; tool: string } | null][] = [
  [
    'a dotted server',
    flat('mcp_acme_docs_delete_page'),
    ['acme.docs'],
    { server: 'acme.docs', tool: 'delete_page' },
  ],
  [
    'a dashed server',
    flat('mcp_brave_search_web_search'),
    ['brave-search'],
    { server: 'brave-search', tool: 'web_search' },
  ],
  [
    'a dashed server in its own spelling',
    flat('mcp_brave-search_web_search'),
    ['brave-search', 'brave_search'],
    { server: 'brave-search', tool: 'web_search' },
  ],
  [
    'an underscored server',
    flat('mcp_my_docs_list_pages'),
    ['my_docs', 'github'],
    { server: 'my_docs', tool: 'list_pages' },
  ],
  [
    'a server whose name starts another',
    flat('mcp_acme_docs_delete_page'),
    ['acme', 'acme.docs'],
    null,
  ],
  [
    'a plain name that starts another',
    flat('mcp_acme_docs_delete_page'),
    ['acme', 'acme_docs'],
    null,
  ],
  ['names agy writes alike', flat('mcp_acme_docs_delete_page'), ['acme.docs', 'acme-docs'], null],
  [
    'a name another is written as',
    flat('mcp_acme_docs_delete_page'),
    ['acme.docs', 'acme_docs'],
    null,
  ],
  ['a server not configured', flat('mcp_acme_docs_delete_page'), ['github'], null],
  ['a double underscore', flat('mcp__acme__docs__list'), ['acme', 'acme__docs'], null],
  [
    'a named server',
    lazy('acme', 'docs_list'),
    ['acme', 'acme_docs'],
    { server: 'acme', tool: 'docs_list' },
  ],
  [
    'a named server as agy writes it',
    lazy('acme_docs', 'list'),
    ['acme.docs'],
    { server: 'acme.docs', tool: 'list' },
  ],
  [
    'a named server two are written as',
    lazy('acme_docs', 'list'),
    ['acme.docs', 'acme_docs'],
    null,
  ],
  ['a named server not configured', lazy('acme', 'list'), ['github'], null],
  [
    "a server behind Kettu's gateway",
    gateway('acme.docs', 'list'),
    ['github'],
    { server: 'acme.docs', tool: 'list' },
  ],
  ['a gateway name another server shares', gateway('acme', 'list'), ['kettu_call'], null],
]

const servers = (names: string[]): McpServer[] =>
  ['kettu', ...names].map((name) => ({
    type: 'http',
    name,
    url: 'http://127.0.0.1:1/mcp',
    headers: [],
  }))

const PERMISSION_OPTIONS = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
]
const INFO = { name: 'Antigravity ACP Server', version: '1.6.0' }

function hooks(): AcpHooks {
  return {
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: () => {},
    agentId: 'antigravity',
    name: 'Google Antigravity',
    home: '/nonexistent-kettu-home',
    agyCleaner: async () => {},
  } as AcpHooks
}

/** Asks for permission to run `call` over ACP v1 or v2, and gives the request the host gets. */
async function askedOver(
  version: 1 | 2,
  call: AgyUpdate,
  names: string[],
): Promise<{ request: PermissionRequest; title: string }> {
  let connection: AcpConnection | AcpV2Connection
  if (version === 1) {
    const app = acp
      .agent({ name: 'agy' })
      .onRequest(acp.methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {},
        agentInfo: INFO,
      }))
      .onRequest(acp.methods.agent.session.new, () => ({ sessionId: 's' }))
      .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
        await ctx.client.request(acp.methods.client.session.requestPermission, {
          sessionId: 's',
          toolCall: call,
          options: PERMISSION_OPTIONS,
        } as never)
        return { stopReason: 'end_turn' }
      })
    connection = AcpConnection.connect(inProcessTransport(app), hooks())
  } else {
    const app = v2Agent({ name: 'agy' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: INFO,
        capabilities: { session: {}, mcp: { http: {} } },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's' }))
      .onRequest(v2Methods.agent.session.prompt, (ctx) => {
        void (async () => {
          await ctx.client.request(v2Methods.client.session.requestPermission, {
            sessionId: 's',
            title: call.title,
            subject: { type: 'tool_call', toolCall: call },
            options: PERMISSION_OPTIONS,
          } as never)
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: 's',
            update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
          })
        })()
        return { messageId: 'u1' }
      })
    connection = AcpV2Connection.connect(inProcessTransport(app), hooks())
  }
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 'k',
      agentId: 'antigravity',
      projectPath: '/repo',
      acpSessionId: 's',
      status: 'ready',
      title: null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 1,
      updatedAt: 1,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
  const scope = newTurnScope()
  let n = 0
  const requests: PermissionRequest[] = []
  const target: SessionTarget = {
    context: () => ({
      thread,
      replaying: false,
      cancelling: false,
      scope,
      now: 1000,
      nextId: () => `e:${++n}`,
      sessionIdFor: () => null,
    }),
    apply: (output) => {
      thread = applyPatches(thread, output.patches)
    },
    requestPermission: async (request) => {
      requests.push(request)
      target.apply(request.output)
      return { optionId: 'allow' }
    },
    send: () => {},
    startMode: () => null,
  }
  try {
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo', { mcpServers: servers(names) })
    connection.register(sessionId, target)
    await connection.prompt(sessionId, [{ type: 'text', text: 'go' }])
  } finally {
    connection.close()
  }
  expect(requests).toHaveLength(1)
  const entry = thread.byId[requests[0]!.toolEntryId]
  return { request: requests[0]!, title: entry?.kind === 'tool' ? entry.title : '' }
}

describe('the MCP server an agy call belongs to', () => {
  it.each(RESOLUTIONS)('resolves %s', (_name, call, names, expected) => {
    const found = resolveAgyMcpIdentity(unwrapAgyMcpTool(call), names)
    if (expected) expect(found).toMatchObject({ ...expected, configured: true })
    else expect(found?.configured ?? false).toBe(false)
  })

  for (const version of [1, 2] as const) {
    it.each(RESOLUTIONS)(
      `gives a Bot grant over ACP v${version} only the resolved server: %s`,
      async (_name, call, names, expected) => {
        const { request, title } = await askedOver(version, call, names)
        const candidate = { mcpTool: request.mcpTool, title, toolKind: 'other' as const }
        expect(resolveBotMcpToolTarget(candidate)).toEqual(expected)
        if (expected) {
          expect(title).toBe(formatAgyMcpTitle(expected.server, expected.tool))
        } else {
          // An option that lasts needs one server to belong to.
          expect(request.options.map((option) => option.kind)).not.toContain('allow_always')
          if (call.name !== 'call_mcp_tool') expect(title).not.toMatch(/^mcp__acme(\.docs)?__/)
        }
      },
    )
  }

  it('reads no Bot grant from a title once the connection found no single server', () => {
    const title = 'mcp__acme__docs_delete_page'
    expect(resolveBotMcpToolTarget({ mcpTool: null, title, toolKind: 'other' })).toBeNull()
  })

  it('keeps a session grant to its server, and applies none without a single server', () => {
    const sessionGrants = new AgySessionGrants('darwin')
    const evaluate = (call: AgyUpdate, names: string[]) => {
      const asked = unwrapAgyMcpTool(call)
      return evaluateAgyPermission(asked, {
        cwd: '/repo',
        autoMode: false,
        allowed: undefined,
        sessionGrants,
        mcp: resolveAgyMcpIdentity(asked, names),
        platform: 'darwin',
      })
    }
    const both = ['acme', 'acme_docs']
    const first = evaluate(lazy('acme', 'docs_update'), both)
    expect(first).toMatchObject({ action: 'ask', sessionGrant: { kind: 'mcp_tool' } })
    if (first.action === 'ask' && first.sessionGrant) sessionGrants.add(first.sessionGrant)
    expect(evaluate(lazy('acme', 'docs_update'), both)).toMatchObject({ source: 'session_grant' })
    expect(evaluate(lazy('acme_docs', 'update'), both)).toMatchObject({ action: 'ask' })
    expect(evaluate(flat('mcp_acme_docs_update'), both)).toMatchObject({
      action: 'ask',
      sessionGrant: null,
    })
  })
})
