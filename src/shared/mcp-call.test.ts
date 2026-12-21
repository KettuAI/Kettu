import { describe, expect, it } from 'vitest'
import {
  displayMcpCallsOf,
  isMcpToolDisplay,
  mcpCallOf,
  mcpToolSummaryOf,
  parseJsonToolInput,
  workflowToolOfCall,
} from './mcp-call'

describe('mcp-call display and JSON helpers', () => {
  it('parses serialized JSON object tool inputs without matching shell commands', () => {
    expect(parseJsonToolInput('{}')).toEqual({})
    expect(parseJsonToolInput('{\n  "query": "test"\n}')).toEqual({ query: 'test' })
    expect(parseJsonToolInput('pnpm test')).toBeNull()
    expect(parseJsonToolInput('{ echo hi; }')).toBeNull()
    expect(parseJsonToolInput('curl -d \'{"a":1}\' https://example.com')).toBeNull()
    expect(parseJsonToolInput('[1, 2]')).toBeNull()
    expect(parseJsonToolInput(undefined)).toBeNull()
  })

  it('resolves canonical and legacy Antigravity MCP titles for display without relaxing security parsers', () => {
    expect(displayMcpCallsOf('mcp__github__list_issues')).toEqual({
      calls: [{ server: 'github', tool: 'list_issues', direct: true }],
      allowKettuLookup: true,
    })

    expect(displayMcpCallsOf('Run mcp_github_list_issues', '{}')).toEqual({
      calls: [{ server: 'github', tool: 'list_issues', direct: true }],
      allowKettuLookup: true,
    })

    expect(displayMcpCallsOf('Run mcp__playwright__browser_tabs', '{}')).toEqual({
      calls: [{ server: 'playwright', tool: 'browser_tabs', direct: true }],
      allowKettuLookup: true,
    })

    expect(
      displayMcpCallsOf(
        'Run call_mcp_tool',
        JSON.stringify({ ServerName: 'figma', ToolName: 'get_file', Arguments: {} }),
      ),
    ).toEqual({
      calls: [{ server: 'figma', tool: 'get_file', direct: true }],
      allowKettuLookup: true,
      unwrappedArgs: {},
    })

    expect(
      displayMcpCallsOf(
        'Run call_mcp_tool',
        JSON.stringify({
          ServerName: 'kettu',
          ToolName: 'call_kettu_tool',
          Arguments: { server: 'linear', tool: 'list_issues', arguments: { team: 'ENG' } },
        }),
      ),
    ).toEqual({
      calls: [{ server: 'linear', tool: 'list_issues', direct: true }],
      allowKettuLookup: true,
      unwrappedArgs: { team: 'ENG' },
    })

    // Unverified legacy flat `Run mcp_kettu_*` never enables Kettu tool lookup or workflow spoofing.
    expect(displayMcpCallsOf('Run mcp_kettu_suggest_workflow')).toEqual({
      calls: [{ server: 'kettu', tool: 'suggest_workflow', direct: true }],
      allowKettuLookup: false,
    })
    expect(mcpCallOf('Run mcp_kettu_suggest_workflow')).toBeNull()
    expect(workflowToolOfCall('Run mcp_kettu_suggest_workflow')).toBeNull()
    expect(workflowToolOfCall('mcp__kettu_suggest__workflow')).toBeNull()
    expect(workflowToolOfCall('kettu__evil: suggest_workflow')).toBeNull()
  })

  it('identifies MCP display entries accurately without matching shell commands', () => {
    expect(isMcpToolDisplay({ title: 'mcp__github__list_issues', rawInput: '{}' })).toBe(true)
    expect(isMcpToolDisplay({ title: 'Run mcp_github_list_issues', rawInput: '{}' })).toBe(true)
    expect(isMcpToolDisplay({ title: 'Run call_mcp_tool', rawInput: '{}' })).toBe(true)
    expect(isMcpToolDisplay({ title: 'echo hi', rawInput: 'echo hi' })).toBe(false)
    expect(isMcpToolDisplay({ title: 'Run pnpm test', rawInput: 'pnpm test' })).toBe(false)
  })

  it('extracts explicit non-redundant toolSummary values and ignores arbitrary arguments', () => {
    expect(
      mcpToolSummaryOf(JSON.stringify({ owner: 'a', toolSummary: 'List open issues' }), [
        'list_issues',
      ]),
    ).toBe('List open issues')
    expect(
      mcpToolSummaryOf(
        JSON.stringify({
          ServerName: 'github',
          ToolName: 'list_issues',
          Arguments: { toolSummary: 'Fetch issues' },
        }),
        ['list_issues'],
      ),
    ).toBe('Fetch issues')
    expect(mcpToolSummaryOf(JSON.stringify({ toolSummary: 'list_issues' }), ['list_issues'])).toBe(
      null,
    )
    expect(mcpToolSummaryOf(JSON.stringify({ secret: 'top-secret' }))).toBeNull()
    expect(mcpToolSummaryOf('{}')).toBeNull()
  })
})
