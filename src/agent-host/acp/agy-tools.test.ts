import type * as acp from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import { newTurnScope } from '../session-updates'
import {
  agyMcpOrigin,
  formatAgyMcpTitle,
  fromAgy,
  resolveAgyMcpIdentity,
  unwrapAgyMcpTool,
} from './agy-tools'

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

    const shaped = fromAgy(unwrapAgyMcpTool(raw, scope))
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

    // Longer known server starting with `kettu_` takes precedence over `kettu`.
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
    expect(fromAgy(unwrapAgyMcpTool(doubleUnderscore, scope))).toMatchObject({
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
    expect(fromAgy(unwrapAgyMcpTool(metaFlat, scope))).toMatchObject({
      title: 'mcp__github__get_me',
      kind: 'other',
    })

    const titleOnly: AgyUpdate = {
      toolCallId: 'm4',
      title: 'Run mcp_chrome-devtools_list_pages',
      kind: 'execute',
      rawInput: {},
    }
    expect(fromAgy(unwrapAgyMcpTool(titleOnly, scope))).toMatchObject({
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
    expect(fromAgy(mcpWithCommandLine)).toMatchObject({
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
