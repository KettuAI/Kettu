import { describe, expect, it } from 'vitest'
import type { DiffContent, ThreadEntry, ToolEntry } from '@shared/thread'
import { MAX_ORDINARY_TOOL_CHARS, messageChanges, messageText } from './messages'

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

  it('caps ordinary tool text to 4 KB while keeping global user, agent, plan, and workflow messages intact', () => {
    const padding = 'x'.repeat(10_000)
    const hugeTool = makeTool({
      id: 'tool-huge',
      title: 'Read large file',
      toolKind: 'read',
      content: [{ type: 'markdown', markdown: `${padding}\nTAIL_OUTSIDE_CAP` }],
    })
    const hugeUser: ThreadEntry = {
      kind: 'user',
      id: 'user-huge',
      content: [{ type: 'text', text: `${padding}\nUSER_TAIL_PRESERVED` }],
    }
    const hugeAgent: ThreadEntry = {
      kind: 'agent',
      id: 'agent-huge',
      markdown: `${padding}\nAGENT_TAIL_PRESERVED`,
      attachments: [],
      streaming: false,
    }
    const hugePlan = makeTool({
      id: 'plan-huge',
      title: 'Plan',
      toolKind: 'switch_mode',
      planVersion: 1,
      content: [{ type: 'markdown', markdown: `${padding}\nPLAN_TAIL_PRESERVED` }],
    })
    const hugeWorkflow = makeTool({
      id: 'wf-huge',
      title: 'kettu:report_step',
      content: [{ type: 'markdown', markdown: `${padding}\nWORKFLOW_TAIL_PRESERVED` }],
    })

    expect(MAX_ORDINARY_TOOL_CHARS).toBe(4_096)
    expect(messageText(hugeTool).length).toBeLessThanOrEqual(MAX_ORDINARY_TOOL_CHARS)
    expect(messageText(hugeTool)).not.toContain('TAIL_OUTSIDE_CAP')
    expect(messageText(hugeUser)).toContain('USER_TAIL_PRESERVED')
    expect(messageText(hugeAgent)).toContain('AGENT_TAIL_PRESERVED')
    expect(messageText(hugePlan)).toContain('PLAN_TAIL_PRESERVED')
    expect(messageText(hugeWorkflow)).toContain('WORKFLOW_TAIL_PRESERVED')
  })

  it('indexes only changed lines for large modified diffs without letting unchanged regions consume the 4 KB cap', () => {
    // 构造首尾两处修改、中间夹杂 1200 行未改代码（远超 4 KB）的大文件 diff。
    const middleUnchanged = Array.from(
      { length: 1_200 },
      (_, i) => `const unchangedLine${i} = "UNCHANGED_SENTINEL_${i}_padding_text"`,
    )
    const oldLines = [
      'import { alpha } from "./alpha"',
      'const topValue = "TOP_OLD_TOKEN"',
      ...middleUnchanged,
      'const bottomValue = "BOTTOM_OLD_TOKEN"',
      'export default bottomValue',
    ]
    const newLines = [
      'import { alpha } from "./alpha"',
      'const topValue = "TOP_NEW_TOKEN"',
      ...middleUnchanged,
      'const bottomValue = "BOTTOM_NEW_TOKEN"',
      'export default bottomValue',
    ]
    const editTool = makeTool({
      id: 'tool-huge-diff',
      title: 'Edit large file',
      toolKind: 'edit',
      // 模拟携带整份大文件原文的 rawInput，验证真实变更行仍优先保留且总长受 4 KB 上限保护。
      rawInput: JSON.stringify({
        file_path: '/repo/src/large.ts',
        content: newLines.join('\n'),
      }),
      content: [
        {
          type: 'diff',
          path: '/repo/src/large.ts',
          oldText: oldLines.join('\n'),
          newText: newLines.join('\n'),
        },
      ],
    })

    const text = messageText(editTool)
    expect(text.length).toBeLessThanOrEqual(MAX_ORDINARY_TOOL_CHARS)
    expect(text).toContain('/repo/src/large.ts')
    expect(text).toContain('TOP_OLD_TOKEN')
    expect(text).toContain('TOP_NEW_TOKEN')
    expect(text).toContain('BOTTOM_OLD_TOKEN')
    expect(text).toContain('BOTTOM_NEW_TOKEN')

    // 不带巨型 rawInput 时，未改行不应进入索引文本，结果保持极小体积。
    const pureDiffTool = makeTool({
      id: 'tool-pure-diff',
      title: 'Edit large file',
      toolKind: 'edit',
      content: [
        {
          type: 'diff',
          path: '/repo/src/large.ts',
          oldText: oldLines.join('\n'),
          newText: newLines.join('\n'),
        },
      ],
    })
    const pureText = messageText(pureDiffTool)
    expect(pureText.length).toBeLessThan(512)
    expect(pureText).toContain('/repo/src/large.ts')
    expect(pureText).toContain('TOP_OLD_TOKEN')
    expect(pureText).toContain('TOP_NEW_TOKEN')
    expect(pureText).toContain('BOTTOM_OLD_TOKEN')
    expect(pureText).toContain('BOTTOM_NEW_TOKEN')
    expect(pureText).not.toContain('UNCHANGED_SENTINEL_')
  })

  it('falls back to linear frequency diff on massive rewrites while keeping path, both sides, and 4 KB budget', () => {
    // 超过 Myers 256 步编辑距离阈值，同时混入大量未改行，验证降级路径跳过未改行且兼顾删改双方。
    const unchanged = Array.from({ length: 400 }, (_, i) => `// keep_marker_${i}`)
    const oldChanged = Array.from(
      { length: 220 },
      (_, i) => `const removed_${i} = "REMOVED_SIDE_${i}_${'a'.repeat(30)}"`,
    )
    const newChanged = Array.from(
      { length: 220 },
      (_, i) => `const added_${i} = "ADDED_SIDE_${i}_${'b'.repeat(30)}"`,
    )
    const rewriteTool = makeTool({
      id: 'tool-massive-rewrite',
      title: 'Rewrite file',
      toolKind: 'edit',
      content: [
        {
          type: 'diff',
          path: '/repo/src/rewritten.ts',
          oldText: [...unchanged.slice(0, 200), ...oldChanged, ...unchanged.slice(200)].join('\n'),
          newText: [...unchanged.slice(0, 200), ...newChanged, ...unchanged.slice(200)].join('\n'),
        },
      ],
    })

    const text = messageText(rewriteTool)
    expect(text.length).toBeLessThanOrEqual(MAX_ORDINARY_TOOL_CHARS)
    expect(text).toContain('/repo/src/rewritten.ts')
    expect(text).toContain('REMOVED_SIDE_0')
    expect(text).toContain('ADDED_SIDE_0')
    expect(text).not.toContain('keep_marker_')
  })

  it('preserves file path and enforces the 4 KB cap for newly created large files (oldText === null)', () => {
    const newFileContent = `${'export const line = "created"\n'.repeat(500)}NEW_FILE_TAIL_EXCLUDED`
    const createTool = makeTool({
      id: 'tool-create-large',
      title: 'Write file',
      toolKind: 'edit',
      content: [
        {
          type: 'diff',
          path: '/repo/src/brand-new-file.ts',
          oldText: null,
          newText: newFileContent,
        },
      ],
    })

    const text = messageText(createTool)
    expect(text.length).toBeLessThanOrEqual(MAX_ORDINARY_TOOL_CHARS)
    expect(text).toContain('/repo/src/brand-new-file.ts')
    expect(text).toContain('export const line = "created"')
    expect(text).not.toContain('NEW_FILE_TAIL_EXCLUDED')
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

  it('indexes changed lines from multi-hunk and single-hunk structured diffs without leaking context', () => {
    const multiHunk: DiffContent = {
      type: 'diff',
      path: '/repo/src/multi.ts',
      oldText: '',
      newText: '',
      hunks: [
        {
          oldStart: 10,
          newStart: 10,
          oldText: 'ctx_top_before\nREMOVED_ALPHA_TOKEN\nctx_top_after\n',
          newText: 'ctx_top_before\nADDED_ALPHA_TOKEN\nctx_top_after\n',
        },
        {
          oldStart: 200,
          newStart: 200,
          oldText: 'ctx_bottom_before\nREMOVED_BETA_TOKEN\nctx_bottom_after\n',
          newText: 'ctx_bottom_before\nADDED_BETA_TOKEN\nctx_bottom_after\n',
        },
      ],
    }
    const multiEntry = makeTool({
      id: 'tool-multi-hunk',
      title: 'Edit multi',
      toolKind: 'edit',
      content: [multiHunk],
    })
    const multiText = messageText(multiEntry)
    expect(multiText).toContain('/repo/src/multi.ts')
    expect(multiText).toContain('REMOVED_ALPHA_TOKEN')
    expect(multiText).toContain('ADDED_ALPHA_TOKEN')
    expect(multiText).toContain('REMOVED_BETA_TOKEN')
    expect(multiText).toContain('ADDED_BETA_TOKEN')
    expect(multiText).not.toContain('ctx_top_before')
    expect(multiText).not.toContain('ctx_bottom_after')

    const inlineHunk: DiffContent = {
      type: 'diff',
      path: '/repo/src/inline.ts',
      oldStart: 50,
      newStart: 50,
      oldText: 'unchanged_ctx_1\nINLINE_OLD_KEY\nunchanged_ctx_2\n',
      newText: 'unchanged_ctx_1\nINLINE_NEW_KEY\nunchanged_ctx_2\n',
    }
    const inlineEntry = makeTool({
      id: 'tool-inline-hunk',
      title: 'Edit inline',
      toolKind: 'edit',
      content: [inlineHunk],
    })
    const inlineText = messageText(inlineEntry)
    expect(inlineText).toContain('INLINE_OLD_KEY')
    expect(inlineText).toContain('INLINE_NEW_KEY')
    expect(inlineText).not.toContain('unchanged_ctx_1')
  })

  it('preserves added lines in structured diffs even when deletions exceed half the collector budget', () => {
    const hugeDeletions = Array.from(
      { length: 1200 },
      (_, i) => `deleted_payload_${i}_${'d'.repeat(60)}`,
    ).join('\n')
    const unbalanced: DiffContent = {
      type: 'diff',
      path: '/repo/src/unbalanced.ts',
      oldText: '',
      newText: '',
      hunks: [
        {
          oldStart: 5,
          newStart: 5,
          oldText: `ctx_a\n${hugeDeletions}\nctx_b\n`,
          newText: 'ctx_a\nctx_b\n',
        },
        {
          oldStart: 1500,
          newStart: 300,
          oldText: 'ctx_c\nctx_d\n',
          newText: 'ctx_c\nSURVIVING_ADDED_NEEDLE\nctx_d\n',
        },
      ],
    }
    const entry = makeTool({
      id: 'tool-unbalanced',
      title: 'Trim file',
      toolKind: 'edit',
      content: [unbalanced],
    })
    const text = messageText(entry)
    expect(text).toContain('deleted_payload_0_')
    expect(text).toContain('SURVIVING_ADDED_NEEDLE')
  })
})
