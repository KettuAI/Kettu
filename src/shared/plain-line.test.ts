import { describe, expect, it } from 'vitest'
import { plainLine } from './plain-line'

describe('plainLine', () => {
  it('takes the backticks inside emphasized text away', () => {
    expect(plainLine('**已完成 `@research` 的 `ROLE.md` 初始化**')).toBe(
      '已完成 @research 的 ROLE.md 初始化',
    )
    expect(plainLine('***Done*** with ~~`old`~~ _`new`_ and [`a[0]`](https://x.test/a_b_c)')).toBe(
      'Done with old new and a[0]',
    )
    expect(plainLine('Moved **src/shared/** and *docs/*')).toBe('Moved src/shared/ and docs/')
    expect(plainLine('已**完成**了，*重点*在这')).toBe('已完成了，重点在这')
  })

  it('keeps the symbols that are not Markdown', () => {
    for (const [markdown, plain] of [
      ['Formats `*.ts` and `*.js`, not `**/*.md`', 'Formats *.ts and *.js, not **/*.md'],
      ['Renames `__init__` to `_a_`', 'Renames __init__ to _a_'],
      ['Uses `` a`b `` once', 'Uses a`b once'],
    ] as const) {
      expect(plainLine(markdown)).toBe(plain)
    }
    for (const plain of [
      'Formats *.ts and *.js',
      'Checks src/*.ts, lib/*.js and src/**/*.ts, lib/**/*.js',
      'Renames snake_case_name to other_name',
      'So 2 * 3 * 4 is 24, and 2*3*4 too',
      'Runs at */5 * * * *',
    ]) {
      expect(plainLine(plain)).toBe(plain)
    }
  })

  it('drops headings, list marks and quotes, and an unclosed backtick', () => {
    expect(plainLine('## Title\n- one\n- *two*\n> 3')).toBe('Title one two 3')
    expect(plainLine('Wrote `ROLE.md')).toBe('Wrote ROLE.md')
  })

  it('takes time in proportion to the text, whatever its symbols', () => {
    const count = 200_000
    const started = performance.now()
    for (const piece of [
      '*a ',
      '`',
      '` `` ',
      '[',
      '](',
      '[a](',
      '_a',
      '**a*',
      '~~a ',
      '\n> ',
      ' ',
    ]) {
      plainLine(piece.repeat(count))
    }
    // Two passes nested over any of these take minutes.
    expect(performance.now() - started).toBeLessThan(10_000)
  }, 60_000)
})
