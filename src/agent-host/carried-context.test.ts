import { describe, expect, it } from 'vitest'
import type { ThreadEntry, ToolEntry } from '@shared/thread'
import {
  carriedContext,
  compactionPoint,
  formatHistoryTurn,
  hasSettledAnswersPayload,
  latestTurnReply,
  threadTurns,
} from './carried-context'

function turnWith(tool: Extract<ThreadEntry, { kind: 'tool' }>): string {
  const entries: ThreadEntry[] = [
    { kind: 'user', id: 'u:1', content: [{ type: 'text', text: 'Proceed with the step' }] },
    tool,
    {
      kind: 'agent',
      id: 'm:1',
      markdown: 'Continuing after the question settled.',
      attachments: [],
      streaming: false,
    },
  ]
  const turns = threadTurns(entries, 'codex', () => 'Codex')
  expect(turns).toHaveLength(1)
  return formatHistoryTurn(turns[0]!, 'Codex', 4096)
}

describe('carried-context history formatting for settled request_user_input calls', () => {
  it('recognizes raw and fenced JSON payloads carrying settled answers objects', () => {
    expect(hasSettledAnswersPayload('{"answers":{}}')).toBe(true)
    expect(hasSettledAnswersPayload('```json\n{"answers": {}}\n```')).toBe(true)
    expect(hasSettledAnswersPayload('{"answers":{"q1":{"answers":["A"]}}}')).toBe(true)
    expect(hasSettledAnswersPayload('{"answers":[]}')).toBe(false)
    expect(hasSettledAnswersPayload('plain text')).toBe(false)
  })

  it('does not report a settled empty-answer question tool as pending in history', () => {
    const formatted = turnWith({
      kind: 'tool',
      id: 't:ask-1',
      title: 'Clarify',
      toolKind: 'other',
      status: 'pending',
      question: 'Which environment?',
      content: [],
      locations: [],
      permission: null,
      permissionResult: {
        optionId: 'answers',
        kind: 'reject_once',
        questions: [{ question: 'Which environment?', answered: false }],
      },
    })

    expect(formatted).toContain('[tool: Clarify (completed)]')
    expect(formatted).toContain('Which environment?: (no answer)')
    expect(formatted).not.toContain('(pending)')
  })

  it('does not report a request_user_input tool with empty answers JSON payload as pending', () => {
    const formatted = turnWith({
      kind: 'tool',
      id: 't:ask-2',
      title: 'request_user_input',
      toolKind: 'other',
      status: 'pending',
      content: [{ type: 'markdown', markdown: '{"answers":{}}' }],
      locations: [],
      permission: null,
      permissionResult: null,
    })

    expect(formatted).toContain('[tool: request_user_input (completed)]')
    expect(formatted).toContain('{"answers":{}}')
    expect(formatted).not.toContain('(pending)')
  })

  it('reports cancelled or withdrawn question tools as cancelled rather than pending', () => {
    const cancelled = turnWith({
      kind: 'tool',
      id: 't:ask-3',
      title: 'Clarify',
      toolKind: 'other',
      status: 'pending',
      question: 'Proceed?',
      content: [],
      locations: [],
      permission: null,
      permissionResult: 'withdrawn',
    })

    expect(cancelled).toContain('[tool: Clarify (cancelled)]')
    expect(cancelled).not.toContain('(pending)')
  })

  it('keeps genuinely live pending questions as pending and does not alter running non-question tools', () => {
    const livePending = turnWith({
      kind: 'tool',
      id: 't:ask-4',
      title: 'Clarify',
      toolKind: 'other',
      status: 'pending',
      question: 'Pick a target?',
      content: [],
      locations: [],
      permission: {
        requestId: 'p1',
        options: [{ id: 'answer:0', name: 'Staging', kind: 'allow_once' }],
        questions: [
          {
            header: 'Target',
            question: 'Pick a target?',
            multiSelect: false,
            options: [{ label: 'Staging' }],
            allowsText: false,
            secret: false,
          },
        ],
      },
      permissionResult: null,
    })
    expect(livePending).toContain('[tool: Clarify (pending)]')

    const runningBash = turnWith({
      kind: 'tool',
      id: 't:cmd-1',
      title: 'Run tests',
      toolKind: 'execute',
      status: 'in_progress',
      content: [],
      locations: [],
      permission: null,
      permissionResult: { optionId: 'allow_once', kind: 'allow_once' },
    })
    expect(runningBash).toContain('[tool: Run tests (in_progress)]')

    const answeredSecret = turnWith({
      kind: 'tool',
      id: 't:ask-5',
      title: 'Token',
      toolKind: 'other',
      status: 'pending',
      question: 'API token?',
      content: [],
      locations: [],
      permission: null,
      permissionResult: {
        optionId: 'answers',
        kind: 'allow_once',
        questions: [{ question: 'API token?', answered: true }],
      },
    })
    expect(answeredSecret).toContain('[tool: Token (completed)]')
    expect(answeredSecret).toContain('API token?: (answered)')
  })
})

