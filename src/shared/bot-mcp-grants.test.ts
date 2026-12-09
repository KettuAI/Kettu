import { describe, expect, it } from 'vitest'
import {
  isValidBotMcpServerName,
  isValidBotMcpToolName,
  resolveBotMcpToolTarget,
} from './bot-mcp-grants'

describe('resolveBotMcpToolTarget', () => {
  it('validates server and tool identifiers and rejects wildcards', () => {
    expect(isValidBotMcpServerName('magpie')).toBe(true)
    expect(isValidBotMcpServerName('github-enterprise_1')).toBe(true)
    expect(isValidBotMcpServerName('*')).toBe(false)
    expect(isValidBotMcpServerName('magpie*')).toBe(false)
    expect(isValidBotMcpServerName('')).toBe(false)

    expect(isValidBotMcpToolName('yunxiao__get_current_user')).toBe(true)
    expect(isValidBotMcpToolName('issues.list')).toBe(true)
    expect(isValidBotMcpToolName('yunxiao__*')).toBe(false)
    expect(isValidBotMcpToolName('*')).toBe(false)
    expect(isValidBotMcpToolName('a b')).toBe(false)
  })

  it('resolves direct MCP tool calls from structured mcpTool or title', () => {
    expect(
      resolveBotMcpToolTarget({
        mcpTool: { server: 'github', tool: 'list_issues' },
      }),
    ).toEqual({ server: 'github', tool: 'list_issues' })

    expect(
      resolveBotMcpToolTarget({
        title: 'mcp__linear__get_issue',
        toolKind: 'other',
      }),
    ).toEqual({ server: 'linear', tool: 'get_issue' })

    expect(
      resolveBotMcpToolTarget({
        title: 'linear: get_issue',
        toolKind: 'other',
      }),
    ).toEqual({ server: 'linear', tool: 'get_issue' })
  })

  it('ignores non-MCP built-in tools and Kettu built-in tools', () => {
    expect(
      resolveBotMcpToolTarget({
        title: 'Bash',
        toolKind: 'execute',
        rawInput: JSON.stringify({ command: 'ls' }),
      }),
    ).toBeNull()

    expect(
      resolveBotMcpToolTarget({
        mcpTool: { server: 'kettu', tool: 'start_session' },
      }),
    ).toBeNull()

    expect(
      resolveBotMcpToolTarget({
        mcpTool: {
          server: 'kettu',
          tool: 'call_kettu_tool',
          rawInput: { tool: 'register_project', arguments: { path: '/tmp/repo' } },
        },
      }),
    ).toBeNull()
  })

  it('unwraps Kettu gateway forwarding for concrete third-party MCP tools', () => {
    expect(
      resolveBotMcpToolTarget({
        mcpTool: {
          server: 'kettu',
          tool: 'call_kettu_tool',
          rawInput: { server: 'github', tool: 'list_issues', arguments: { state: 'open' } },
        },
      }),
    ).toEqual({ server: 'github', tool: 'list_issues' })

    expect(
      resolveBotMcpToolTarget({
        mcpTool: {
          server: 'kettu',
          tool: 'call_kettu_tool',
          rawInput: { tool: 'mcp__github__get_pull_request', arguments: { number: 42 } },
        },
      }),
    ).toEqual({ server: 'github', tool: 'get_pull_request' })

    expect(
      resolveBotMcpToolTarget({
        title: 'mcp__kettu__call_kettu_tool',
        toolKind: 'other',
        rawInput: JSON.stringify({
          tool: 'mcp__magpie__call_tool',
          arguments: { name: 'yunxiao__get_current_user', arguments: {} },
        }),
      }),
    ).toEqual({ server: 'magpie', tool: 'yunxiao__get_current_user' })
  })

  it('resolves Magpie/router call_tool to the exact routed sub-tool (distinguishing read vs write)', () => {
    const readTarget = resolveBotMcpToolTarget({
      mcpTool: {
        server: 'magpie',
        tool: 'call_tool',
        rawInput: { name: 'yunxiao__get_current_user', arguments: {} },
      },
    })
    const writeTarget = resolveBotMcpToolTarget({
      mcpTool: {
        server: 'magpie',
        tool: 'call_tool',
        rawInput: { name: 'yunxiao__create_workitem', arguments: { title: 'Bug' } },
      },
    })
    expect(readTarget).toEqual({ server: 'magpie', tool: 'yunxiao__get_current_user' })
    expect(writeTarget).toEqual({ server: 'magpie', tool: 'yunxiao__create_workitem' })
    expect(readTarget).not.toEqual(writeTarget)

    // Also supports explicit server + tool pair inside router args, bound to the router MCP server.
    expect(
      resolveBotMcpToolTarget({
        mcpTool: {
          server: 'router',
          tool: 'invoke_tool',
          rawInput: { server: 'yunxiao', tool: 'get_issue', args: { id: '1' } },
        },
      }),
    ).toEqual({ server: 'router', tool: 'yunxiao__get_issue' })
  })

  it('refuses blanket auto-allow for run_code, missing args, wildcards, and multi-tool batches', () => {
    expect(
      resolveBotMcpToolTarget({
        mcpTool: {
          server: 'magpie',
          tool: 'run_code',
          rawInput: { code: 'await callTool("yunxiao__get_current_user", {})' },
        },
      }),
    ).toBeNull()

    expect(
      resolveBotMcpToolTarget({
        title: 'mcp__magpie__execute_code',
        toolKind: 'other',
        rawInput: JSON.stringify({ code: '1 + 1' }),
      }),
    ).toBeNull()

    // call_tool without concrete target name -> null
    expect(
      resolveBotMcpToolTarget({
        mcpTool: { server: 'magpie', tool: 'call_tool', rawInput: {} },
      }),
    ).toBeNull()

    // call_tool with wildcard -> null
    expect(
      resolveBotMcpToolTarget({
        mcpTool: { server: 'magpie', tool: 'call_tool', rawInput: { name: 'yunxiao__*' } },
      }),
    ).toBeNull()

    // Multi-tool batch payload -> null
    expect(
      resolveBotMcpToolTarget({
        mcpTool: {
          server: 'magpie',
          tool: 'call_tool',
          rawInput: {
            name: 'yunxiao__get_current_user',
            calls: [{ name: 'yunxiao__delete_issue' }],
          },
        },
      }),
    ).toBeNull()
  })
})
