import { parseAst } from 'vite'
import { describe, expect, it } from 'vitest'
import { asciiSource, taggedOutsideAscii } from '../../tools/build/ascii-source'

const filler = `/* ${'x'.repeat(2000)} */`
/** The value `code` has once escaped, which must be the one it had before. */
function both(code: string): [before: unknown, after: unknown] {
  const escaped = asciiSource(`${filler}(${code})`)
  expect(escaped).not.toMatch(/[\u0080-\uffff]/)
  return [(0, eval)(code), (0, eval)(escaped)]
}

describe('writing built scripts in ASCII', () => {
  it('keeps what strings, templates and names mean', () => {
    for (const code of [
      `'发送 → 😀'`,
      `'a\\\\中'`,
      '`第 ${1 + 1} 步\\n…`',
      '`\\中 \\\\中`',
      `({ 名字: 1, "键": 2 })`,
      `(() => { const 变量 = 3; return 变量 })()`,
    ]) {
      const [before, after] = both(code)
      expect(after).toEqual(before)
    }
  })

  it('keeps what regular expressions match', () => {
    for (const [code, text] of [
      ['/[。！？]+/g', '好。真的！？'],
      ['/[\\。\\、]/g', '一、二。'],
      ['/[\\u4e00-龥]+/g', 'a中文b'],
      ['/[😀-😎]/gu', 'x😃y'],
      ['/(?<词>[一-龥]+)/', 'a中文'],
    ] as const) {
      const [before, after] = both(code) as [RegExp, RegExp]
      expect(text.match(after)).toEqual(text.match(before))
      expect(text.match(after)).not.toBeNull()
    }
  })

  it('leaves a file alone that would only grow', () => {
    for (const code of [
      `const a = 'plain'`,
      `const a = 'é'`,
      `const a = '几乎全部都是中文的一个文件'`,
    ])
      expect(asciiSource(code)).toBe(code)
  })

  it('finds a tagged template that would read the escapes', () => {
    expect(taggedOutsideAscii(parseAst('const a = [String.raw`路径`]'))).toBe('路径')
    expect(
      taggedOutsideAscii(parseAst('const a = [String.raw`path`, `路径`, `${"路"}`]')),
    ).toBeNull()
  })
})
