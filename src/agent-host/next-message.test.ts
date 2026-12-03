import { afterEach, describe, expect, it } from 'vitest'
import {
  agySuggestMode,
  SUGGEST_MARKER_PROMPT,
  SUGGEST_PROMPT,
  SUGGEST_QUESTION,
  SUGGESTION_CHARS,
  SuggestTools,
  suggestionRoute,
  suggestionText,
} from './next-message'
import { AgySuggestionStripper, stripSuggestionMarker } from './next-message-marker'
import { usesBuiltInPlan } from './plan-tool'
import { forkPrompt, hiddenPrompt, SIDE_INSTRUCTIONS } from './side-chat'
import { startTestHost, type TestHost } from './testing/harness'

function runStreaming(input: string, chunkSize: number, mode: 'end' | 'abort' | 'replay' = 'end') {
  const stripper = new AgySuggestionStripper()
  let out = ''
  for (let i = 0; i < input.length; i += chunkSize) {
    out += stripper.push(input.slice(i, i + chunkSize))
  }
  const end = stripper.finish(mode)
  return { text: out + end.text, suggestion: end.suggestion, status: end.status }
}

describe('usesBuiltInPlan', () => {
  it('enables built-in update_steps only for Antigravity >= 1.5.18', () => {
    expect(usesBuiltInPlan('antigravity', '1.5.18')).toBe(true)
    expect(usesBuiltInPlan('antigravity', '1.5.19')).toBe(true)
    expect(usesBuiltInPlan('antigravity', 'v1.5.18')).toBe(true)
    expect(usesBuiltInPlan('antigravity', '1.6.0')).toBe(true)
    expect(usesBuiltInPlan('antigravity', '2.0.0')).toBe(true)
    expect(usesBuiltInPlan('antigravity~work', '1.5.18')).toBe(true)

    expect(usesBuiltInPlan('antigravity', '1.5.17')).toBe(false)
    expect(usesBuiltInPlan('antigravity', '1.5.18-rc.1')).toBe(false)
    expect(usesBuiltInPlan('antigravity', '1.4.0')).toBe(false)
    expect(usesBuiltInPlan('antigravity', null)).toBe(false)
    expect(usesBuiltInPlan('antigravity', undefined)).toBe(false)
    expect(usesBuiltInPlan('antigravity', '')).toBe(false)
    expect(usesBuiltInPlan('antigravity', 'unknown')).toBe(false)

    expect(usesBuiltInPlan('claude-code', '1.5.18')).toBe(false)
    expect(usesBuiltInPlan('codex', '2.0.0')).toBe(false)
    expect(usesBuiltInPlan('opencode', '1.5.18')).toBe(false)
    expect(usesBuiltInPlan('pi', '1.5.18')).toBe(false)
  })
})

describe('Antigravity suggestion route and KETTU_AGY_SUGGEST override', () => {
  it('parses KETTU_AGY_SUGGEST with marker as default', () => {
    expect(agySuggestMode(undefined)).toBe('marker')
    expect(agySuggestMode('')).toBe('marker')
    expect(agySuggestMode('marker')).toBe('marker')
    expect(agySuggestMode(' MARKER ')).toBe('marker')
    expect(agySuggestMode('unexpected')).toBe('marker')
    expect(agySuggestMode('tool')).toBe('tool')
    expect(agySuggestMode(' TOOL ')).toBe('tool')
    expect(agySuggestMode('off')).toBe('off')
    expect(agySuggestMode(' OFF ')).toBe('off')
  })

  it('routes Antigravity via marker, legacy tool, or off without affecting other harnesses', () => {
    expect(suggestionRoute('antigravity', null, true, 'marker')).toBe('marker')
    expect(suggestionRoute('antigravity~work', null, true, 'marker')).toBe('marker')
    expect(suggestionRoute('antigravity', null, false, 'marker')).toBe('marker')
    expect(suggestionRoute('antigravity', null, true, 'tool')).toBe('tool')
    expect(suggestionRoute('antigravity', null, false, 'tool')).toBeNull()
    expect(suggestionRoute('antigravity', null, true, 'off')).toBeNull()

    expect(suggestionRoute('claude-code', null, true, 'off')).toBe('claude')
    expect(suggestionRoute('codex', null, true, 'off')).toBe('codex')
    expect(suggestionRoute('opencode', { forkSession: true }, false, 'off')).toBe('fork')
    expect(suggestionRoute('pi', { forkSession: false }, true, 'off')).toBe('tool')
  })
})

