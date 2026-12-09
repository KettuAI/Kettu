import { describe, expect, it } from 'vitest'
import type { ToolEntry } from '@shared/thread'
import {
  reportOf,
  suggestionFallbackName,
  workflowCardOf,
  workflowToolOf,
} from '@renderer/features/session/entries/workflow-tools'

function makeToolEntry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: 'tool',
    id: 't:1',
    title: 'mcp__kettu__suggest_workflow',
    toolKind: 'other',
    status: 'completed',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
    ...overrides,
  }
}

describe('workflow-tools', () => {
  it('识别通过 call_kettu_tool 间接调用的 suggest_workflow 并解析内层参数与卡片', () => {
    const entry = makeToolEntry({
      title: 'mcp__kettu__call_kettu_tool',
      rawInput: JSON.stringify({
        tool: 'suggest_workflow',
        arguments: { workflow_id: 'draft:abcdefgh1234', title: '发布流水线' },
      }),
      content: [
        {
          type: 'markdown',
          markdown: 'The user sees your suggestion in card wfs-qj3hwdco2h54 and decides.',
        },
      ],
    })
    expect(workflowToolOf(entry)).toBe('start')
    expect(workflowCardOf(entry)).toBe('start')
    expect(suggestionFallbackName(entry)).toBe('发布流水线')
  })

  it('通过 call_kettu_tool 调用 report_step 时读取内层 outcome 参数', () => {
    const entry = makeToolEntry({
      title: 'kettu: call_kettu_tool',
      rawInput: JSON.stringify({
        tool: 'report_step',
        arguments: { outcome: 'approved', summary: 'All checks passed' },
      }),
      structured: { accepted: true, checks: [], next: { kind: 'done' } },
    })
    expect(workflowToolOf(entry)).toBe('report')
    expect(workflowCardOf(entry)).toBe('report')
    expect(reportOf(entry).outcome).toBe('approved')
  })

  it('排除仅查询 schema 或第三方 server 的 call_kettu_tool 调用', () => {
    const describeOnly = makeToolEntry({
      title: 'mcp__kettu__call_kettu_tool',
      rawInput: JSON.stringify({ tool: 'suggest_workflow' }),
      content: [{ type: 'markdown', markdown: 'wfs-qj3hwdco2h54' }],
    })
    const thirdParty = makeToolEntry({
      title: 'mcp__kettu__call_kettu_tool',
      rawInput: JSON.stringify({
        server: 'thirdparty',
        tool: 'suggest_workflow',
        arguments: { workflow_id: 'wf-1' },
      }),
      content: [{ type: 'markdown', markdown: 'wfs-qj3hwdco2h54' }],
    })
    expect(workflowCardOf(describeOnly)).toBeNull()
    expect(workflowCardOf(thirdParty)).toBeNull()
  })
})
