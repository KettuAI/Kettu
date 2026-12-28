import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { describe, expect, it } from 'vitest'
import { carryOf, turnTokens } from '@shared/mcp-insight'
import { AGY_LAZY_MCP_VERSION, agySupportsLazyMcp, findTools, type Findable } from './tool-gateway'

function makeTool(name: string, description: string, title?: string): Tool {
  return {
    name,
    ...(title ? { title } : {}),
    description,
    inputSchema: { type: 'object', properties: {} },
  }
}

describe('agySupportsLazyMcp', () => {
  it('enables native lazy MCP on Antigravity >= 1.5.26 (including added profiles)', () => {
    expect(AGY_LAZY_MCP_VERSION).toBe('1.5.26')
    expect(agySupportsLazyMcp('antigravity', '1.5.26')).toBe(true)
    expect(agySupportsLazyMcp('antigravity', 'v1.6.4')).toBe(true)
    expect(agySupportsLazyMcp('antigravity~team', '1.6.4')).toBe(true)
    expect(agySupportsLazyMcp('antigravity', '1.5.25')).toBe(false)
    expect(agySupportsLazyMcp('antigravity', '1.5.14')).toBe(false)
    expect(agySupportsLazyMcp('antigravity', null)).toBe(false)
    expect(agySupportsLazyMcp('antigravity', undefined)).toBe(false)
    expect(agySupportsLazyMcp('opencode', '1.6.4')).toBe(false)
  })
})

describe('carryOf', () => {
  it('reports names carry for deferred agents including Antigravity >= 1.5.26', () => {
    expect(carryOf('antigravity', true, false)).toBe('gateway')
    expect(carryOf('antigravity', false, true)).toBe('names')
    expect(carryOf('antigravity', false, false)).toBe('full')
    expect(carryOf('claude-code', false)).toBe('names')

    const tools = [
      { name: 'list_issues', summary: 'List issues', bytes: 2000, tags: [], off: false },
    ]
    expect(turnTokens(tools, carryOf('antigravity', false, true), 'linear')).toBeLessThan(
      turnTokens(tools, 'full', 'linear'),
    )
  })
})

describe('findTools', () => {
  const catalog: Findable[] = [
    { server: null, tool: makeTool('report_problem', 'Draft a bug report for Kettu itself.') },
    { server: null, tool: makeTool('set_plan', 'Set a step-by-step plan for the task.') },
    {
      server: 'linear',
      tool: makeTool('create_issue', 'Create a new ticket in a workspace team.', 'Create Issue'),
    },
    {
      server: 'linear',
      tool: makeTool('list_issues', 'List tickets assigned to a team or cycle.'),
    },
    {
      server: 'github',
      tool: makeTool('open_pull_request', 'Open a PR against a target repository branch.'),
    },
    {
      server: 'postgres-prod',
      tool: makeTool('run_sql', 'Execute a read-only SQL query against the database.'),
    },
  ]

  function resultText(query: unknown): string {
    const res = findTools(query, catalog)
    return res.content
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
  }

  it('matches gated tools by MCP server name even when the server name is absent from tool text', () => {
    const text = resultText('linear')
    expect(text).toContain('server "linear", tool "create_issue"')
    expect(text).toContain('server "linear", tool "list_issues"')
  })

  it('splits camelCase and punctuation tokens cleanly', () => {
    expect(resultText('listIssues')).toContain('server "linear", tool "list_issues"')
    expect(resultText('linear/create_issue')).toContain('server "linear", tool "create_issue"')
    expect(resultText('postgres.sql')).toContain('server "postgres-prod", tool "run_sql"')
  })

  it('falls back to ranked partial matches for multi-word queries with no full match', () => {
    const text = resultText('linear create issue details')
    const lines = text.split('\n')
    expect(lines[0]).toContain('server "linear", tool "create_issue"')
    expect(text).toContain('server "linear", tool "list_issues"')
  })

  it('keeps single identifier queries strict so omitted tools do not match unrelated tools', () => {
    const text = resultText('report_step')
    expect(text).toContain('No tool has report step.')
    expect(text).toContain('Available MCP servers: linear, github, postgres-prod.')
    expect(text).not.toContain('report_problem')
  })

  it('rejects punctuation-only queries without matching every tool', () => {
    const text = resultText('---')
    expect(text).toBe('No tool has ---.')
  })
})
