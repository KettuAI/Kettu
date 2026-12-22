import { describe, expect, it } from 'vitest'
import { parseSvgIcon, readSvgIcon, SVG_ICON_BYTES } from './svg-icon'

const NS = 'xmlns="http://www.w3.org/2000/svg"'
const svg = (inner: string, attrs = 'viewBox="0 0 24 24"') => `<svg ${NS} ${attrs}>${inner}</svg>`

describe('parseSvgIcon', () => {
  it('reads plain shapes and draws every colour in the text colour', () => {
    const icon = parseSvgIcon(
      `<?xml version="1.0"?>\n<!-- made by hand -->\n${svg(
        '<g stroke="#111" transform="translate(1 2)"><path d="M4 4h16v16H4z"/><circle cx="12" cy="12" r="3" transform="scale(2)"/></g>',
        'viewBox="0 0 24 24" width="24" height="24" fill="none" class="icon" stroke-width="1.5"',
      )}`,
    )
    expect(icon).toEqual({
      viewBox: '0 0 24 24',
      shapes: [
        {
          tag: 'path',
          attrs: {
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '1.5',
            transform: 'translate(1 2)',
            d: 'M4 4h16v16H4z',
          },
        },
        {
          tag: 'circle',
          attrs: {
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '1.5',
            transform: 'translate(1 2) scale(2)',
            cx: '12',
            cy: '12',
            r: '3',
          },
        },
      ],
    })
    expect(readSvgIcon(JSON.parse(JSON.stringify(icon)))).toEqual(icon)
  })

  it('takes the size of a file without a viewBox', () => {
    expect(parseSvgIcon(svg('<path d="M0 0"/>', 'width="16px" height="16"')).viewBox).toBe(
      '0 0 16 16',
    )
  })

  it.each([
    ['a script', svg('<script>alert(1)</script>')],
    ['a script beside a shape', svg('<path d="M0 0"/><script href="data:text/javascript,1"/>')],
    ['a handler', svg('<path d="M0 0" onload="alert(1)"/>')],
    ['a handler on the file', svg('<path d="M0 0"/>', 'viewBox="0 0 24 24" onload="alert(1)"')],
    ['a style', svg('<style>path{fill:url(https://example.com/x)}</style><path d="M0 0"/>')],
    ['a style attribute', svg('<path d="M0 0" style="background:url(//example.com)"/>')],
    ['a link', svg('<a href="javascript:alert(1)"><path d="M0 0"/></a>')],
    ['an image', svg('<image href="https://example.com/x.png"/>')],
    ['a use of another file', svg('<use xlink:href="https://example.com/x.svg#a"/>')],
    ['HTML inside', svg('<foreignObject><body onload="alert(1)"/></foreignObject>')],
    ['an animation', svg('<path d="M0 0"><animate attributeName="d" to="M1 1"/></path>')],
    ['a reference as a colour', svg('<path d="M0 0" fill="url(https://example.com/#a)"/>')],
    ['a filter', svg('<path d="M0 0" filter="url(#a)"/>')],
    ['a doctype', `<!DOCTYPE svg [<!ENTITY a "b">]>${svg('<path d="M0 0"/>')}`],
    ['an entity', svg('<path d="&#77;0 0"/>')],
    ['an instruction', `<?xml-stylesheet href="https://example.com/x.css"?>${svg('<path/>')}`],
    ['a CDATA section', svg('<![CDATA[<script>1</script>]]><path d="M0 0"/>')],
    ['text', svg('hello<path d="M0 0"/>')],
    ['a name every object has', svg('<path d="M0 0" constructor="x"/>')],
    ['a tag every object has', svg('<constructor/>')],
    ['a path that is not one', svg('<path d="M0 0 javascript:alert(1)"/>')],
    ['a transform that is not one', svg('<path d="M0 0" transform="url(#a)"/>')],
    [
      'another namespace',
      '<svg xmlns="http://www.w3.org/1999/xhtml" viewBox="0 0 1 1"><path/></svg>',
    ],
    ['no svg tag', '<path d="M0 0"/>'],
    ['tags that do not match', `<svg ${NS} viewBox="0 0 24 24"><g><path d="M0 0"/></svg>`],
    ['something after it', `${svg('<path d="M0 0"/>')}<script/>`],
    ['no shape', svg('')],
    ['no size', `<svg ${NS}><path d="M0 0"/></svg>`],
    ['a size of nothing', svg('<path d="M0 0"/>', 'viewBox="0 0 0 0"')],
    ['two colours', svg('<path d="M0 0" fill="#f00"/><path d="M1 1" fill="#00f"/>')],
    ['a file that is too large', svg(`<path d="${'M0 0'.repeat(SVG_ICON_BYTES / 4)}"/>`)],
  ])('refuses %s', (_what, source) => {
    expect(() => parseSvgIcon(source)).toThrow()
  })

  it('reads a long run of figures without going over it again and again', () => {
    const started = performance.now()
    const run = '1'.repeat(SVG_ICON_BYTES - 200)
    expect(() => parseSvgIcon(svg(`<path d="M0 0" stroke-width="${run}x"/>`))).toThrow()
    expect(() =>
      parseSvgIcon(svg(`<path d="M0 0" transform="scale(1)${' '.repeat(30_000)}x"/>`)),
    ).toThrow()
    expect(performance.now() - started).toBeLessThan(1_000)
  })
})

describe('readSvgIcon', () => {
  it.each([
    ['a tag that is not a shape', { viewBox: '0 0 1 1', shapes: [{ tag: 'script', attrs: {} }] }],
    [
      'an attribute that loads something',
      { viewBox: '0 0 1 1', shapes: [{ tag: 'path', attrs: { href: 'https://example.com' } }] },
    ],
    [
      'a value that is not text',
      { viewBox: '0 0 1 1', shapes: [{ tag: 'path', attrs: { d: { toString: 'M0' } } }] },
    ],
    ['a bad size', { viewBox: 'x', shapes: [{ tag: 'path', attrs: { d: 'M0 0' } }] }],
    ['a name', 'list'],
  ])('gives nothing for %s', (_what, value) => {
    expect(readSvgIcon(value)).toBeNull()
  })
})