describe('carried context for a known receiving window', () => {
  const entries = Array.from({ length: 110 }, (_, i): ThreadEntry[] => [
    { kind: 'user', id: `u:${i}`, content: [{ type: 'text', text: `Requirement ${i}.` }] },
    {
      kind: 'agent',
      id: `m:${i}`,
      markdown: i < 108 ? `Decision ${i}.` : '界'.repeat(2_000),
      attachments: [],
      streaming: false,
    },
  ]).flat()
  const options = { firstAgent: 'codex' as const, agentName: () => 'Codex' }

  it('retains early decisions when a long history fits the receiving window', () => {
    const carried = carriedContext(entries, { ...options, window: 600_000 })!
    expect(carried).toMatchObject({ turns: 110, omitted: 0 })
    expect(carried.text).toContain('Decision 1.')
    expect(carried.text).toContain('Requirement 109.')
  })

  it('retains the conservative budget when no receiving window is known', () => {
    const carried = carriedContext(entries, options)!
    expect(carried.omitted).toBeGreaterThan(0)
    expect(carried.text).not.toContain('Decision 1.')
  })
})

describe('carried-context failed diagnostics, undone file changes, and tool omission (#11500)', () => {
  const baseTool = {
    kind: 'tool' as const,
    locations: [] as ToolEntry['locations'],
    permission: null,
    permissionResult: null,
  }

  it('marks undone file edits in both carriedContext and read_session_history without altering normal edits', () => {
    const editUndone: ToolEntry = {
      ...baseTool,
      id: 't:edit',
      title: 'Modify source',
      toolKind: 'edit',
      status: 'completed',
      undone: true,
      content: [{ type: 'diff', path: 'Session.kt', oldText: 'a', newText: 'b' }],
    }
    const editActive: ToolEntry = { ...editUndone, undone: false }
    const makeEntries = (tool: ToolEntry): ThreadEntry[] => [
      { kind: 'user', id: 'u:1', content: [{ type: 'text', text: 'Update Session.kt' }] },
      tool,
      { kind: 'agent', id: 'm:1', markdown: 'Updated.', attachments: [], streaming: false },
    ]
    const opts = { firstAgent: 'codex' as const, agentName: () => 'Codex' }

    const undoneCarry = carriedContext(makeEntries(editUndone), opts)!
    const activeCarry = carriedContext(makeEntries(editActive), opts)!
    expect(undoneCarry.text).not.toBe(activeCarry.text)
    expect(undoneCarry.text).toContain('[tool: Modify source (completed, undone)]')
    expect(undoneCarry.text).toContain('edited Session.kt (undone)')
    expect(activeCarry.text).toContain('[tool: Modify source (completed)]')
    expect(activeCarry.text).toContain('edited Session.kt')
    expect(activeCarry.text).not.toContain('undone')

    const undoneHistory = formatHistoryTurn(
      threadTurns(makeEntries(editUndone), 'codex', opts.agentName)[0]!,
      'Codex',
      24 * 1024,
    )
    const activeHistory = formatHistoryTurn(
      threadTurns(makeEntries(editActive), 'codex', opts.agentName)[0]!,
      'Codex',
      24 * 1024,
    )
    expect(undoneHistory).not.toBe(activeHistory)
    expect(undoneHistory).toContain('[tool: Modify source (completed, undone)]')
    expect(undoneHistory).toContain('edited Session.kt (undone)')
    expect(activeHistory).not.toContain('undone')
  })

  it('clearly notes partial undo when only some file changes in a turn were undone', () => {
    const entries: ThreadEntry[] = [
      { kind: 'user', id: 'u:1', content: [{ type: 'text', text: 'Edit two files' }] },
      {
        ...baseTool,
        id: 't:1',
        title: 'Edit Session.kt',
        toolKind: 'edit',
        status: 'completed',
        undone: true,
        content: [{ type: 'diff', path: 'Session.kt', oldText: 'a', newText: 'b' }],
      },
      {
        ...baseTool,
        id: 't:2',
        title: 'Edit Router.kt',
        toolKind: 'edit',
        status: 'completed',
        undone: false,
        content: [{ type: 'diff', path: 'Router.kt', oldText: 'c', newText: 'd' }],
      },
      { kind: 'agent', id: 'm:1', markdown: 'Done.', attachments: [], streaming: false },
    ]
    const opts = { firstAgent: 'codex' as const, agentName: () => 'Codex' }
    const carry = carriedContext(entries, opts)!
    const history = formatHistoryTurn(
      threadTurns(entries, 'codex', opts.agentName)[0]!,
      'Codex',
      24 * 1024,
    )

    for (const rendered of [carry.text, history]) {
      expect(rendered).toContain('[tool: Edit Session.kt (completed, undone)]')
      expect(rendered).toContain('edited Session.kt (undone)')
      expect(rendered).toContain('[tool: Edit Router.kt (completed)]')
      expect(rendered).toContain('edited Router.kt')
      expect(rendered).toContain('partially undone')
      expect(rendered).toContain('1 of 2')
    }
  })

  it('keeps failed tool target, redacted head/middle-error/tail diagnostics within per-tool and total caps', () => {
    const log =
      'i'.repeat(40_000) +
      '\nSessionTest.kt:87 expected 200, got 409 (Authorization: Bearer demo_secret_val_987654321)\n' +
      'z'.repeat(39_900) +
      '\napi_key=demo_key_value_abcdef123\nBUILD FAILED (exit 1)'
    const entries: ThreadEntry[] = [
      { kind: 'user', id: 'u:1', content: [{ type: 'text', text: 'Check unit tests' }] },
      {
        ...baseTool,
        id: 't:1',
        title: 'Run unit tests',
        toolKind: 'execute',
        status: 'failed',
        locations: [{ path: 'SessionTest.kt', line: 87 }],
        content: [{ type: 'markdown', markdown: log }],
      },
      {
        ...baseTool,
        id: 't:2',
        title: 'Read README',
        toolKind: 'read',
        status: 'completed',
        content: [{ type: 'markdown', markdown: 'r'.repeat(800) }],
      },
      { kind: 'agent', id: 'm:1', markdown: 'Tests ran.', attachments: [], streaming: false },
    ]
    const opts = { firstAgent: 'codex' as const, agentName: () => 'Codex' }
    const carry = carriedContext(entries, opts)!
    const history = formatHistoryTurn(
      threadTurns(entries, 'codex', opts.agentName)[0]!,
      'Codex',
      24 * 1024,
    )

    for (const rendered of [carry.text, history]) {
      expect(rendered).toContain('[tool: Run unit tests (failed)]')
      expect(rendered).toContain('target: SessionTest.kt:87')
      expect(rendered).toContain('SessionTest.kt:87 expected 200, got 409')
      expect(rendered).toContain('BUILD FAILED (exit 1)')
      expect(rendered).toContain('<redacted>')
      expect(rendered).not.toContain('demo_secret_val_987654321')
      expect(rendered).not.toContain('demo_key_value_abcdef123')
      // Normal completed tool stays capped at 300 bytes as before.
      expect(rendered).toContain(`[tool: Read README (completed)]\n${'r'.repeat(297)}...`)
    }

    // Per-tool diagnostic is bounded near 1 KB.
    const turn = threadTurns(entries, 'codex', opts.agentName)[0]!
    const failedSegment = turn.assistant.split('[tool: Read README')[0]!
    expect(Buffer.byteLength(failedSegment, 'utf8')).toBeLessThanOrEqual(1_250)

    // Many failed tools across turns stay within a bounded total diagnostic cap.
    const manyEntries: ThreadEntry[] = []
    for (let i = 1; i <= 10; i++) {
      manyEntries.push(
        { kind: 'user', id: `u:${i}`, content: [{ type: 'text', text: `Run ${i}` }] },
        {
          ...baseTool,
          id: `t:${i}`,
          title: `Check ${i}`,
          toolKind: 'execute',
          status: 'failed',
          content: [
            {
              type: 'markdown',
              markdown: `${'a'.repeat(4_000)}\nError in check ${i}: assertion failed\n${'b'.repeat(4_000)}\nFAILED ${i}`,
            },
          ],
        },
        { kind: 'agent', id: `m:${i}`, markdown: `Ran ${i}.`, attachments: [], streaming: false },
      )
    }
    const manyTurns = threadTurns(manyEntries, 'codex', opts.agentName)
    const totalAssistantBytes = manyTurns.reduce(
      (sum, t) => sum + Buffer.byteLength(t.assistant, 'utf8'),
      0,
    )
    expect(totalAssistantBytes).toBeLessThanOrEqual(6_000)
    // Latest failed turn keeps its diagnostic detail.
    expect(manyTurns.at(-1)!.assistant).toContain('Error in check 10: assertion failed')
    expect(manyTurns.at(-1)!.assistant).toContain('FAILED 10')
  })

  it('reports in-turn omitted tool calls separately from whole-turn omitted and never promises full history reads', () => {
    const entries: ThreadEntry[] = [
      { kind: 'user', id: 'u:1', content: [{ type: 'text', text: 'Run all checks' }] },
      {
        ...baseTool,
        id: 't:fail',
        title: 'Run unit tests',
        toolKind: 'execute',
        status: 'failed',
        content: [
          {
            type: 'markdown',
            markdown: 'start\nSessionTest.kt:87 expected 200, got 409\nBUILD FAILED (exit 1)',
          },
        ],
      },
      {
        kind: 'agent',
        id: 'm:1',
        markdown: '汉'.repeat(2_010),
        attachments: [],
        streaming: false,
      },
    ]
    const opts = { firstAgent: 'codex' as const, agentName: () => 'Codex' }
    const carry = carriedContext(entries, opts)!
    expect(carry.turns).toBe(1)
    expect(carry.omitted).toBe(0)
    // Failed tool is preserved alongside the trimmed long reply within MESSAGE_BYTES.
    expect(carry.text).toContain('[tool: Run unit tests (failed)]')
    expect(carry.text).toContain('SessionTest.kt:87 expected 200, got 409')
    expect(carry.header).not.toMatch(/\bin full\b/i)
    expect(carry.header).toContain('read_session_history')

    // When a turn has too many tool calls for the per-message budget, dropped calls are counted
    // explicitly inside the turn while whole-turn `omitted` remains 0.
    const crowded: ThreadEntry[] = [
      { kind: 'user', id: 'u:1', content: [{ type: 'text', text: 'Inspect files' }] },
      ...Array.from({ length: 40 }, (_, i) => ({
        ...baseTool,
        id: `t:${i + 1}`,
        title: `Read file ${i + 1}`,
        toolKind: 'read' as const,
        status: 'completed' as const,
        content: [{ type: 'markdown' as const, markdown: `content-${i + 1}: ${'x'.repeat(260)}` }],
      })),
      { kind: 'agent', id: 'm:1', markdown: 'Final answer.', attachments: [], streaming: false },
    ]
    const crowdedCarry = carriedContext(crowded, opts)!
    expect(crowdedCarry.turns).toBe(1)
    expect(crowdedCarry.omitted).toBe(0)
    expect(crowdedCarry.text).toMatch(/\[\d+ tool calls? omitted in this turn\]/)
    expect(crowdedCarry.text).toContain('Final answer.')
    // Assistant message still respects MESSAGE_BYTES (6,000 + turn header prefix).
    const assistantMsg = crowdedCarry.messages.find((m) => m.role === 'assistant')!
    expect(Buffer.byteLength(assistantMsg.text, 'utf8')).toBeLessThanOrEqual(6_100)

    // Summarize prompt also avoids promising reading "the whole" conversation in full.
    const sumCarry = carriedContext(entries, { ...opts, summarize: true })!
    expect(sumCarry.header).not.toMatch(/\bin full\b/i)
    expect(sumCarry.header).not.toMatch(/\bthe whole earlier conversation\b/i)

    // A normal completed tool crowded out by a long reply writes the exact in-turn omission count.
    const crowdedByReply: ThreadEntry[] = [
      { kind: 'user', id: 'u:1', content: [{ type: 'text', text: 'Summarize' }] },
      {
        ...baseTool,
        id: 't:ok',
        title: 'Read notes',
        toolKind: 'read',
        status: 'completed',
        content: [{ type: 'markdown', markdown: 'short output' }],
      },
      { kind: 'agent', id: 'm:1', markdown: '汉'.repeat(2_010), attachments: [], streaming: false },
    ]
    const replyCarry = carriedContext(crowdedByReply, opts)!
    expect(replyCarry.omitted).toBe(0)
    expect(replyCarry.text).toContain('[1 tool call omitted in this turn]')
    expect(replyCarry.text).toContain('[... earlier steps omitted ...]')
  })

  it('caps many failed tools inside one turn, keeps tail longer than head, and marks undone delete tools', () => {
    const opts = { firstAgent: 'codex' as const, agentName: () => 'Codex' }
    const noKeywordLog = `${'h'.repeat(4_000)}\n${'t'.repeat(4_000)}`
    const noKeywordTurn = threadTurns(
      [
        { kind: 'user', id: 'u:1', content: [{ type: 'text', text: 'Run script' }] },
        {
          ...baseTool,
          id: 't:1',
          title: 'Run script',
          toolKind: 'execute',
          status: 'failed',
          content: [{ type: 'markdown', markdown: noKeywordLog }],
        },
      ],
      'codex',
      opts.agentName,
    )[0]!
    const [headPart = '', tailPart = ''] = noKeywordTurn.assistant.split('[... omitted ...]')
    expect(tailPart.length).toBeGreaterThan(headPart.length)

    // 10 failed tools in a single turn stay within the per-turn cap and keep titles/targets.
    const multiFail: ThreadEntry[] = [
      { kind: 'user', id: 'u:1', content: [{ type: 'text', text: 'Run all suites' }] },
      ...Array.from({ length: 10 }, (_, i) => ({
        ...baseTool,
        id: `t:f${i + 1}`,
        title: `Suite ${i + 1}`,
        toolKind: 'execute' as const,
        status: 'failed' as const,
        locations: [{ path: `suite-${i + 1}.test.ts` }],
        content: [
          {
            type: 'markdown' as const,
            markdown: `${'p'.repeat(2_000)}\nAssertionError in suite ${i + 1}\n${'q'.repeat(2_000)}`,
          },
        ],
      })),
    ]
    const multiFailTurn = threadTurns(multiFail, 'codex', opts.agentName)[0]!
    expect(Buffer.byteLength(multiFailTurn.assistant, 'utf8')).toBeLessThanOrEqual(4_200)
    expect(multiFailTurn.assistant).toContain('[tool: Suite 1 (failed)]')
    expect(multiFailTurn.assistant).toContain('target: suite-1.test.ts')
    expect(multiFailTurn.assistant).toContain('AssertionError in suite 10')

    // Undone delete tool without diff items still reports undone and its target path.
    const undoneDelete = threadTurns(
      [
        { kind: 'user', id: 'u:1', content: [{ type: 'text', text: 'Clean temp file' }] },
        {
          ...baseTool,
          id: 't:del',
          title: 'Delete file',
          toolKind: 'delete',
          status: 'completed',
          undone: true,
          locations: [{ path: 'obsolete.ts' }],
          content: [],
        },
      ],
      'codex',
      opts.agentName,
    )[0]!
    expect(undoneDelete.assistant).toContain('[tool: Delete file (completed, undone)]')
    expect(undoneDelete.assistant).toContain('target: obsolete.ts')
  })
})

