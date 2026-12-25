import { describe, expect, it } from 'vitest'
import { DIAGRAM_LIMITS, type Diagram, diagramText, parseDiagram } from './format'

const node = (id: string, more: object = {}) => ({ id, shape: 'step', text: id, ...more })
const file = (nodes: unknown, edges: unknown = [], more: object = {}): string =>
  JSON.stringify({ pages: [{ id: 'p', name: 'Page', nodes, edges, ...more }] })
const problems = (text: string): string => {
  const parsed = parseDiagram(text)
  return 'problems' in parsed ? parsed.problems.join('\n') : ''
}

describe('parseDiagram', () => {
  it('reads what it wrote, to the character', () => {
    const diagram: Diagram = {
      title: 'Refunds "quick" </script>',
      pages: [
        {
          id: 'main',
          name: '\u9000\u6b3e',
          direction: 'down',
          nodes: [
            { id: 'team', shape: 'lane', text: 'Team', x: 0, y: 0, w: 400, h: 200 },
            { id: '\u5ba1\u6838', shape: 'decision', text: 'a\nb', color: 'green', lane: 'team' },
            { id: 'same', shape: 'step', text: 'Same words' },
            { id: 'same-2', shape: 'step', text: 'Same words' },
          ],
          edges: [
            { from: 'same', to: 'same-2', text: 'yes', route: 'curve', dashed: true },
            { from: 'same-2', to: 'same-2', arrow: 'both', fromSide: 'top', toSide: 'left' },
          ],
        },
        { id: 'empty', name: 'Empty', nodes: [], edges: [] },
      ],
    }
    const text = diagramText(diagram)
    const parsed = parseDiagram(text)
    expect(parsed).toEqual({ diagram })
    expect('diagram' in parsed && diagramText(parsed.diagram)).toBe(text)
  })

  it('says what is wrong with a file that is no diagram', () => {
    expect(problems('{')).toContain('not valid JSON')
    for (const text of ['null', '[]', '3', '"x"']) expect(problems(text)).toContain('pages list')
    expect(problems('{"pages": []}')).toContain('1 to 30 pages')
    expect(problems('{"pages": [null, 4]}')).toContain('pages[1] must be an object')
    expect(problems(file({}))).toContain('pages[0].nodes must be a list')
    expect(problems(file([node('a')], {}))).toContain('pages[0].edges must be a list')
    expect(problems(file([null, 'x']))).toContain('pages[0].nodes[1] must be an object')
  })

  it('names the field of each thing that does not fit', () => {
    const said = problems(
      file(
        [
          node('a', { shape: 'circle' }),
          node('a', { color: '#ff0000' }),
          node('b c'),
          node('d', { text: '' }),
          node('e', { x: 4 }),
          node('f', { x: 1e9, y: 0 }),
          node('g', { lane: 'a' }),
          node('h', { href: 'https://example.com' }),
        ],
        [
          { from: 'a', to: 'nowhere' },
          { from: 'a', to: 'd', color: 'url(#x)', arrow: 'big' },
        ],
      ),
    )
    for (const part of [
      'nodes[0].shape must be one of',
      'nodes[1].id "a" is another node',
      'nodes[1].color must be one of gray, blue',
      'nodes[2].id must be',
      'nodes[3].text must not be empty',
      'nodes[4] has only one of x and y',
      'nodes[5].x must be a number',
      'nodes[6].lane "a" is no lane',
      'nodes[7] has an unknown field "href"',
      'edges[0].to "nowhere" is no node',
      'edges[1].color must be one of',
      'edges[1].arrow must be one of',
    ]) {
      expect(said).toContain(part)
    }
  })

  it('takes no other name for a color, and says where one stands', () => {
    const said = problems(
      file(
        [node('a', { color: 'amber' }), node('b', { color: 'purple' })],
        [{ from: 'a', to: 'b', color: 'orange' }],
      ),
    )
    expect(said).toContain('pages[0].nodes[1].color must be one of')
    expect(said).toContain('pages[0].edges[0].color must be one of')
    expect(said).not.toContain('nodes[0].color')
  })

  it('takes ids that are names of an object of their own as plain ids', () => {
    expect(problems(file([node('constructor'), node('__proto__')]))).toBe('')
    expect(problems(file([node('a')], [{ from: 'a', to: 'toString' }]))).toContain('no node')
  })

  it('refuses a lane in a lane, and characters that hide or reorder words', () => {
    const lanes = [node('a', { shape: 'lane' }), node('b', { shape: 'lane', lane: 'a' })]
    expect(problems(file(lanes))).toContain('a lane cannot stand in another')
    for (const bad of ['a\u0000b', 'a\u202eb', 'a\u001bb', '\ud800']) {
      expect(problems(file([node('a', { text: bad })]))).toContain('control characters')
    }
  })

  it('bounds the file, its pages, nodes, edges and words', () => {
    const L = DIAGRAM_LIMITS
    expect(problems(' '.repeat(L.file + 1))).toContain(`at most ${L.file}`)
    const many = Array.from({ length: L.nodes + 1 }, (_, i) => node(`n${i}`))
    expect(problems(file(many))).toContain(`a page holds at most ${L.nodes}`)
    const edges = Array.from({ length: L.edges + 1 }, () => ({ from: 'a', to: 'a' }))
    expect(problems(file([node('a')], edges))).toContain(`a page holds at most ${L.edges}`)
    expect(problems(file([node('a', { text: 'x'.repeat(L.text + 1) })]))).toContain('shorten it')
    const page = (id: number) => ({ id: `p${id}`, name: 'P', nodes: many.slice(1), edges: [] })
    const pages = Array.from({ length: 6 }, (_, i) => page(i))
    expect(problems(JSON.stringify({ pages }))).toContain(`at most ${L.allNodes} over its pages`)
    const more = Array.from({ length: L.pages + 1 }, (_, i) => ({ ...page(i), nodes: [] }))
    expect(problems(JSON.stringify({ pages: more }))).toContain(`at most ${L.pages}`)
  })

  it('accepts optional unique edge ids and rejects duplicate or invalid ones', () => {
    const diagram: Diagram = {
      pages: [
        {
          id: 'p',
          name: 'Page',
          nodes: [
            { id: 'a', shape: 'step', text: 'A' },
            { id: 'b', shape: 'step', text: 'B' },
          ],
          edges: [
            { id: 'e1', from: 'a', to: 'b', text: 'x' },
            { id: 'e2', from: 'a', to: 'b', text: 'y' },
          ],
        },
      ],
    }
    const text = diagramText(diagram)
    expect(parseDiagram(text)).toEqual({ diagram })
    const bad = problems(
      file(
        [node('a'), node('b')],
        [
          { id: 'e1', from: 'a', to: 'b' },
          { id: 'e1', from: 'a', to: 'b' },
          { id: 'bad id', from: 'a', to: 'b' },
        ],
      ),
    )
    expect(bad).toContain('edges[1].id "e1" is another edge')
    expect(bad).toContain('edges[2].id must be')
  })
})
