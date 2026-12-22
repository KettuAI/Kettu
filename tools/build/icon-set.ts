// Every Hugeicons icon by its export name, as one module of its own: read only by a theme whose
// templates ask for an icon the app does not use itself.

import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Plugin } from 'vite'

const ID = 'virtual:kettu-icon-set'
const RESOLVED = `\0${ID}`

type Shape = [tag: string, attributes: Record<string, string>]

// How nearly every line of an icon is drawn; such a path is kept as its `d` alone.
const LINE = {
  stroke: 'currentColor',
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  strokeWidth: '1.5',
}

function compact([tag, { ...attributes }]: Shape): string | Shape {
  delete attributes['key']
  const { d, ...rest } = attributes
  const plain =
    tag === 'path' &&
    d !== undefined &&
    Object.keys(rest).length === Object.keys(LINE).length &&
    Object.entries(LINE).every(([name, value]) => rest[name] === value)
  return plain ? d : [tag, attributes]
}

/** `stub` leaves the set empty, for tests, which need no icon to be right. */
export function iconSet(rootDir: string, stub = false): Plugin {
  return {
    name: 'kettu:icon-set',
    resolveId(id) {
      return id === ID ? RESOLVED : null
    },
    async load(id) {
      if (id !== RESOLVED) return null
      if (stub) return 'export default {}'
      const entry = resolve(
        rootDir,
        'node_modules/@hugeicons/core-free-icons/dist/esm/index.min.js',
      )
      const all = (await import(pathToFileURL(entry).href)) as Record<string, unknown>
      // Half the names are other names for the same drawing.
      const drawings: (string | Shape)[][] = []
      const places = new Map<string, number>()
      const names: Record<string, number> = {}
      for (const [name, icon] of Object.entries(all)) {
        if (!Array.isArray(icon)) continue
        const text = JSON.stringify(icon)
        let place = places.get(text)
        if (place === undefined) {
          place = drawings.push((icon as Shape[]).map(compact)) - 1
          places.set(text, place)
        }
        names[name] = place
      }
      // Parsing JSON is several times faster than running the same data as code.
      return `const { drawings, names } = JSON.parse(${JSON.stringify(JSON.stringify({ drawings, names }))})
const line = ${JSON.stringify(LINE)}
const icons = drawings.map((shapes) => shapes.map((shape, key) =>
  typeof shape === 'string' ? ['path', { d: shape, ...line, key }] : [shape[0], { ...shape[1], key }]))
export default Object.fromEntries(Object.entries(names).map(([name, at]) => [name, icons[at]]))`
    },
  }
}
