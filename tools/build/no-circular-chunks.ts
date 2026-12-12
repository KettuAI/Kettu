// Fails the build if emitted ESM chunks form a static import cycle. Forced `codeSplitting`
// groups can accidentally split modules across two chunks that import each other (for example,
// an entry chunk and a forced shell chunk), causing top-level bindings to evaluate as `undefined`
// before initialization and crashing the renderer on boot.

import type { Plugin } from 'vite'

/**
 * Returns every strongly connected component of size > 1 in the static chunk import graph,
 * sorted deterministically for readable diagnostics.
 */
export function findCircularChunkGroups(
  importsByChunk: ReadonlyMap<string, readonly string[]>,
): string[][] {
  let nextIndex = 0
  const indices = new Map<string, number>()
  const lowlink = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const cycles: string[][] = []

  const visit = (node: string): void => {
    indices.set(node, nextIndex)
    lowlink.set(node, nextIndex)
    nextIndex += 1
    stack.push(node)
    onStack.add(node)

    for (const dep of importsByChunk.get(node) ?? []) {
      if (dep === node || !importsByChunk.has(dep)) continue
      if (!indices.has(dep)) {
        visit(dep)
        lowlink.set(node, Math.min(lowlink.get(node)!, lowlink.get(dep)!))
      } else if (onStack.has(dep)) {
        lowlink.set(node, Math.min(lowlink.get(node)!, indices.get(dep)!))
      }
    }

    if (lowlink.get(node) === indices.get(node)) {
      const component: string[] = []
      while (true) {
        const member = stack.pop()!
        onStack.delete(member)
        component.push(member)
        if (member === node) break
      }
      if (component.length > 1) {
        component.sort()
        cycles.push(component)
      }
    }
  }

  for (const node of [...importsByChunk.keys()].sort()) {
    if (!indices.has(node)) visit(node)
  }

  return cycles
}

export function noCircularChunks(): Plugin {
  return {
    name: 'kettu:no-circular-chunks',
    generateBundle(_options, bundle) {
      const importsByChunk = new Map<string, readonly string[]>()
      for (const item of Object.values(bundle)) {
        if (item.type === 'chunk') {
          importsByChunk.set(item.fileName, item.imports)
        }
      }
      const cycles = findCircularChunkGroups(importsByChunk)
      if (cycles.length === 0) return

      const details = cycles
        .map((group) => {
          const members = new Set(group)
          const edges = group.map((chunk) => {
            const deps = (importsByChunk.get(chunk) ?? []).filter((dep) => members.has(dep))
            return `  ${chunk} -> ${deps.join(', ')}`
          })
          return edges.join('\n')
        })
        .join('\n\n')
      this.error(
        `Circular static chunk imports detected in renderer bundle (causes runtime boot crashes):\n${details}`,
      )
    },
  }
}
