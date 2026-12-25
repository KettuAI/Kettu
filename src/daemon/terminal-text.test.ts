import { describe, expect, it } from 'vitest'
import { escapeControlChars, quoteCliValue } from './terminal-text'

describe('escapeControlChars', () => {
  it('leaves printable ASCII, CJK, emoji, and U+2028 unchanged', () => {
    const sample = 'hello 你好 😀 line\u2028sep'
    expect(escapeControlChars(sample)).toBe(sample)
  })

  it('escapes C0, DEL, and C1 control characters into visible sequences', () => {
    expect(escapeControlChars('\x00\x07\x08\t\n\r\x1b\x7f\u0080\u009b\u009d')).toBe(
      '\\x00\\x07\\x08\\t\\n\\r\\x1b\\x7f\\x80\\x9b\\x9d',
    )
  })

  it('preserves newlines when keepNewlines is set while escaping other controls', () => {
    expect(escapeControlChars('line1\n\x1b[31mline2\r\x07', { keepNewlines: true })).toBe(
      'line1\n\\x1b[31mline2\\r\\x07',
    )
  })
})

describe('quoteCliValue', () => {
  it('escapes controls and newlines and wraps in single quotes', () => {
    expect(quoteCliValue('a\nb\x1b[2Jc')).toBe("'a\\nb\\x1b[2Jc'")
  })

  it('truncates long inputs without splitting escape sequences or surrogate pairs', () => {
    const escaped = quoteCliValue('\x1b'.repeat(40), 10)
    expect(escaped).toBe("'\\x1b\\x1b...'")

    const emoji = quoteCliValue('😀'.repeat(50), 10)
    expect(emoji).toBe("'😀😀😀😀😀...'")
  })
})
