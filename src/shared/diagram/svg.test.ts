import { describe, expect, it } from 'vitest'
import { FLOW } from './flow.fixture'
import type { DiagramPage } from './format'
import { DARK_PALETTE } from './palette'
import { diagramSvg } from './svg'

const ATTACK = '</text><script>alert(1)</script><image href="https://example.com/x.png"/>'
const page: DiagramPage = {
  id: 'p',
  name: `</title>${ATTACK}`,
  nodes: [
    { id: 'lane', shape: 'lane', text: ATTACK },
    { id: 'a', shape: 'step', text: ATTACK, color: 'red', lane: 'lane' },
    { id: 'b', shape: 'note', text: `"onload="alert(1)" ${ATTACK}` },
    { id: 'c', shape: 'text', text: '&#x3c;script&#x3e; \u4f60\u597d' },
    { id: 'd', shape: 'decision', text: 'x' },
    { id: 'e', shape: 'data', text: 'x' },
    { id: 'f', shape: 'start-end', text: 'x' },
  ],
  edges: [
    { from: 'a', to: 'b', text: ATTACK, route: 'curve' },
    { from: 'b', to: 'c', route: 'line', dashed: true, arrow: 'both' },
  ],
}

describe('diagramSvg', () => {
  it('holds only shapes and words, and nothing that runs or fetches', () => {
    for (const { svg } of [diagramSvg(page), diagramSvg(page, DARK_PALETTE)]) {
      const tags = [...svg.matchAll(/<\/?([a-zA-Z][\w:-]*)/g)].map((match) => match[1])
      expect(new Set(tags)).toEqual(new Set(['svg', 'title', 'rect', 'path', 'text']))
      const names = [...svg.matchAll(/<[a-z]+((?:\s+[\w:-]+="[^"<>]*")*)\s*\/?>/g)].flatMap(
        (match) => [...match[1]!.matchAll(/\s([\w:-]+)=/g)].map((name) => name[1]!),
      )
      expect(names.filter((name) => /^on|href|style|src/i.test(name))).toEqual([])
      expect(svg.replace('http://www.w3.org/2000/svg', '')).not.toMatch(/="[^"]*(?:https?:|url\()/)
    }
  })

  it('stands Chinese lane names upright and turns English ones', () => {
    const { svg } = diagramSvg(FLOW)
    const titles = [...svg.matchAll(/<text [^>]*font-weight="600"[^>]*>[^<]*/g)].map(String)
    const of = (words: string) => titles.filter((title) => title.endsWith(`>${words}`))
    for (const char of '\u91c7\u8d2d\u4e0e\u7f16\u76ee') {
      expect(of(char)).toHaveLength(1)
      expect(of(char)[0]).not.toContain('rotate')
    }
    expect(of('Supplier')[0]).toContain('rotate(-90')
  })

  it('has a size that holds the page', () => {
    const { svg, width, height } = diagramSvg(page)
    expect(width).toBeGreaterThan(300)
    expect(height).toBeGreaterThan(100)
    expect(svg).toContain(`width="${width}" height="${height}"`)
    expect(svg).not.toContain('NaN')
    expect(diagramSvg({ ...page, nodes: [], edges: [] }).svg).not.toMatch(/NaN|Infinity/)
  })
})
