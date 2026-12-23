import { describe, expect, it } from 'vitest'
import type { DiagramPage } from './format'
import { diagramText, parseDiagram } from './format'
import { mermaidSentences, readMermaid } from './mermaid'
import { writeMermaid } from './mermaid-write'
import { mergeMermaid, placeDiagram } from './update'

const blank: DiagramPage = { id: 'p', name: 'Page', nodes: [], edges: [] }

function read(text: string) {
  const result = readMermaid(text)
  expect(result.problems).toEqual([])
  return { ...result, page: result.page! }
}
function said(text: string): string {
  const result = readMermaid(text)
  expect(result.page).toBeNull()
  return mermaidSentences(result.problems).join('\n')
}

const SWIMLANES = `---
title: Refund
---
%% who does what
flowchart LR
  subgraph customer [Customer]
    ask([Ask for a refund]) --> form[Fill in the form]
  end
  subgraph support["Support, 9; to 5"]
    check{In 30 days?}
  end
  form --> check
  check -->|yes| pay[(Ledger)]:::green
  check -. "no, late" .-> told([Told]); told --- pay
`

describe('readMermaid', () => {
  it('reads lanes, shapes, words and arrows', () => {
    const { page, notes } = read(SWIMLANES)
    expect(notes).toEqual([])
    expect(page.name).toBe('Refund')
    expect(page.direction).toBe('right')
    expect(page.nodes).toEqual([
      { id: 'customer', shape: 'lane', text: 'Customer' },
      { id: 'support', shape: 'lane', text: 'Support, 9; to 5' },
      { id: 'ask', shape: 'start-end', text: 'Ask for a refund', lane: 'customer' },
      { id: 'form', shape: 'step', text: 'Fill in the form', lane: 'customer' },
      { id: 'check', shape: 'decision', text: 'In 30 days?', lane: 'support' },
      { id: 'pay', shape: 'data', text: 'Ledger', color: 'green' },
      { id: 'told', shape: 'start-end', text: 'Told' },
    ])
    expect(page.edges).toEqual([
      { from: 'ask', to: 'form' },
      { from: 'form', to: 'check' },
      { from: 'check', to: 'pay', text: 'yes' },
      { from: 'check', to: 'told', text: 'no, late', dashed: true },
      { from: 'told', to: 'pay', arrow: 'none' },
    ])
  })

  it('reads chains, groups, long arrows, both ends and the words of any script', () => {
    const { page } = read(
      'graph TD\n\u5f00\u59cb["\u5f00\u59cb<br/>#quot;now#quot;"]-->A & B---->C<-->D\nA-- go on -->D\nC-.->A\nA--->|x|A',
    )
    expect(page.direction).toBe('down')
    expect(page.nodes[0]).toEqual({
      id: '\u5f00\u59cb',
      shape: 'step',
      text: '\u5f00\u59cb\n"now"',
    })
    expect(page.edges).toEqual([
      { from: '\u5f00\u59cb', to: 'A' },
      { from: '\u5f00\u59cb', to: 'B' },
      { from: 'A', to: 'C' },
      { from: 'B', to: 'C' },
      { from: 'C', to: 'D', arrow: 'both' },
      { from: 'A', to: 'D', text: 'go on' },
      { from: 'C', to: 'A', dashed: true },
      { from: 'A', to: 'A', text: 'x' },
    ])
  })

  it('names the line of whatever it cannot read', () => {
    expect(said('')).toContain('Line 1')
    expect(said('sequenceDiagram\n A->>B: hi')).toContain('Only flowcharts are read')
    expect(said('flowchart LR\n A --> B\n\n A => B')).toContain('Line 4: Expected an arrow')
    expect(said('flowchart LR\n A[never closed\n B --> C')).toContain('Line 2: A[ is never closed')
    expect(said('flowchart LR\n A --> ')).toContain('Line 2: Expected a node at the end')
    expect(said('flowchart LR\n A -- words B')).toContain('Line 2: The arrow')
    expect(said('flowchart LR\n subgraph a\n subgraph b\n X\n end\n end')).toContain(
      'Line 3: A subgraph inside another',
    )
    expect(said('flowchart LR\n subgraph a\n X')).toContain('Line 2: The subgraph a has no end')
    expect(said('flowchart LR\n A\n end')).toContain('Line 3: This end closes no subgraph')
    expect(said('---\ntitle: x\n---\nflowchart LR\n A -> B')).toContain('Line 5')
    expect(said('flowchart ZZ\n A')).toContain('Line 1: The direction ZZ')
  })

  it('says with its line what it draws plainer or leaves out, and keeps the rest', () => {
    const { page, notes } = read(
      [
        'flowchart LR',
        'A((Round)) ==> B[[Sub]]',
        'classDef hot fill:#f00',
        'class A hot',
        'style B fill:#0f0',
        'click A "javascript:alert(1)"',
        'linkStyle 0 stroke:#f00',
        'A ~~~ B',
        'A --x B',
        'C["<b>Bold</b> words"]',
      ].join('\n'),
    )
    expect(notes.map((note) => note.line)).toEqual([2, 2, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(page.edges).toHaveLength(2)
    expect(page.nodes.find((node) => node.id === 'C')!.text).toBe('Bold words')
    expect(JSON.stringify(page)).not.toContain('javascript')
  })

  it('reads purple, orange and yellow as its own colors, and its export back the same', () => {
    const colors = ['violet', 'amber', 'amber', 'violet']
    const { page, notes } = read(
      'flowchart TD\n A:::purple --> B:::orange --> C --> D:::violet\n class C yellow',
    )
    expect(notes).toEqual([])
    expect(page.nodes.map((node) => node.color)).toEqual(colors)
    const again = read(writeMermaid(mergeMermaid(blank, page)))
    expect(again.notes).toEqual([])
    expect(again.page.nodes.map((node) => node.color)).toEqual(colors)
  })

  it('stops at a page that is too full', () => {
    const lines = Array.from({ length: 400 }, (_, i) => `n${i} --> n${i + 1}`)
    expect(said(`flowchart LR\n${lines.join('\n')}`)).toContain('at most 300 nodes')
    expect(said(`flowchart LR\nA[${'x'.repeat(500)}]`)).toContain('longer than 400')
    const all = Array.from({ length: 200 }, (_, i) => `n${i}`).join(' & ')
    expect(said(`flowchart LR\n${all} --> ${all}`)).toContain('600 edges')
  })

  it('reads hostile text in good time', () => {
    const started = Date.now()
    for (const text of [
      'A--'.repeat(20_000),
      'A-'.repeat(20_000),
      '"'.repeat(40_000),
      'A[('.repeat(9_000),
    ]) {
      readMermaid(`flowchart LR\n${text}`)
    }
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})

describe('writeMermaid', () => {
  const page: DiagramPage = {
    id: 'p',
    name: 'Words: "all" of them',
    direction: 'down',
    nodes: [
      { id: 'team', shape: 'lane', text: 'The [team]', color: 'blue' },
      { id: 'a', shape: 'step', text: 'He said "go" & <b>went</b>; 100% #1', lane: 'team' },
      { id: 'b', shape: 'decision', text: 'Two\nlines?', color: 'red' },
      { id: 'c', shape: 'data', text: '\u6570\u636e\u5e93' },
      { id: 'd', shape: 'start-end', text: 'Back\\slash `tick`' },
      { id: 'e', shape: 'note', text: 'A note', color: 'amber' },
      { id: 'f', shape: 'text', text: 'Loose words' },
    ],
    edges: [
      { from: 'a', to: 'b', text: 'a|b' },
      { from: 'b', to: 'c', dashed: true, arrow: 'both' },
      { from: 'c', to: 'd', arrow: 'none' },
      { from: 'd', to: 'd' },
      { from: 'a', to: 'b' },
    ],
  }

  it('writes what reads back the same', () => {
    const { page: again, notes } = read(writeMermaid(page))
    expect(notes).toEqual([])
    expect(mergeMermaid(blank, again)).toEqual({ ...page, id: 'p' })
  })

  it('keeps words from ending their label', () => {
    const text = writeMermaid({
      ...blank,
      nodes: [{ id: 'a', shape: 'step', text: '"]\nclick a "javascript:alert(1)' }],
    })
    expect(text).not.toMatch(/^\s*click/m)
    expect(read(text).page.nodes).toHaveLength(1)
  })

  it('gives an id Mermaid would misread one of its own', () => {
    const nodes = ['end', 'n_end', 'a--b', '-x', 'class'].map((id) => ({
      id,
      shape: 'step' as const,
      text: id,
    }))
    const { page: again } = read(
      writeMermaid({ ...blank, nodes, edges: [{ from: 'end', to: 'a--b' }] }),
    )
    expect(again.nodes.map((node) => node.text)).toEqual(nodes.map((node) => node.text))
    expect(new Set(again.nodes.map((node) => node.id)).size).toBe(5)
  })
})

describe('mergeMermaid', () => {
  const base = placeDiagram({ pages: [mergeMermaid(blank, read(SWIMLANES).page)] })

  it('changes one step and moves nothing else', () => {
    const changed = SWIMLANES.replace('Fill in the form', 'Fill in the short form')
    const next = placeDiagram({ pages: [mergeMermaid(base.pages[0]!, read(changed).page)] }, base)
      .pages[0]!
    const old = base.pages[0]!
    expect(next.nodes.map((node) => ({ ...node, text: '' }))).toEqual(
      old.nodes.map((node) => ({ ...node, text: '' })),
    )
    expect(next.nodes.find((node) => node.id === 'form')!.text).toBe('Fill in the short form')
  })

  it('keeps what the text has no words for', () => {
    const old = base.pages[0]!
    const page: DiagramPage = {
      ...old,
      nodes: [
        ...old.nodes.map((node) =>
          node.id === 'form' ? { ...node, color: 'violet' as const, x: 777 } : node,
        ),
        { id: 'aside', shape: 'note', text: 'Ask first', x: 0, y: 900, w: 168, h: 60 },
      ],
      edges: [
        ...old.edges.map((edge) => ({ ...edge, route: 'curve' as const })),
        { from: 'aside', to: 'form' },
      ],
    }
    const next = mergeMermaid(page, read(SWIMLANES).page)
    expect(next.nodes.find((node) => node.id === 'form')).toMatchObject({ color: 'violet', x: 777 })
    expect(next.nodes.find((node) => node.id === 'aside')).toBeDefined()
    expect(next.edges.at(-1)).toEqual({ from: 'aside', to: 'form' })
    expect(next.edges[0]!.route).toBe('curve')
  })

  it('makes a file the format takes', () => {
    expect(parseDiagram(diagramText(base))).toHaveProperty('diagram')
  })
})
