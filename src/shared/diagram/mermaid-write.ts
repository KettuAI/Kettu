// A page written as a Mermaid flowchart, with the same ids, so it reads back into the page it came
// from. Mermaid has no words for places, sizes and how an edge runs; those stay in the diagram.

import type { DiagramNode, DiagramPage, Direction, NodeShape } from './format'
import { type DiagramPalette, LIGHT_PALETTE } from './palette'

const DIRECTION: Readonly<Record<Direction, string>> = {
  right: 'LR',
  left: 'RL',
  down: 'TB',
  up: 'BT',
}

const BRACKETS: Readonly<Record<Exclude<NodeShape, 'lane'>, readonly [string, string]>> = {
  step: ['[', ']'],
  decision: ['{', '}'],
  'start-end': ['([', '])'],
  data: ['[(', ')]'],
  text: ['[', ']'],
  note: ['>', ']'],
}

const RESERVED =
  /^(?:end|subgraph|graph|flowchart|direction|style|linkstyle|class|classdef|click|href|default|call|interpolate|acctitle|accdescr)$/i

/** Each node's id in Mermaid text: its own, unless Mermaid would read that as something else. */
export function mermaidIds(nodes: readonly DiagramNode[]): Map<string, string> {
  const taken = new Set(nodes.map((node) => node.id))
  return new Map(
    nodes.map((node) => {
      const { id } = node
      if (!RESERVED.test(id) && !/^-|--|-$/.test(id)) return [id, id]
      const base = `n_${id.replace(/-+/g, '_')}`
      let name = base
      for (let n = 2; taken.has(name); n++) name = `${base}_${n}`
      taken.add(name)
      return [id, name]
    }),
  )
}

function quoted(text: string): string {
  const safe = text
    .replace(/#/g, '#35;')
    .replace(/&/g, '#amp;')
    .replace(/"/g, '#quot;')
    .replace(/</g, '#lt;')
    .replace(/>/g, '#gt;')
    .replace(/`/g, '#96;')
    .replace(/\\/g, '#92;')
    .replace(/\n/g, '<br/>')
  return `"${safe}"`
}

export function writeMermaid(page: DiagramPage, palette: DiagramPalette = LIGHT_PALETTE): string {
  const ids = mermaidIds(page.nodes)
  const lines = [
    '---',
    `title: ${JSON.stringify(page.name)}`,
    '---',
    `flowchart ${DIRECTION[page.direction ?? 'right']}`,
  ]
  const node = (item: DiagramNode, indent: string): void => {
    const [open, close] = BRACKETS[item.shape as Exclude<NodeShape, 'lane'>]
    lines.push(`${indent}${ids.get(item.id)!}${open}${quoted(item.text)}${close}`)
  }
  for (const lane of page.nodes.filter((item) => item.shape === 'lane')) {
    lines.push(`  subgraph ${ids.get(lane.id)!}[${quoted(lane.text)}]`)
    for (const item of page.nodes) if (item.lane === lane.id) node(item, '    ')
    lines.push('  end')
  }
  for (const item of page.nodes) {
    if (item.shape !== 'lane' && item.lane === undefined) node(item, '  ')
  }
  for (const edge of page.edges) {
    const arrow = edge.arrow ?? 'end'
    const line = edge.dashed
      ? { end: '-.->', both: '<-.->', none: '-.-' }[arrow]
      : { end: '-->', both: '<-->', none: '---' }[arrow]
    const words = edge.text ? `|${quoted(edge.text)}|` : ''
    lines.push(`  ${ids.get(edge.from)!} ${line}${words} ${ids.get(edge.to)!}`)
  }
  const classed = new Map<string, string[]>()
  for (const item of page.nodes) {
    for (const name of [item.color, item.shape === 'text' ? 'text' : undefined]) {
      if (name) classed.set(name, [...(classed.get(name) ?? []), ids.get(item.id)!])
    }
  }
  for (const [name, of] of classed) {
    const paint = name === 'text' ? null : palette.colors[name as keyof DiagramPalette['colors']]
    lines.push(
      paint
        ? `  classDef ${name} fill:${paint.fill},stroke:${paint.line},color:${palette.text}`
        : '  classDef text fill:none,stroke:none',
      `  class ${of.join(',')} ${name}`,
    )
  }
  return `${lines.join('\n')}\n`
}
