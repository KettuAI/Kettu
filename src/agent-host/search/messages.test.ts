import { describe, expect, it } from 'vitest'
import type { ThreadEntry, ToolEntry } from '@shared/thread'
import { messageChanges, messageText } from './messages'

function makeTool(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: 'tool',
    id: 'tool-1',
    title: 'Tool call',
    toolKind: 'other',
    status: 'completed',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
    ...overrides,
  }
}

describe('search message extraction for plan and tool entries', () => {
  it('extracts pending plan card markdown and marks it globally searchable', () => {
    const entry = makeTool({
      id: 'plan-pending',
      title: 'ExitPlanMode',
      toolKind: 'switch_mode',
      status: 'in_progress',
      planVersion: 1,
      permission: {
        requestId: 'req-1',
        options: [{ id: 'approve', name: 'Approve', kind: 'allow_once' }],
        plan: {
          markdown: '# Migration Plan\n\nAdd rollback checkpoint before schema v4.',
          previous: null,
        },
      },
    })

    expect(messageText(entry)).toContain('Migration Plan')
    expect(messageText(entry)).toContain('rollback checkpoint')
    const { upserts, removed } = messageChanges([{ pos: 2, entry }])
    expect(removed).toEqual([])
    expect(upserts).toHaveLength(1)
    expect(upserts[0]).toMatchObject({
      pos: 2,
      entryId: 'plan-pending',
      role: 'agent',
    })
    expect(upserts[0]!.global).not.toBe(false)
  })

  it('extracts settled plan card markdown and revision feedback note', () => {
    const entry = makeTool({
      id: 'plan-settled',
      title: 'Plan',
      toolKind: 'switch_mode',
      status: 'completed',
      planVersion: 2,
      content: [
        {
          type: 'markdown',
          markdown: '## Rollout Steps\n1. Backfill search index\n2. Enable toggle',
        },
      ],
      permissionResult: {
        optionId: 'keep',
        kind: 'reject_once',
        note: 'Please preserve canary pacing',
      },
    })

    const text = messageText(entry)
    expect(text).toContain('Backfill search index')
    expect(text).toContain('Please preserve canary pacing')
    const { upserts } = messageChanges([{ pos: 4, entry }])
    expect(upserts).toHaveLength(1)
    expect(upserts[0]!.global).not.toBe(false)
  })

  it('extracts question and elicitation card content for global and in-session search', () => {
    const pendingAsk = makeTool({
      id: 'ask-pending',
      permission: {
        requestId: 'req-ask',
        options: [],
        questions: [
          {
            header: 'Storage',
            question: 'Which cache backend should we target?',
            multiSelect: false,
            options: [{ label: 'SQLite WAL', description: 'Local embedded store' }],
            allowsText: true,
            secret: false,
          },
        ],
      },
    })
    const answeredAsk = makeTool({
      id: 'ask-done',
      question: 'Choose deployment target',
      permissionResult: {
        optionId: 'opt-1',
        kind: 'allow_once',
        questions: [
          {
            question: 'Choose deployment target',
            answered: true,
            answer: 'Staging cluster west',
          },
        ],
      },
    })
    const formCard = makeTool({
      id: 'form-done',
      elicitation: { server: 'billing-mcp', kind: 'form' },
      permissionResult: {
        optionId: 'submit',
        kind: 'allow_once',
        fields: [{ title: 'Invoice prefix', value: 'ACME-2026' }],
      },
    })

    expect(messageText(pendingAsk)).toContain('Which cache backend')
    expect(messageText(pendingAsk)).toContain('SQLite WAL')
    expect(messageText(answeredAsk)).toContain('Staging cluster west')
    expect(messageText(formCard)).toContain('billing-mcp')
    expect(messageText(formCard)).toContain('ACME-2026')

    const { upserts } = messageChanges([
      { pos: 1, entry: pendingAsk },
      { pos: 2, entry: answeredAsk },
      { pos: 3, entry: formCard },
    ])
    expect(upserts).toHaveLength(3)
    for (const row of upserts) expect(row.global).not.toBe(false)
  })

  it('extracts ordinary tool title, input, locations, markdown output, and diff changes as in-session only', () => {
    const bashTool = makeTool({
      id: 'tool-bash',
      title: 'Run tests',
      toolKind: 'execute',
      description: 'Execute search suite',
      rawInput: 'pnpm vitest run src/agent-host/search',
      content: [{ type: 'markdown', markdown: 'FAIL expected 1 to equal 2' }],
    })
    const editTool = makeTool({
      id: 'tool-edit',
      title: 'Edit file',
      toolKind: 'edit',
      locations: [{ path: '/repo/src/search.ts', line: 10 }],
      content: [
        {
          type: 'diff',
          path: '/repo/src/search.ts',
          oldText: 'line1\nline2\noldToken\nline4\nline5',
          newText: 'line1\nline2\nnewToken\nline4\nline5',
        },
      ],
    })

    expect(messageText(bashTool)).toContain('Execute search suite')
    expect(messageText(bashTool)).toContain('pnpm vitest run')
    expect(messageText(bashTool)).toContain('FAIL expected 1 to equal 2')
    expect(messageText(editTool)).toContain('/repo/src/search.ts')
    expect(messageText(editTool)).toContain('oldToken')
    expect(messageText(editTool)).toContain('newToken')

    const { upserts } = messageChanges([
      { pos: 5, entry: bashTool },
      { pos: 6, entry: editTool },
    ])
    expect(upserts).toHaveLength(2)
    expect(upserts[0]!.global).toBe(false)
    expect(upserts[1]!.global).toBe(false)
  })

  it('excludes completed artifact write tool calls that are hidden behind artifact cards', () => {
    const hiddenArtifactWrite = makeTool({
      id: 'tool-art-write',
      title: 'create_artifact',
      status: 'completed',
      rawInput: JSON.stringify({ title: 'Architecture Doc', html: '<p>hidden</p>' }),
    })
    const failedArtifactWrite = makeTool({
      id: 'tool-art-fail',
      title: 'create_artifact',
      status: 'failed',
      content: [{ type: 'markdown', markdown: 'Disk quota exceeded' }],
    })

    expect(messageText(hiddenArtifactWrite)).toBe('')
    expect(messageText(failedArtifactWrite)).toContain('Disk quota exceeded')

    const { upserts, removed } = messageChanges([
      { pos: 7, entry: hiddenArtifactWrite },
      { pos: 8, entry: failedArtifactWrite },
    ])
    expect(removed).toEqual([7])
    expect(upserts.map((u) => u.entryId)).toEqual(['tool-art-fail'])
  })

  it('indexes completed thoughts for in-session search and skips streaming thoughts', () => {
    const streamingThought: ThreadEntry = {
      kind: 'thought',
      id: 'th-1',
      markdown: 'Investigating search indexing',
      streaming: true,
    }
    const finalThought: ThreadEntry = {
      kind: 'thought',
      id: 'th-2',
      markdown: 'Found root cause in messageChanges',
      streaming: false,
    }

    const { upserts } = messageChanges([
      { pos: 9, entry: streamingThought },
      { pos: 10, entry: finalThought },
    ])
    expect(upserts).toEqual([
      {
        pos: 10,
        entryId: 'th-2',
        role: 'agent',
        text: 'Found root cause in messageChanges',
        global: false,
      },
    ])
  })

  it('extracts workflow card structured details and unescaped JSON rawInput strings', () => {
    const workflowReport = makeTool({
      id: 'wf-1',
      title: 'kettu:report_step',
      rawInput: JSON.stringify({
        outcome: 'verified',
        summary: 'Quote "escaped\\nline" confirmed',
      }),
      structured: {
        accepted: true,
        checks: [{ check: 'document', ok: false, detail: 'Missing RELEASE_CHECK_TOKEN' }],
      },
      content: [{ type: 'markdown', markdown: 'Workflow step verification note' }],
    })

    const text = messageText(workflowReport)
    expect(text).toContain('Missing RELEASE_CHECK_TOKEN')
    expect(text).toContain('Workflow step verification note')
    expect(text).toContain('Quote "escaped\\nline" confirmed')
    const { upserts } = messageChanges([{ pos: 11, entry: workflowReport }])
    expect(upserts).toHaveLength(1)
    expect(upserts[0]!.global).not.toBe(false)
  })

  it('caps ordinary tool text while keeping full plan card markdown searchable', () => {
    const padding = 'x'.repeat(70_000)
    const hugeTool = makeTool({
      id: 'tool-huge',
      title: 'Read large file',
      toolKind: 'read',
      content: [{ type: 'markdown', markdown: `${padding}\nTAIL_OUTSIDE_CAP` }],
    })
    const hugePlan = makeTool({
      id: 'plan-huge',
      title: 'Plan',
      toolKind: 'switch_mode',
      planVersion: 1,
      content: [{ type: 'markdown', markdown: `${padding}\nPLAN_TAIL_PRESERVED` }],
    })

    expect(messageText(hugeTool).length).toBeLessThanOrEqual(65_536)
    expect(messageText(hugeTool)).not.toContain('TAIL_OUTSIDE_CAP')
    expect(messageText(hugePlan)).toContain('PLAN_TAIL_PRESERVED')
  })

  it('skips in_progress ordinary tool outputs during streaming and indexes once completed', () => {
    const streamingBash = makeTool({
      id: 'bash-stream',
      title: 'Run build',
      toolKind: 'execute',
      status: 'in_progress',
      rawInput: 'pnpm build',
      content: [{ type: 'markdown', markdown: 'Compiling chunk 1...' }],
    })
    expect(messageChanges([{ pos: 20, entry: streamingBash }])).toEqual({
      upserts: [],
      removed: [],
    })
    const completedBash = { ...streamingBash, status: 'completed' as const }
    const done = messageChanges([{ pos: 20, entry: completedBash }])
    expect(done.upserts).toHaveLength(1)
    expect(done.upserts[0]!.text).toContain('Compiling chunk 1')
  })
})
