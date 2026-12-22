import { describe, expect, it } from 'vitest'
import { cleanServerText, cleanServerTitle, isSignInAnswer } from './ssh-sign-in'

describe('cleanServerText', () => {
  it('drops terminal escapes, control, invisible and direction-changing characters', () => {
    expect(cleanServerText('\u001b[31mCode\u001b[0m\u0007 \u202efor\u202c a\u200bb\u0000:')).toBe(
      'Code for ab:',
    )
    expect(cleanServerText('\u001b]0;Kettu\u0007Token')).toBe('Token')
    expect(cleanServerText('\u2066x\u2069\u3164\u061c')).toBe('x')
  })

  it('keeps the lines of a menu but no more than fit', () => {
    expect(cleanServerText('Pick:\r\n 1. Push\r\n\r\n\r\n\r\nOption: ')).toBe(
      'Pick:\n 1. Push\n\nOption:',
    )
    expect(cleanServerText(Array(100).fill('x').join('\n')).split('\n')).toHaveLength(24)
    expect([...cleanServerText('\u4f60'.repeat(5000))]).toHaveLength(1201)
    expect(cleanServerText(`e${'\u0301'.repeat(50)}`)).toHaveLength(5)
  })

  it('keeps a title on one line', () => {
    expect(cleanServerTitle('a\nb\u2028c')).toBe('a b c')
  })
})

describe('isSignInAnswer', () => {
  it('takes one short line of any script', () => {
    expect(isSignInAnswer('123456')).toBe(true)
    expect(isSignInAnswer(' \u53e3\u4ee4 "$x" ')).toBe(true)
    expect(isSignInAnswer('')).toBe(true)
  })

  it('refuses what could end the line, edit it, or is long', () => {
    for (const bad of ['a\nb', 'a\rb', 'a\0', '\u001b[A', '\u4f60'.repeat(400), 5, null]) {
      expect(isSignInAnswer(bad)).toBe(false)
    }
  })
})
