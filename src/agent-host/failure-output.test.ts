import { describe, expect, it } from 'vitest'
import { npmFailure } from './adapter-install'
import { failureDetails } from './failure-output'
import { TextRing } from './ring'

const crash = (error: string): string =>
  [
    'file:///opt/lib/node_modules/@openai/codex/bin/codex.js:100',
    '    throw new Error(',
    '    ^',
    '',
    error,
    '    at file:///opt/lib/node_modules/@openai/codex/bin/codex.js:100:11',
    '    at async onImport.tracePromise.__proto__ (node:internal/modules/esm/loader:663:26)',
    '    at async asyncRunEntryPointWithESMLoader (node:internal/modules/run_main:99:5)',
    '',
    'Node.js v24.0.0',
    '',
  ].join('\n')

function reasonOf(output: string): string {
  const ring = new TextRing(16 * 1024)
  ring.push(output)
  return npmFailure(ring)
}

describe('why a program failed (#9836)', () => {
  it('names the error of a crash rather than the end of its stack', () => {
    const missing =
      'Error: Missing optional dependency @openai/codex-darwin-arm64. Reinstall Codex: npm install -g @openai/codex@latest'
    expect(reasonOf(crash(missing))).toBe(missing)
    expect(failureDetails(crash(missing))).toEqual({
      output: crash(missing).trim(),
      cause: 'incomplete',
    })
    const library = 'dyld[71]: Library not loaded: @rpath/libfoo.dylib'
    expect(
      reasonOf(`${library}\n  Referenced from: /opt/codex\n  Reason: tried: '/opt/lib'\n`),
    ).toBe(library)
  })

  it('tells a Node.js that is too old from an incomplete install', () => {
    for (const error of [
      'Error [ERR_UNKNOWN_BUILTIN_MODULE]: No such built-in module: node:sqlite',
      "SyntaxError: Unexpected token '??='",
      'Error: This program requires Node.js 22 or later',
    ]) {
      expect(reasonOf(crash(error))).toBe(error)
      expect(failureDetails(crash(error)).cause).toBe('node')
    }
    expect(failureDetails(crash('TypeError: x is not a function'))).not.toHaveProperty('cause')
    expect(failureDetails(' \n')).toEqual({})
  })

  it("keeps npm's own error lines, and the last lines of output that names no error", () => {
    expect(reasonOf('Error: a\nnpm error code EACCES\nnpm error syscall mkdir\n')).toBe(
      'npm error code EACCES npm error syscall mkdir',
    )
    expect(reasonOf('one\ntwo\nthree\nfour\n')).toBe('two three four')
  })
})
