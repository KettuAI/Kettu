import { describe, expect, it } from 'vitest'
import { checkTemplate } from './check'
import { evaluate, parseExpression, TemplateError, type TemplateFormats } from './expression'
import { flag, group, list, number, optional, text, type ComponentSpec } from './schema'
import { parseTemplate } from './template'

const codeOf = (run: () => unknown): string => {
  try {
    run()
  } catch (error) {
    if (error instanceof TemplateError) return `${error.code}:${error.line}:${error.detail}`
    throw error
  }
  return 'ok'
}

describe('what a template may hold', () => {
  it.each([
    ['<script>alert(1)</script>', 'unknown-tag:1:script'],
    ['<iframe src="https://example.com"></iframe>', 'unknown-tag:1:iframe'],
    ['<style>b{}</style>', 'unknown-tag:1:style'],
    ['<a href="https://example.com">x</a>', 'unknown-tag:1:a'],
    ['<form><input name="x"></form>', 'unknown-tag:1:form'],
    ['<svg><foreignObject></foreignObject></svg>', 'unknown-tag:1:foreignObject'],
    ['<svg><use href="#a"/></svg>', 'unknown-tag:1:use'],
    ['<svg><image href="https://example.com/a.png"/></svg>', 'unknown-tag:1:image'],
    ['\n<b onclick="x()">a</b>', 'event-handler:2:onclick'],
    ['<b ONCLICK="x()">a</b>', 'event-handler:1:ONCLICK'],
    ['<b srcdoc="x">a</b>', 'unknown-attribute:1:srcdoc'],
    ['<b data-kettu-slot="composer">a</b>', 'unknown-attribute:1:data-kettu-slot'],
    ['<b slot="x">a</b>', 'unknown-attribute:1:slot'],
    ['<k-ring onload="x"/>', 'event-handler:1:onload'],
    ['<k-ring href="x"/>', 'unknown-attribute:1:href'],
    ['<img src="https://example.com/a.png">', 'image:1:https://example.com/a.png'],
    ['<img src="assets/../../a.png">', 'image:1:assets/../../a.png'],
    ['<img src="data:image/png;base64,AA">', 'image:1:data:image/png;base64,AA'],
    ['<b>a', 'unclosed:1:b'],
    ['<b><i>a</b></i>', 'unclosed:1:i'],
    ['a</b>', 'stray-close:1:b'],
    ['a < b', 'syntax:1:< b'],
    ['<b>{a.b</b>', 'expression:1:{a.b</b>'],
    ['<b>'.repeat(70), 'too-deep:1:b'],
  ])('refuses %s', (source, code) => {
    expect(codeOf(() => parseTemplate(source))).toBe(code)
  })

  it('reads elements, conditions, actions and images', () => {
    const template = parseTemplate(
      '<div class="a {b}" k-if="b > 1" k-action="open" k-fold="2">{b | percent} &amp; more<img src="assets/a.png"></div>',
    )
    expect(template.images).toEqual(['assets/a.png'])
    expect(template.children).toMatchObject([
      {
        tag: 'div',
        action: 'open',
        fold: 2,
        when: { type: 'binary', op: '>' },
        attributes: { class: ['a ', { type: 'field', name: 'b' }] },
        children: [
          { type: 'text', value: [{ type: 'format', name: 'percent' }, ' & more'] },
          { tag: 'img', attributes: { src: 'assets/a.png' } },
        ],
      },
    ])
  })
})

describe('expressions', () => {
  const formats = new Proxy({} as TemplateFormats, {
    get: () => (value: unknown) => `<${String(value)}>`,
  })
  const run = (source: string, scope: Record<string, unknown>): unknown =>
    evaluate(parseExpression(source, 1), scope, formats)

  it('reaches only what the data itself holds', () => {
    const scope = { a: { b: 1 }, list: ['x', 'y'], word: 'abc', f: () => 1 }
    for (const source of [
      'constructor',
      'a.constructor',
      'a.__proto__',
      "a['constructor']",
      'a.toString',
      'word.constructor',
      'list.map',
      "list['map']",
      'f.call',
      'window',
      'globalThis',
    ]) {
      expect(run(source, scope), source).toBeUndefined()
    }
    expect(run('list.length + a.b', scope)).toBe(3)
    expect(run('list[1]', scope)).toBe('y')
  })

  it.each(['a()', 'a = 1', 'a;b', 'new a', '`a`', 'a => a', '{a}', 'a ? b', "a['b'", ''])(
    'refuses %s',
    (source) => {
      expect(codeOf(() => parseExpression(source, 3))).toMatch(/^expression:3:/)
    },
  )

  it('binds operators, choices and formats as written', () => {
    expect(run('1 + 2 * 3 == 7 && !no', {})).toBe(true)
    expect(run("n > 1 ? 'many' : 'one'", { n: 2 })).toBe('many')
    expect(run('n > 1 ? n : 0 | percent', { n: 2 })).toBe('<2>')
    expect(run("n ? n | percent : '-'", { n: 2 })).toBe('<2>')
    expect(run("n ? n | percent : '-'", { n: 0 })).toBe('-')
    expect(run("n ? n | percent | upper : '-' | lower", { n: 0 })).toBe('<->')
    expect(run('a ? b ? 1 : 2 | percent : 3', { a: 1, b: 0 })).toBe('<2>')
    expect(run('a ? b ? 1 : 2 | percent : 3', { a: 0 })).toBe(3)
    expect(run('a ? b : c | upper', { a: 1, b: 'b', c: 'c' })).toBe('<b>')
    expect(run('a ? b : (c | upper)', { a: 1, b: 'b', c: 'c' })).toBe('b')
    expect(run('10 - 2 - 3', {})).toBe(5)
    expect(run("missing.deep || 'none'", {})).toBe('none')
    expect(codeOf(() => parseExpression('n | shout', 1))).toBe('unknown-format:1:shout')
    expect(codeOf(() => parseExpression('('.repeat(5000), 1))).toMatch(/^too-deep/)
  })
})

describe('names a component does not give', () => {
  const spec = {
    about: '',
    fields: {
      cache: optional(group('', { left: number('') })),
      limits: list('', { label: text(''), full: flag('') }),
    },
    actions: { open: '' },
    parts: { place: '' },
  } as const satisfies ComponentSpec

  it('are found with their line, and what is there passes', () => {
    const found = (source: string): string[] =>
      checkTemplate(parseTemplate(source), spec).map((e) => `${e.code}:${e.line}:${e.detail}`)
    expect(
      found(
        '<b k-action="open">{cache.left}{lang}</b><k-part name="place"/>' +
          '<k-each of="limits" as="l">{l.label}{index}{limits[0].full}{limits.length}</k-each>',
      ),
    ).toEqual([])
    expect(
      found(
        '{nope}\n{cache.nope}\n<b k-action="nope">x</b><k-part name="nope"/>\n' +
          '<k-each of="limits" as="l">{l.nope}{limits[0].nope}</k-each>{l}',
      ),
    ).toEqual([
      'unknown-field:1:nope',
      'unknown-field:2:cache.nope',
      'unknown-action:3:nope',
      'unknown-part:3:nope',
      'unknown-field:4:l.nope',
      'unknown-field:4:limits[].nope',
      'unknown-field:4:l',
    ])
  })
})
