import { describe, expect, it } from 'vitest'
import { mcpCallOf, mcpCallsOf, workflowToolOfTitle } from './mcp-call'

describe('mcpCallOf', () => {
  it("reads Claude Code's names for Kettu's and other servers' tools", () => {
    expect(mcpCallOf('mcp__kettu__change_settings')).toEqual({
      server: 'kettu',
      tool: 'change_settings',
      direct: true,
    })
    expect(mcpCallOf('mcp__github__get_issue')).toEqual({
      server: 'github',
      tool: 'get_issue',
      direct: true,
    })
    expect(mcpCallOf('mcp__claude-in-chrome__tabs_context')).toEqual({
      server: 'claude-in-chrome',
      tool: 'tabs_context',
      direct: true,
    })
  })

  it("reads the hosts' server: tool titles in English and Chinese", () => {
    const call = { server: 'kettu', tool: 'find_settings', direct: true }
    expect(mcpCallOf('kettu: find_settings')).toEqual(call)
    expect(mcpCallOf('kettu：find_settings')).toEqual(call)
    expect(mcpCallOf('  kettu : find_settings ')).toEqual(call)
  })

  it('reads the tools of plugins, whose names may hold digits', () => {
    for (const title of [
      'mcp__kettu__s3__list_files',
      'kettu: s3__list_files',
      'kettu_s3__list_files',
    ]) {
      expect(mcpCallOf(title), title).toEqual({
        server: 'kettu',
        tool: 's3__list_files',
        direct: true,
      })
    }
  })

  it("reads other agents' spellings of Kettu's tools", () => {
    expect(mcpCallOf('kettu_read_memory')).toEqual({
      server: 'kettu',
      tool: 'read_memory',
      direct: true,
    })
    expect(mcpCallOf('kettu/read_memory')?.direct).toBe(true)
    expect(mcpCallOf('kettu.read_memory')).toEqual({
      server: 'kettu',
      tool: 'read_memory',
      direct: false,
    })
  })

  it('names no tool for other titles', () => {
    for (const title of [
      'find_settings',
      'Read src/app.ts',
      'github: get_issue',
      'mcp__kettu__',
      'mcp____tool',
      'mcp__kettu__find settings',
      'Run pnpm test',
      'README.md',
      '',
    ]) {
      expect(mcpCallOf(title), title).toBeNull()
    }
  })
})

describe('mcpCallsOf', () => {
  it("reads a script's list of calls only when every part is one", () => {
    expect(mcpCallsOf('kettu.find_settings, kettu.read_memory')?.map((c) => c.tool)).toEqual([
      'find_settings',
      'read_memory',
    ])
    expect(mcpCallsOf('mcp__kettu__list_sessions')?.map((c) => c.tool)).toEqual(['list_sessions'])
    expect(mcpCallsOf('kettu.find_settings, github.search')).toBeNull()
    expect(mcpCallsOf('Read a.ts, b.ts')).toBeNull()
  })
})

describe('workflowToolOfTitle', () => {
  it('recognizes Kettu workflow card tools across every harness title format', () => {
    for (const title of [
      'mcp__kettu__suggest_workflow',
      'kettu: suggest_workflow',
      'kettu：suggest_workflow',
      'kettu_suggest_workflow',
      'kettu.suggest_workflow',
      'kettu/suggest_workflow',
      'mcp_kettu_suggest_workflow',
      'suggest_workflow',
      'kettu.list_workflows, kettu.suggest_workflow',
    ]) {
      expect(workflowToolOfTitle(title), title).toBe('start')
    }
    expect(workflowToolOfTitle('mcp__kettu__create_workflow')).toBe('create')
    expect(workflowToolOfTitle('kettu: report_step')).toBe('report')
    expect(workflowToolOfTitle('kettu：pick_step_agents')).toBe('pick')
  })

  it('ignores non-workflow tools and identically named tools on other servers', () => {
    for (const title of [
      'mcp__other__suggest_workflow',
      'mcp__other__report_step',
      'mcp__kettu__list_workflows',
      'Read workflow.yaml',
      '',
    ]) {
      expect(workflowToolOfTitle(title), title).toBeNull()
    }
  })

  it('识别 OMP 等通过 shell 包装调用的 Kettu 工作流卡片工具', () => {
    expect(
      workflowToolOfTitle(
        "$ mcp__kettu_suggest_workflow --workflow-id 'draft:abcdefgh1234' --title 'My flow'",
      ),
    ).toBe('start')
    expect(
      workflowToolOfTitle("$ mcp__kettu_create_workflow --name 'Flow' --definition 'steps: []'"),
    ).toBe('create')
    expect(workflowToolOfTitle('$ mcp__kettu_report_step --outcome done --note "all green"')).toBe(
      'report',
    )
    expect(workflowToolOfTitle("$ mcp__kettu_pick_step_agents --picks '[]'")).toBe('pick')
    // 兼容双下划线与单下划线前缀及前置环境变量赋值。
    expect(workflowToolOfTitle('$ FOO=1 mcp__kettu__suggest_workflow --workflow-id draft:1')).toBe(
      'start',
    )
    expect(workflowToolOfTitle('$ mcp_kettu_suggest_workflow --workflow-id draft:1')).toBe('start')
    // 多命令拼接时取最后一个有效的工作流卡片工具，且引号内的分号或 --help 不影响判定。
    expect(
      workflowToolOfTitle(
        "$ mcp__kettu_create_workflow --name 'Demo' && mcp__kettu_suggest_workflow --workflow-id 'draft:1' --task 'run cmd --help; echo ok'",
      ),
    ).toBe('start')
    expect(
      workflowToolOfTitle(
        "$ mcp__kettu_create_workflow --help; mcp__kettu_suggest_workflow --workflow-id 'draft:1'",
      ),
    ).toBe('start')
    expect(
      workflowToolOfTitle("$ mcp__kettu_suggest_workflow --workflow-id 'draft:1' && echo done"),
    ).toBe('start')
  })

  it('排除 --help 探测与普通 shell 命令，避免误渲染工作流卡片', () => {
    for (const title of [
      '$ mcp__kettu_suggest_workflow --help',
      '$ mcp__kettu_create_workflow -h',
      '$ mcp__kettu_suggest_workflow --help && mcp__kettu_create_workflow --help',
      '$ mcp__other_suggest_workflow --workflow-id draft:1',
      '$ mcp__kettu_list_workflows --all',
      '$ echo mcp__kettu_suggest_workflow',
      '$ cat workflow-suggestions.json',
      '$ grep wfs-abcdefgh1234 state.json',
    ]) {
      expect(workflowToolOfTitle(title), title).toBeNull()
    }
  })
})