describe('AgySuggestionStripper', () => {
  it('produces identical results across every split point and chunk size', () => {
    const cases: {
      name: string
      input: string
      expectedText: string
      expectedSuggestion: string | null
      expectedStatus: 'hit' | 'miss' | 'malformed'
    }[] = [
      {
        name: 'standard trailing marker',
        input: 'All tests pass.\n<!--kettu-next: Commit and push the changes-->',
        expectedText: 'All tests pass.',
        expectedSuggestion: 'Commit and push the changes',
        expectedStatus: 'hit',
      },
      {
        name: 'blank lines before marker and trailing newline',
        input: 'Done!\n\n\n<!--kettu-next: Open a pull request-->\n',
        expectedText: 'Done!',
        expectedSuggestion: 'Open a pull request',
        expectedStatus: 'hit',
      },
      {
        name: 'relaxed whitespace and CRLF',
        input: 'Updated config.\r\n  <!--  KETTU-NEXT :  Run pnpm typecheck  -->  \r\n',
        expectedText: 'Updated config.',
        expectedSuggestion: 'Run pnpm typecheck',
        expectedStatus: 'hit',
      },
      {
        name: 'marker only with no prose',
        input: '<!--kettu-next: Run the build-->',
        expectedText: '',
        expectedSuggestion: 'Run the build',
        expectedStatus: 'hit',
      },
      {
        name: 'ordinary HTML comment followed by real marker',
        input: 'Note\n<!-- regular comment -->\n<!--kettu-next: Verify in browser-->',
        expectedText: 'Note\n<!-- regular comment -->',
        expectedSuggestion: 'Verify in browser',
        expectedStatus: 'hit',
      },
      {
        name: 'double dash inside suggestion text',
        input: 'Ready.\n<!--kettu-next: Run pnpm vitest -- --run-->',
        expectedText: 'Ready.',
        expectedSuggestion: 'Run pnpm vitest -- --run',
        expectedStatus: 'hit',
      },
      {
        name: 'backtick fenced code block comment untouched while trailing outside marker stripped',
        input: [
          'Example:',
          '```markdown',
          '<!--kettu-next: Inside backtick fence-->',
          '```',
          '<!--kettu-next: Real next message-->',
        ].join('\n'),
        expectedText: [
          'Example:',
          '```markdown',
          '<!--kettu-next: Inside backtick fence-->',
          '```',
        ].join('\n'),
        expectedSuggestion: 'Real next message',
        expectedStatus: 'hit',
      },
      {
        name: 'closing fence with CRLF followed by trailing marker leaves no stray CR',
        input: '```js\r\nconst x = 1\r\n```\r\n<!--kettu-next: Add unit tests-->\r\n',
        expectedText: '```js\r\nconst x = 1\r\n```',
        expectedSuggestion: 'Add unit tests',
        expectedStatus: 'hit',
      },
      {
        name: 'UTF-8 Chinese and emoji suggestion',
        input: '已修复。\n<!--kettu-next: 运行测试并检查构建 🚀-->',
        expectedText: '已修复。',
        expectedSuggestion: '运行测试并检查构建 🚀',
        expectedStatus: 'hit',
      },
      {
        name: 'no marker at all',
        input: 'Plain reply.\n<!-- just a normal HTML comment -->\nAll set.',
        expectedText: 'Plain reply.\n<!-- just a normal HTML comment -->\nAll set.',
        expectedSuggestion: null,
        expectedStatus: 'miss',
      },
    ]

    for (const sample of cases) {
      const oneShot = stripSuggestionMarker(sample.input)
      expect(oneShot, `${sample.name} (one-shot)`).toEqual({
        text: sample.expectedText,
        suggestion: sample.expectedSuggestion,
        status: sample.expectedStatus,
      })

      for (const size of [1, 2, 3, 7]) {
        expect(runStreaming(sample.input, size), `${sample.name} (chunkSize=${size})`).toEqual({
          text: sample.expectedText,
          suggestion: sample.expectedSuggestion,
          status: sample.expectedStatus,
        })
      }

      // Every possible 2-chunk split boundary.
      for (let cut = 0; cut <= sample.input.length; cut++) {
        const stripper = new AgySuggestionStripper()
        const a = stripper.push(sample.input.slice(0, cut))
        const b = stripper.push(sample.input.slice(cut))
        const end = stripper.finish('end')
        expect(
          { text: a + b + end.text, suggestion: end.suggestion, status: end.status },
          `${sample.name} (split@${cut})`,
        ).toEqual({
          text: sample.expectedText,
          suggestion: sample.expectedSuggestion,
          status: sample.expectedStatus,
        })
      }
    }
  })

  it('leaves HTML comments inside backtick and tilde CommonMark fences untouched', () => {
    const backtick = '```html\n<!--kettu-next: Stay inside-->\n```'
    expect(runStreaming(backtick, 1)).toEqual({
      text: backtick,
      suggestion: null,
      status: 'miss',
    })

    const tilde = '~~~markdown\n<!--kettu-next: Stay in tilde-->\n~~~'
    expect(runStreaming(tilde, 1)).toEqual({
      text: tilde,
      suggestion: null,
      status: 'miss',
    })

    // 4-backtick outer fence is not closed by an inner 3-backtick line.
    const nested = [
      '````markdown',
      '```',
      '<!--kettu-next: Still inside 4-backtick fence-->',
      '```',
      '````',
    ].join('\n')
    expect(runStreaming(nested, 1)).toEqual({
      text: nested,
      suggestion: null,
      status: 'miss',
    })

    // Tilde fence is not closed by backticks.
    const tildeWithBackticks = ['~~~', '```', '<!--kettu-next: Inside tilde-->', '~~~'].join('\n')
    expect(runStreaming(tildeWithBackticks, 1)).toEqual({
      text: tildeWithBackticks,
      suggestion: null,
      status: 'miss',
    })

    // Up to 3 leading spaces open/close a fence; 4 leading spaces do NOT open a fence.
    const threeSpaces = '   ```\n<!--kettu-next: Inside indented fence-->\n   ```'
    expect(runStreaming(threeSpaces, 1)).toEqual({
      text: threeSpaces,
      suggestion: null,
      status: 'miss',
    })

    const fourSpaces = '    ```\n<!--kettu-next: Real outside marker-->'
    expect(runStreaming(fourSpaces, 1)).toEqual({
      text: '    ```',
      suggestion: 'Real outside marker',
      status: 'hit',
    })

    // Inline code span (backtick inside info string) is not a fenced code block.
    const inlineSpan = '```inline code```\n<!--kettu-next: Real outside marker-->'
    expect(runStreaming(inlineSpan, 1)).toEqual({
      text: '```inline code```',
      suggestion: 'Real outside marker',
      status: 'hit',
    })

    // Unclosed fence protects comments until EOF.
    const unclosed = '```html\n<!--kettu-next: Unclosed fence-->'
    expect(runStreaming(unclosed, 1)).toEqual({
      text: unclosed,
      suggestion: null,
      status: 'miss',
    })
  })

  it('sanitizes suggestion text and classifies empty, NONE, and malformed markers', () => {
    expect(stripSuggestionMarker('Ok.\n<!--kettu-next: "Run lint now"-->')).toEqual({
      text: 'Ok.',
      suggestion: 'Run lint now',
      status: 'hit',
    })
    expect(stripSuggestionMarker('Ok.\n<!--kettu-next: Next message: Check diff-->')).toEqual({
      text: 'Ok.',
      suggestion: 'Check diff',
      status: 'hit',
    })

    // Clamps to SUGGESTION_CHARS code points without splitting surrogate pairs.
    const longEmoji = '🚀'.repeat(SUGGESTION_CHARS + 20)
    const clamped = stripSuggestionMarker(`Done.\n<!--kettu-next: ${longEmoji}-->`)
    expect(clamped.text).toBe('Done.')
    expect(clamped.status).toBe('hit')
    expect([...clamped.suggestion!]).toHaveLength(SUGGESTION_CHARS)

    // Explicit NONE counts as miss and is stripped.
    expect(stripSuggestionMarker('Done.\n<!--kettu-next: NONE-->')).toEqual({
      text: 'Done.',
      suggestion: null,
      status: 'miss',
    })

    // Empty body counts as malformed and is stripped.
    expect(stripSuggestionMarker('Done.\n<!--kettu-next:   -->')).toEqual({
      text: 'Done.',
      suggestion: null,
      status: 'malformed',
    })
    expect(stripSuggestionMarker('Done.\n<!--kettu-next:-->')).toEqual({
      text: 'Done.',
      suggestion: null,
      status: 'malformed',
    })

    // Unclosed marker line before newline or EOF is discarded without leaking.
    expect(runStreaming('Line 1\n<!--kettu-next: unclosed\nLine 2', 1)).toEqual({
      text: 'Line 1\nLine 2',
      suggestion: null,
      status: 'malformed',
    })
    expect(runStreaming('Line 1\n<!--kettu-next: unclosed', 1)).toEqual({
      text: 'Line 1',
      suggestion: null,
      status: 'malformed',
    })
    expect(runStreaming('Line 1\n<!--ke', 1)).toEqual({
      text: 'Line 1',
      suggestion: null,
      status: 'malformed',
    })
  })

  it('flushes non-trailing markers and ordinary prose immediately when prose follows', () => {
    // Inline occurrence on a prose line is never stripped.
    const inline = 'Append <!--kettu-next: MESSAGE--> at the end.'
    expect(runStreaming(inline, 1)).toEqual({
      text: inline,
      suggestion: null,
      status: 'miss',
    })

    // Marker followed by more prose on the next line is flushed as prose; trailing marker is stripped.
    const proseAfter = 'Format:\n<!--kettu-next: example-->\nMore details.\n<!--kettu-next: Real-->'
    expect(runStreaming(proseAfter, 1)).toEqual({
      text: 'Format:\n<!--kettu-next: example-->\nMore details.',
      suggestion: 'Real',
      status: 'hit',
    })

    // Streaming latency check: prose before a potential prefix flushes immediately.
    const stripper = new AgySuggestionStripper()
    expect(stripper.push('Hello')).toBe('Hello')
    expect(stripper.push('\n<!--')).toBe('')
    expect(stripper.push(' note')).toBe('\n<!-- note')
    expect(stripper.finish('end')).toEqual({ text: '', suggestion: null, status: 'miss' })
  })

  it('handles mid-turn boundaries, cancellation/abort, and replay cleanly', () => {
    // Mid-turn boundary flushes held prose (such as trailing newline or `<`) before a tool call.
    const mid = new AgySuggestionStripper()
    expect(mid.push('Checking files.\n')).toBe('Checking files.')
    expect(mid.flushBoundary()).toEqual({ text: '\n', marker: null })
    expect(mid.push('All done.\n<!--kettu-next: Run tests-->')).toBe('All done.')
    expect(mid.finish('end')).toEqual({ text: '', suggestion: 'Run tests', status: 'hit' })

    // Mid-turn boundary strips an early marker without leaking and returns it as marker outcome.
    const early = new AgySuggestionStripper()
    expect(early.push('Done.\n<!--kettu-next: Verify-->')).toBe('Done.')
    expect(early.flushBoundary()).toEqual({
      text: '',
      marker: { status: 'hit', suggestion: 'Verify' },
    })

    // Abort flushes non-marker held text (`\n`, `<`) but discards partial or complete markers.
    expect(runStreaming('Partial reply\n', 1, 'abort')).toEqual({
      text: 'Partial reply\n',
      suggestion: null,
      status: 'ignored',
    })
    expect(runStreaming('Partial reply\n<', 1, 'abort')).toEqual({
      text: 'Partial reply\n<',
      suggestion: null,
      status: 'ignored',
    })
    expect(runStreaming('Partial reply\n<!--', 1, 'abort')).toEqual({
      text: 'Partial reply',
      suggestion: null,
      status: 'ignored',
    })
    expect(runStreaming('Partial reply\n<!--ke', 1, 'abort')).toEqual({
      text: 'Partial reply',
      suggestion: null,
      status: 'ignored',
    })
    expect(runStreaming('Partial reply\n<!--kettu-next: Cancelled-->', 1, 'abort')).toEqual({
      text: 'Partial reply',
      suggestion: null,
      status: 'ignored',
    })

    // Replay strips markers without producing suggestions.
    expect(runStreaming('Old reply.\n<!--kettu-next: Stale-->', 2, 'replay')).toEqual({
      text: 'Old reply.',
      suggestion: null,
      status: 'ignored',
    })
  })
})

