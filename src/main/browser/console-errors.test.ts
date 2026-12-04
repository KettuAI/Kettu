import { describe, expect, it } from 'vitest'
import { BROWSER_CONSOLE_ERROR_LIMITS, type BrowserConsoleError } from '@shared/browser'
import { appendConsoleError, parseCdpConsoleError } from './console-errors'

function seq(): () => string {
  let id = 0
  return () => `err-${++id}`
}

describe('parseCdpConsoleError', () => {
  it('parses Runtime.exceptionThrown with 1-based coordinates and formatted stack frames', () => {
    const entry = parseCdpConsoleError(
      'Runtime.exceptionThrown',
      {
        exceptionDetails: {
          text: 'Uncaught',
          url: 'http://localhost:5173/src/app.tsx',
          lineNumber: 14,
          columnNumber: 7,
          exception: {
            description:
              'TypeError: Cannot read properties of undefined (reading "name")\n    at render (http://localhost:5173/src/app.tsx:15:8)',
          },
          stackTrace: {
            callFrames: [
              {
                functionName: 'render',
                url: 'http://localhost:5173/src/app.tsx',
                lineNumber: 14,
                columnNumber: 7,
              },
              {
                functionName: '',
                url: 'http://localhost:5173/src/main.tsx',
                lineNumber: 3,
                columnNumber: 0,
              },
            ],
          },
        },
      },
      't1',
      seq(),
      1_700_000_000_000,
    )

    expect(entry).toEqual({
      id: 'err-1',
      tabId: 't1',
      level: 'error',
      text: 'TypeError: Cannot read properties of undefined (reading "name")',
      url: 'http://localhost:5173/src/app.tsx',
      line: 15,
      column: 8,
      stack:
        'at render (http://localhost:5173/src/app.tsx:15:8)\nat (anonymous) (http://localhost:5173/src/main.tsx:4:1)',
      timestamp: 1_700_000_000_000,
      count: 1,
    })
  })

  it('captures console.error and console.assert while ignoring non-error console levels', () => {
    const nextId = seq()
    expect(
      parseCdpConsoleError(
        'Runtime.consoleAPICalled',
        { type: 'log', args: [{ type: 'string', value: 'hello' }] },
        't1',
        nextId,
      ),
    ).toBeNull()
    expect(
      parseCdpConsoleError(
        'Runtime.consoleAPICalled',
        { type: 'warning', args: [{ type: 'string', value: 'careful' }] },
        't1',
        nextId,
      ),
    ).toBeNull()

    const errorEntry = parseCdpConsoleError(
      'Runtime.consoleAPICalled',
      {
        type: 'error',
        args: [
          { type: 'string', value: 'Request failed:' },
          { type: 'number', value: 500 },
          { type: 'object', description: 'Response {}' },
        ],
        stackTrace: {
          callFrames: [
            {
              functionName: 'fetchUsers',
              url: 'http://localhost:3000/api.js',
              lineNumber: 41,
              columnNumber: 11,
            },
          ],
        },
      },
      't1',
      nextId,
      100,
    )
    expect(errorEntry).toMatchObject({
      id: 'err-1',
      text: 'Request failed: 500 Response {}',
      url: 'http://localhost:3000/api.js',
      line: 42,
      column: 12,
      count: 1,
    })

    const assertEntry = parseCdpConsoleError(
      'Runtime.consoleAPICalled',
      { type: 'assert', args: [] },
      't1',
      nextId,
      200,
    )
    expect(assertEntry).toMatchObject({
      id: 'err-2',
      text: 'Assertion failed',
      url: '',
      line: 0,
      column: 0,
    })
  })

  it('captures Log.entryAdded errors and ignores non-error log entries', () => {
    const nextId = seq()
    expect(
      parseCdpConsoleError(
        'Log.entryAdded',
        { entry: { level: 'warning', text: 'Deprecation warning' } },
        't1',
        nextId,
      ),
    ).toBeNull()

    const entry = parseCdpConsoleError(
      'Log.entryAdded',
      {
        entry: {
          level: 'error',
          text: 'Failed to load resource: 404',
          url: 'http://localhost:3000/missing.js',
          lineNumber: 0,
        },
      },
      't1',
      nextId,
      300,
    )
    expect(entry).toMatchObject({
      id: 'err-1',
      text: 'Failed to load resource: 404',
      url: 'http://localhost:3000/missing.js',
      line: 1,
      column: 0,
    })
  })

  it('strips NUL bytes and clamps oversized page messages and stack traces', () => {
    const huge = `Error:\0 ${'x'.repeat(BROWSER_CONSOLE_ERROR_LIMITS.text + 400)}`
    const entry = parseCdpConsoleError(
      'Runtime.consoleAPICalled',
      {
        type: 'error',
        args: [{ type: 'string', value: huge }],
      },
      't1',
      seq(),
      400,
    )
    expect(entry).not.toBeNull()
    expect(entry!.text).not.toContain('\0')
    expect(entry!.text.length).toBeLessThanOrEqual(BROWSER_CONSOLE_ERROR_LIMITS.text + 2)
    expect(entry!.text.endsWith('...')).toBe(true)
  })
})

describe('appendConsoleError', () => {
  const makeError = (id: string, text: string, timestamp: number): BrowserConsoleError => ({
    id,
    tabId: 't1',
    level: 'error',
    text,
    url: 'http://localhost:3000/app.js',
    line: 10,
    column: 2,
    stack: null,
    timestamp,
    count: 1,
  })

  it('coalesces duplicate errors by incrementing count and moving them to the end', () => {
    let list: BrowserConsoleError[] = []
    list = appendConsoleError(list, makeError('e1', 'Boom', 10))
    list = appendConsoleError(list, makeError('e2', 'Other', 20))
    list = appendConsoleError(list, {
      ...makeError('e3', 'Boom', 30),
      stack: 'at fn (app.js:10:2)',
    })

    expect(list).toHaveLength(2)
    expect(list[0]).toMatchObject({ id: 'e2', text: 'Other', count: 1 })
    expect(list[1]).toMatchObject({
      id: 'e1',
      text: 'Boom',
      count: 2,
      timestamp: 30,
      stack: 'at fn (app.js:10:2)',
    })
  })

  it('caps stored errors at the configured limit by dropping the oldest entries', () => {
    let list: BrowserConsoleError[] = []
    for (let i = 1; i <= 5; i++) {
      list = appendConsoleError(list, makeError(`e${i}`, `Error ${i}`, i * 10), 3)
    }
    expect(list.map((item) => item.id)).toEqual(['e3', 'e4', 'e5'])
  })
})
