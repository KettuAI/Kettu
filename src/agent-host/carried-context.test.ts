import { describe, expect, it } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import { formatHistoryTurn, hasSettledAnswersPayload, threadTurns } from './carried-context'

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