describe('carried-context strips leading <thinking> blocks from legacy agent entries (#12059)', () => {
  const opts = { firstAgent: 'codex' as const, agentName: () => 'Codex' }

  it('drops placeholder-only legacy agent entries in read_session_history and carriedContext without mutating stored markdown', () => {
    const rawPlaceholder = '<thinking>[reasoning unavailable]</thinking>'
    const agent: Extract<ThreadEntry, { kind: 'agent' }> = {
      kind: 'agent',
      id: 'm:1',
      markdown: rawPlaceholder,
      attachments: [],
      streaming: false,
    }
    const entries: ThreadEntry[] = [
      { kind: 'user', id: 'u:1', content: [{ type: 'text', text: 'Check status' }] },
      agent,
    ]

    const turns = threadTurns(entries, 'codex', opts.agentName)
    expect(turns).toHaveLength(1)
    expect(turns[0]!.assistant).toBe('')
    expect(turns[0]!.reply).toBeUndefined()

    const formatted = formatHistoryTurn(turns[0]!, 'Codex', 4096)
    expect(formatted).toContain('(no reply)')
    expect(formatted).not.toContain('reasoning unavailable')
    expect(formatted).not.toContain('<thinking>')

    const carried = carriedContext(entries, opts)!
    const assistantMsg = carried.messages.find((m) => m.role === 'assistant')!
    expect(assistantMsg.text).toContain('[no reply]')
    expect(assistantMsg.text).not.toContain('reasoning unavailable')
    expect(assistantMsg.text).not.toContain('<thinking>')

    expect(latestTurnReply(entries)).toBeNull()
    expect(agent.markdown).toBe(rawPlaceholder)
  })

  it('strips consecutive leading thinking/placeholder blocks while preserving body and mid-body tags', () => {
    const rawWithBody =
      '<thinking>Step 1</thinking>\n<thinking>[reasoning unavailable]</thinking>\nDone. Use `<thinking>tag</thinking>`.'
    const entries: ThreadEntry[] = [
      { kind: 'user', id: 'u:1', content: [{ type: 'text', text: '/compact' }] },
      {
        kind: 'agent',
        id: 'm:placeholder',
        markdown: '<thinking>[reasoning unavailable]</thinking>',
        attachments: [],
        streaming: false,
      },
      { kind: 'user', id: 'u:2', content: [{ type: 'text', text: 'Continue' }] },
      {
        kind: 'agent',
        id: 'm:reply',
        markdown: rawWithBody,
        attachments: [],
        streaming: false,
      },
    ]

    // Placeholder-only legacy entry does not count as a `/compact` summary reply.
    expect(compactionPoint(entries)).toBeNull()

    const turns = threadTurns(entries, 'codex', opts.agentName)
    expect(turns[1]!.assistant).toBe('Done. Use `<thinking>tag</thinking>`.')
    expect(formatHistoryTurn(turns[1]!, 'Codex', 4096)).toContain(
      'Done. Use `<thinking>tag</thinking>`.',
    )
    expect(carriedContext(entries, opts)!.text).toContain('Done. Use `<thinking>tag</thinking>`.')
    expect(carriedContext(entries, opts)!.text).not.toContain('Step 1')
    expect(carriedContext(entries, opts)!.text).not.toContain('reasoning unavailable')
    expect(latestTurnReply(entries)).toBe('Done. Use `<thinking>tag</thinking>`.')
  })
})
