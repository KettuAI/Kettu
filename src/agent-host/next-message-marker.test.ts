import { describe, expect, it } from 'vitest'
import { AgySuggestionStripper, stripSuggestionMarker } from './next-message-marker'

function streamChunks(
  input: string,
  chunkSize: number,
  assertNoLeak?: (emittedSoFar: string) => void,
): { text: string; suggestion: string | null; status: string } {
  const stripper = new AgySuggestionStripper()
  let emitted = ''
  for (let i = 0; i < input.length; i += chunkSize) {
    emitted += stripper.push(input.slice(i, i + chunkSize))
    assertNoLeak?.(emitted)
  }
  const tail = stripper.finish('end')
  return {
    text: emitted + tail.text,
    suggestion: tail.suggestion,
    status: tail.status,
  }
}

describe('AgySuggestionStripper and stripSuggestionMarker (#6141)', () => {
  it('strips trailing marker when a backtick or tilde fence is left unclosed', () => {
    const cases = [
      {
        body: '```text\nDone implementing the fix.',
        suggestion: 'Run the unit tests',
      },
      {
        body: '~~~markdown\nSummary line',
        suggestion: 'Open the pull request',
      },
      {
        body: '```text',
        suggestion: 'Continue',
      },
    ]

    for (const { body, suggestion } of cases) {
      const full = `${body}\n<!--kettu-next: ${suggestion}-->`
      expect(stripSuggestionMarker(full)).toEqual({
        text: body,
        suggestion,
        status: 'hit',
      })

      for (const size of [1, 2, 5, 17]) {
        const streamed = streamChunks(full, size, (soFar) => {
          expect(soFar).not.toContain('<!--')
          expect(soFar).not.toContain('kettu-next')
        })
        expect(streamed).toEqual({
          text: body,
          suggestion,
          status: 'hit',
        })
      }
    }
  })

  it('strips trailing marker after nested triple-backtick fence inversion without mid-stream leaks', () => {
    const body = [
      '```markdown',
      '1. Example',
      '   ```css',
      '   a {}',
      '   ```',
      '```',
      'Done',
    ].join('\n')
    const full = `${body}\n<!--kettu-next: Confirm and commit-->\n`

    expect(stripSuggestionMarker(full)).toEqual({
      text: body,
      suggestion: 'Confirm and commit',
      status: 'hit',
    })

    for (const size of [1, 2, 4, 11]) {
      const streamed = streamChunks(full, size, (soFar) => {
        expect(soFar).not.toContain('<!--')
        expect(soFar).not.toContain('kettu-next')
      })
      expect(streamed).toEqual({
        text: body,
        suggestion: 'Confirm and commit',
        status: 'hit',
      })
    }
  })

  it('handles nested 4-backtick fences both when balanced and when left open', () => {
    const balancedBody = [
      '````markdown',
      '```html',
      '<!--kettu-next: Literal example inside 4-backtick fence-->',
      '```',
      '````',
    ].join('\n')
    const balancedFull = `${balancedBody}\n<!--kettu-next: Real trailing suggestion-->`

    expect(stripSuggestionMarker(balancedFull)).toEqual({
      text: balancedBody,
      suggestion: 'Real trailing suggestion',
      status: 'hit',
    })
    for (const size of [1, 3, 7]) {
      expect(streamChunks(balancedFull, size)).toEqual({
        text: balancedBody,
        suggestion: 'Real trailing suggestion',
        status: 'hit',
      })
    }

    // Outer 4-backtick fence closed only by a 3-backtick inner fence stays open at EOF.
    const unclosedOuter = ['````markdown', '```js', 'console.log(1)', '```'].join('\n')
    const unclosedFull = `${unclosedOuter}\n<!--kettu-next: Check build output-->`
    expect(stripSuggestionMarker(unclosedFull)).toEqual({
      text: unclosedOuter,
      suggestion: 'Check build output',
      status: 'hit',
    })
    for (const size of [1, 2, 9]) {
      const streamed = streamChunks(unclosedFull, size, (soFar) => {
        expect(soFar).not.toContain('<!--')
        expect(soFar).not.toContain('kettu-next')
      })
      expect(streamed).toEqual({
        text: unclosedOuter,
        suggestion: 'Check build output',
        status: 'hit',
      })
    }
  })

  it('handles list-indented and blockquote-prefixed fences cleanly', () => {
    const listCases = [
      ['- ```js', '  example()', '  ```'].join('\n'),
      ['1. ```js', '   example()', '   ```'].join('\n'),
      ['10. ```ts', '    const x = 1', '    ```'].join('\n'),
      ['> ```js', '> example()', '> ```'].join('\n'),
    ]

    for (const body of listCases) {
      const full = `${body}\n<!--kettu-next: Keep inspecting-->`
      expect(stripSuggestionMarker(full)).toEqual({
        text: body,
        suggestion: 'Keep inspecting',
        status: 'hit',
      })
      for (const size of [1, 2, 6]) {
        const streamed = streamChunks(full, size, (soFar) => {
          expect(soFar).not.toContain('<!--')
          expect(soFar).not.toContain('kettu-next')
        })
        expect(streamed).toEqual({
          text: body,
          suggestion: 'Keep inspecting',
          status: 'hit',
        })
      }
    }

    // Balanced list-indented fence containing literal example markers (complete and unclosed)
    // stays verbatim.
    const listLiteral = [
      '- ```markdown',
      '  <!--kettu-next: Unclosed example inside list fence',
      '  <!--kettu-next: Complete example inside list fence-->',
      '  ```',
    ].join('\n')
    expect(stripSuggestionMarker(listLiteral)).toEqual({
      text: listLiteral,
      suggestion: null,
      status: 'miss',
    })
    expect(streamChunks(listLiteral, 1)).toEqual({
      text: listLiteral,
      suggestion: null,
      status: 'miss',
    })
  })

  it('preserves literal marker examples inside balanced code blocks verbatim', () => {
    const balancedCases = [
      ['```markdown', '<!--kettu-next: Inside backtick-->', '```'].join('\n'),
      ['```markdown', '<!--kettu-next: Inside backtick-->', '', '```'].join('\n'),
      ['```markdown', '<!--kettu-next: Example 1-->', '<!--kettu-next: Example 2-->', '```'].join(
        '\n',
      ),
      ['~~~html', '<!--kettu-next: Inside tilde-->', '~~~'].join('\n'),
      [
        '```markdown',
        '<!--kettu-next: Unclosed example inside balanced fence',
        'next line',
        '```',
      ].join('\n'),
      ['```markdown', `<!--kettu-next: ${'a'.repeat(2100)}-->`, '```'].join('\n'),
      '```markdown\r\n<!--kettu-next: CRLF inside-->\r\n```',
    ]

    for (const sample of balancedCases) {
      expect(stripSuggestionMarker(sample)).toEqual({
        text: sample,
        suggestion: null,
        status: 'miss',
      })
      for (const size of [1, 3, 13]) {
        expect(streamChunks(sample, size)).toEqual({
          text: sample,
          suggestion: null,
          status: 'miss',
        })
      }
    }
  })

  it('streams ordinary lines inside an open fence incrementally and bounds whitespace lookahead', () => {
    const stripper = new AgySuggestionStripper()
    expect(stripper.push('```ts\n')).toBe('```ts')
    expect(stripper.push('const a = 1\n')).toBe('\nconst a = 1')
    expect(stripper.push('const b = 2\n')).toBe('\nconst b = 2')

    // Exceeding the in-fence leading whitespace cap flushes incrementally rather than holding forever.
    const manyBlanks = '\n'.repeat(300)
    const flushedBlanks = stripper.push(manyBlanks)
    expect(flushedBlanks.length).toBeGreaterThan(0)

    // A trailing marker after those blanks is still recognized and stripped cleanly.
    expect(stripper.push('<!--kettu-next: Format the code-->')).toBe('')
    const finished = stripper.finish('end')
    expect(finished).toEqual({
      text: '',
      suggestion: 'Format the code',
      status: 'hit',
    })
  })

  it('handles CRLF closing fences, NONE markers, boundary flushes, and aborts cleanly', () => {
    // CRLF closing fence + trailing marker leaves no stray CR.
    const crlf = '```js\r\nfoo()\r\n```\r\n<!--kettu-next: Ship it-->\r\n'
    expect(streamChunks(crlf, 1)).toEqual({
      text: '```js\r\nfoo()\r\n```',
      suggestion: 'Ship it',
      status: 'hit',
    })

    // NONE marker inside an unclosed fence is stripped with miss status.
    expect(stripSuggestionMarker('```text\ndone\n<!--kettu-next: NONE-->')).toEqual({
      text: '```text\ndone',
      suggestion: null,
      status: 'miss',
    })

    // Incomplete marker without closing `-->` inside an open fence is preserved on normal end,
    // while an aborted turn discards partial markers so they never leak.
    const incompleteInFence = '```html\n<!--kettu-next: incomplete example'
    expect(stripSuggestionMarker(incompleteInFence)).toEqual({
      text: incompleteInFence,
      suggestion: null,
      status: 'miss',
    })
    const abortStripper = new AgySuggestionStripper()
    const head = abortStripper.push('```text\nDone\n<!--kettu-next: partial')
    const abortTail = abortStripper.finish('abort')
    expect(head + abortTail.text).toBe('```text\nDone')
    expect(abortTail.status).toBe('ignored')

    // flushBoundary() extracts a complete trailing marker even when a fence stayed open.
    const boundaryStripper = new AgySuggestionStripper()
    const emitted = boundaryStripper.push('```text\nDone\n<!--kettu-next: Run lint-->')
    expect(emitted).toBe('```text\nDone')
    expect(boundaryStripper.flushBoundary()).toEqual({
      text: '',
      marker: { status: 'hit', suggestion: 'Run lint' },
    })
  })

  it('strips well-formed markers and keeps trailing text when text follows --> on the same line (#7021)', () => {
    const cases: Array<{
      input: string
      expected: { text: string; suggestion: string | null; status: string }
    }> = [
      {
        input: 'All done.\n<!--kettu-next: Check gallery v3-->tracer',
        expected: { text: 'All done.\ntracer', suggestion: 'Check gallery v3', status: 'hit' },
      },
      {
        input: 'All done.\n<!--kettu-next: Run unit tests-->  tracer',
        expected: { text: 'All done.\ntracer', suggestion: 'Run unit tests', status: 'hit' },
      },
      {
        input: '<!--kettu-next: Open the PR-->tracer',
        expected: { text: 'tracer', suggestion: 'Open the PR', status: 'hit' },
      },
      {
        input: 'All done.\r\n<!--kettu-next: Ship it-->tracer',
        expected: { text: 'All done.\r\ntracer', suggestion: 'Ship it', status: 'hit' },
      },
      {
        input: 'All done.\n<!--kettu-next: NONE-->tracer',
        expected: { text: 'All done.\ntracer', suggestion: null, status: 'miss' },
      },
      {
        input: 'All done.\n<!--kettu-next:   -->tracer',
        expected: { text: 'All done.\ntracer', suggestion: null, status: 'malformed' },
      },
      {
        input: 'All done.\n<!--kettu-next: First--><!--kettu-next: Second-->',
        expected: { text: 'All done.', suggestion: 'Second', status: 'hit' },
      },
      {
        input: 'All done.\n<!--kettu-next: First-->tracer\n<!--kettu-next: Second-->',
        expected: { text: 'All done.\ntracer', suggestion: 'Second', status: 'hit' },
      },
      {
        input: 'All done.\n<!--kettu-next: Review diff--><details>info</details>',
        expected: {
          text: 'All done.\n<details>info</details>',
          suggestion: 'Review diff',
          status: 'hit',
        },
      },
      {
        input: 'All done.\n<!--kettu-next: Mid-reply suggestion-->\nMore prose.',
        expected: {
          text: 'All done.\nMore prose.',
          suggestion: 'Mid-reply suggestion',
          status: 'hit',
        },
      },
      {
        input: 'All done.\n\n  <!--kettu-next: Mid-reply suggestion-->\nMore prose.',
        expected: {
          text: 'All done.\n\nMore prose.',
          suggestion: 'Mid-reply suggestion',
          status: 'hit',
        },
      },
      {
        input: '<!--kettu-next: Leading suggestion-->\nMore prose.',
        expected: {
          text: 'More prose.',
          suggestion: 'Leading suggestion',
          status: 'hit',
        },
      },
    ]

    for (const { input, expected } of cases) {
      expect(stripSuggestionMarker(input)).toEqual(expected)
      for (const size of [1, 2, 5, 17]) {
        const streamed = streamChunks(input, size, (soFar) => {
          expect(soFar).not.toContain('<!--')
          expect(soFar).not.toContain('kettu-next')
        })
        expect(streamed).toEqual(expected)
      }
    }

    // Balanced code fence containing a marker followed by text on the same line stays verbatim.
    const fenced = ['```html', '<!--kettu-next: Inside fence--> trailing', '```'].join('\n')
    expect(stripSuggestionMarker(fenced)).toEqual({
      text: fenced,
      suggestion: null,
      status: 'miss',
    })
    for (const size of [1, 3, 13]) {
      expect(streamChunks(fenced, size)).toEqual({
        text: fenced,
        suggestion: null,
        status: 'miss',
      })
    }

    // flushBoundary(), finish('abort'), and finish('replay') keep trailing text clean.
    const boundary = new AgySuggestionStripper()
    expect(boundary.push('All done.\n<!--kettu-next: Run tests-->tracer')).toBe('All done.\ntracer')
    expect(boundary.flushBoundary()).toEqual({
      text: '',
      marker: { status: 'hit', suggestion: 'Run tests' },
    })

    const aborted = new AgySuggestionStripper()
    expect(aborted.push('All done.\n<!--kettu-next: Run tests-->tracer')).toBe('All done.\ntracer')
    expect(aborted.finish('abort')).toEqual({ text: '', suggestion: null, status: 'ignored' })

    const replayed = new AgySuggestionStripper()
    expect(replayed.push('All done.\n<!--kettu-next: Run tests-->tracer')).toBe('All done.\ntracer')
    expect(replayed.finish('replay')).toEqual({ text: '', suggestion: null, status: 'ignored' })
  })

  it('strips well-formed markers following text on the same line outside inline code and fences (#7127)', () => {
    const stripCases: Array<{
      input: string
      expected: { text: string; suggestion: string | null; status: string }
    }> = [
      {
        input: 'Done. <!--kettu-next: Run the tests-->',
        expected: { text: 'Done.', suggestion: 'Run the tests', status: 'hit' },
      },
      {
        input: 'Done.<!--kettu-next: Run the tests-->',
        expected: { text: 'Done.', suggestion: 'Run the tests', status: 'hit' },
      },
      {
        input: 'Done.   \t <!--kettu-next: Run the tests-->  \n',
        expected: { text: 'Done.', suggestion: 'Run the tests', status: 'hit' },
      },
      {
        input: 'Done. <!--kettu-next: NONE-->',
        expected: { text: 'Done.', suggestion: null, status: 'miss' },
      },
      {
        input: 'Done. <!--kettu-next:   -->',
        expected: { text: 'Done.', suggestion: null, status: 'malformed' },
      },
      {
        input: 'Done. <!--kettu-next: Run tests--> More prose.',
        expected: { text: 'Done. More prose.', suggestion: 'Run tests', status: 'hit' },
      },
      {
        input: 'Done.<!--kettu-next: Run tests--> More prose.',
        expected: { text: 'Done. More prose.', suggestion: 'Run tests', status: 'hit' },
      },
      {
        input: 'Done. <!--kettu-next: Run tests-->\nNext line.',
        expected: { text: 'Done.\nNext line.', suggestion: 'Run tests', status: 'hit' },
      },
      {
        input: 'Done. <!--kettu-next: Run tests-->\r\nNext line.',
        expected: { text: 'Done.\r\nNext line.', suggestion: 'Run tests', status: 'hit' },
      },
      {
        input: 'Done. <!--kettu-next: First--><!--kettu-next: Second-->',
        expected: { text: 'Done.', suggestion: 'Second', status: 'hit' },
      },
      {
        input: 'Done. <!--kettu-next: First--> <!--kettu-next: Second-->',
        expected: { text: 'Done.', suggestion: 'Second', status: 'hit' },
      },
      {
        input: 'Done. <!--kettu-next: First-->\n<!--kettu-next: Second-->',
        expected: { text: 'Done.', suggestion: 'Second', status: 'hit' },
      },
      {
        input: 'Updated `foo.ts`. <!--kettu-next: Run tests-->',
        expected: { text: 'Updated `foo.ts`.', suggestion: 'Run tests', status: 'hit' },
      },
      {
        input: 'Updated `foo.ts`<!--kettu-next: Run tests-->',
        expected: { text: 'Updated `foo.ts`', suggestion: 'Run tests', status: 'hit' },
      },
      {
        input: 'Code `foo\\` <!--kettu-next: Run tests-->',
        expected: { text: 'Code `foo\\`', suggestion: 'Run tests', status: 'hit' },
      },
      {
        input: 'Escaped \\` <!--kettu-next: Run tests-->',
        expected: { text: 'Escaped \\`', suggestion: 'Run tests', status: 'hit' },
      },
      {
        input: 'Unclosed `foo\nDone. <!--kettu-next: Run tests-->',
        expected: { text: 'Unclosed `foo\nDone.', suggestion: 'Run tests', status: 'hit' },
      },
      {
        input: 'Done. <!--kettu-next: Run `pnpm test`--> <!--kettu-next: Open PR-->',
        expected: { text: 'Done.', suggestion: 'Open PR', status: 'hit' },
      },
      {
        input: 'Done. <<!--kettu-next: Run tests-->',
        expected: { text: 'Done. <', suggestion: 'Run tests', status: 'hit' },
      },
      {
        input: 'a < b <!--kettu-next: Run tests-->',
        expected: { text: 'a < b', suggestion: 'Run tests', status: 'hit' },
      },
    ]

    for (const { input, expected } of stripCases) {
      expect(stripSuggestionMarker(input)).toEqual(expected)
      for (const size of [1, 2, 5, 17]) {
        const streamed = streamChunks(input, size, (soFar) => {
          expect(soFar).not.toContain('<!--')
          expect(soFar).not.toContain('kettu-next')
        })
        expect(streamed).toEqual(expected)
      }
    }

    // Regular comments, inline code examples, and fenced code stay intact alongside real markers.
    const mixedCases: Array<{
      input: string
      expected: { text: string; suggestion: string | null; status: string }
    }> = [
      {
        input: 'Use `<!--kettu-next: example-->` in your reply.',
        expected: {
          text: 'Use `<!--kettu-next: example-->` in your reply.',
          suggestion: null,
          status: 'miss',
        },
      },
      {
        input: 'Use ``<!--kettu-next: `foo`-->`` in your reply.',
        expected: {
          text: 'Use ``<!--kettu-next: `foo`-->`` in your reply.',
          suggestion: null,
          status: 'miss',
        },
      },
      {
        input: 'Path \\\\`<!--kettu-next: literal-->`',
        expected: {
          text: 'Path \\\\`<!--kettu-next: literal-->`',
          suggestion: null,
          status: 'miss',
        },
      },
      {
        input: 'Use `<!--kettu-next: example-->` here. <!--kettu-next: Real next-->',
        expected: {
          text: 'Use `<!--kettu-next: example-->` here.',
          suggestion: 'Real next',
          status: 'hit',
        },
      },
      {
        input: 'Done. <!--kettu-next: First--> `<!--kettu-next: literal-->`',
        expected: {
          text: 'Done. `<!--kettu-next: literal-->`',
          suggestion: 'First',
          status: 'hit',
        },
      },
      {
        input: 'Done. <!-- regular comment --> <!--kettu-next: Run tests-->',
        expected: {
          text: 'Done. <!-- regular comment -->',
          suggestion: 'Run tests',
          status: 'hit',
        },
      },
      {
        input: ['```html', '<p>Done.</p> <!--kettu-next: Inside fence-->', '```'].join('\n'),
        expected: {
          text: ['```html', '<p>Done.</p> <!--kettu-next: Inside fence-->', '```'].join('\n'),
          suggestion: null,
          status: 'miss',
        },
      },
      {
        input: ['~~~html <!--kettu-next: In fence info-->', 'body', '~~~'].join('\n'),
        expected: {
          text: ['~~~html <!--kettu-next: In fence info-->', 'body', '~~~'].join('\n'),
          suggestion: null,
          status: 'miss',
        },
      },
    ]

    for (const { input, expected } of mixedCases) {
      expect(stripSuggestionMarker(input)).toEqual(expected)
      for (const size of [1, 2, 5, 17]) {
        expect(streamChunks(input, size)).toEqual(expected)
      }
    }

    // Unclosed same-line marker never leaks on end, newline, or abort; flushBoundary strips cleanly.
    expect(stripSuggestionMarker('Done. <!--kettu-next: partial')).toEqual({
      text: 'Done.',
      suggestion: null,
      status: 'malformed',
    })
    expect(stripSuggestionMarker('Done. <!--kettu-next: partial\nNext line.')).toEqual({
      text: 'Done.\nNext line.',
      suggestion: null,
      status: 'malformed',
    })

    const aborted = new AgySuggestionStripper()
    expect(aborted.push('Done. <!--kettu-next: partial')).toBe('Done.')
    expect(aborted.finish('abort')).toEqual({ text: '', suggestion: null, status: 'ignored' })

    const boundary = new AgySuggestionStripper()
    expect(boundary.push('Done. <!--kettu-next: Run tests-->')).toBe('Done.')
    expect(boundary.flushBoundary()).toEqual({
      text: '',
      marker: { status: 'hit', suggestion: 'Run tests' },
    })

    const replayed = new AgySuggestionStripper()
    expect(replayed.push('Done. <!--kettu-next: Run tests-->')).toBe('Done.')
    expect(replayed.finish('replay')).toEqual({ text: '', suggestion: null, status: 'ignored' })
  })
})