describe('suggestionText prompt-echo guard', () => {
  it('rejects echoed side-chat and suggestion instruction text while keeping real suggestions', () => {
    const firstSideLine = SIDE_INSTRUCTIONS.split('\n')[0]!
    const fork = forkPrompt({ question: SUGGEST_QUESTION, history: [] })
    const hidden = hiddenPrompt(null, { question: SUGGEST_QUESTION, history: [] })

    expect(suggestionText(`> ${firstSideLine}\n\nI traced the flaky login test.`)).toBeNull()
    expect(suggestionText(`Echo v2: ${firstSideLine}`)).toBeNull()
    expect(suggestionText(firstSideLine.slice(0, 55))).toBeNull()
    expect(suggestionText(fork)).toBeNull()
    expect(suggestionText(hidden)).toBeNull()
    expect(
      suggestionText(
        '> The session may still be running. Nothing above is yours to run or finish again; a step shown as interrupted is still running there.',
      ),
    ).toBeNull()
    expect(suggestionText(`> ${SUGGEST_QUESTION}`)).toBeNull()
    expect(suggestionText(SUGGEST_PROMPT)).toBeNull()
    expect(suggestionText(SUGGEST_MARKER_PROMPT)).toBeNull()
    expect(suggestionText('Side question:\nRun tests')).toBeNull()

    // Legitimate suggestions that happen to mention side chat or side conversations pass through.
    expect(suggestionText('Fix the side chat instruction text')).toBe(
      'Fix the side chat instruction text',
    )
    expect(suggestionText('> Open a side conversation about the login test')).toBe(
      'Open a side conversation about the login test',
    )

    // Tool and marker routes also reject echoed side-chat instructions.
    const noted: string[] = []
    const tools = new SuggestTools({
      note: (_sessionId, message) => {
        noted.push(message)
        return true
      },
    })
    const toolResult = tools.call(
      { sessionId: 's1', project: '/repo', subagent: false },
      'suggest_next_message',
      { message: firstSideLine },
    )
    expect(toolResult.isError).toBe(true)
    expect(noted).toEqual([])
    expect(stripSuggestionMarker(`Done.\n<!--kettu-next: ${firstSideLine}-->`)).toEqual({
      text: 'Done.',
      suggestion: null,
      status: 'malformed',
    })
  })
})

describe('fake-agent next-message suggestion and side chat', () => {
  const hosts: TestHost[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  it('produces a real follow-up suggestion instead of echoing side-chat instructions', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const window = host.connect()
    const { id } = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
      prompt: [{ type: 'text', text: 'Fix the flaky login test' }],
    })
    await window.open(id)
    await window.untilEntry(id, (entry) => entry.kind === 'turn_end')
    await window.untilStatus(id, 'ready')
    await window.until(() => window.thread(id).session.suggestion != null)

    const suggestion = window.thread(id).session.suggestion
    expect(suggestion).toBe('Run the tests to verify the fix')
    expect(suggestion).not.toContain('You are in a side conversation')

    // Asking a side question answers the question cleanly without polluting the composer suggestion.
    await window.request('sessions.sideAsk', {
      sessionId: id,
      question: 'Why did the login test flake?',
    })
    await window.until(
      () => window.thread(id).session.sideChat?.entries.at(-1)?.status === 'answered',
    )
    const entry = window.thread(id).session.sideChat?.entries.at(-1)
    expect(entry?.answer).not.toContain('You are in a side conversation')
    expect(entry?.answer).toContain('Why did the login test flake?')
    expect(window.thread(id).session.suggestion).toBe('Run the tests to verify the fix')
  }, 30_000)
})
