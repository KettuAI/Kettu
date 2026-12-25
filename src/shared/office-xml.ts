// A small reader for the XML parts of an Office file (.xlsx, .pptx, .docx) and the relationships
// between them, shared by the host's conversions and the window's previews.

import type JSZip from 'jszip'

export interface XmlNode {
  /** Without its namespace prefix. */
  name: string
  /** By name without prefix. */
  attrs: Record<string, string>
  children: XmlNode[]
  text: string
}

function unescapeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_, code: string) => {
    if (code === 'amp') return '&'
    if (code === 'lt') return '<'
    if (code === 'gt') return '>'
    if (code === 'quot') return '"'
    if (code === 'apos') return "'"
    const n = code.startsWith('#x') ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
    return Number.isFinite(n) && n <= 0x10ffff ? String.fromCodePoint(n) : ''
  })
}

const local = (name: string) => name.slice(name.indexOf(':') + 1)

/** A small reader for the well-formed XML of an Office file: elements, attributes and text. */
export function parseXml(source: string): XmlNode | null {
  const root: XmlNode = { name: '#root', attrs: {}, children: [], text: '' }
  const stack: XmlNode[] = [root]
  const tag = /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/y
  const attr = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let pos = 0
  while (pos < source.length) {
    const lt = source.indexOf('<', pos)
    const top = stack[stack.length - 1]!
    if (lt === -1) {
      top.text += unescapeXml(source.slice(pos))
      break
    }
    if (lt > pos) top.text += unescapeXml(source.slice(pos, lt))
    if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt + 9)
      if (end === -1) break
      top.text += source.slice(lt + 9, end)
      pos = end + 3
      continue
    }
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4)
      if (end === -1) break
      pos = end + 3
      continue
    }
    if (source.startsWith('<?', lt)) {
      const end = source.indexOf('?>', lt + 2)
      if (end === -1) break
      pos = end + 2
      continue
    }
    tag.lastIndex = lt
    const match = tag.exec(source)
    if (!match) {
      top.text += '<'
      pos = lt + 1
      continue
    }
    pos = tag.lastIndex
    const [, closing, name, attrs, selfClosing] = match
    if (closing) {
      if (stack.length > 1 && stack[stack.length - 1]!.name === local(name!)) stack.pop()
      continue
    }
    const node: XmlNode = { name: local(name!), attrs: {}, children: [], text: '' }
    for (const a of attrs!.matchAll(attr))
      node.attrs[local(a[1]!)] = unescapeXml(a[2] ?? a[3] ?? '')
    top.children.push(node)
    if (!selfClosing) stack.push(node)
  }
  return root.children[0] ?? null
}

export function child(node: XmlNode | null | undefined, name: string): XmlNode | null {
  return node?.children.find((c) => c.name === name) ?? null
}

export function children(node: XmlNode | null | undefined, name: string): XmlNode[] {
  return node?.children.filter((c) => c.name === name) ?? []
}

export function find(node: XmlNode | null | undefined, name: string): XmlNode | null {
  if (!node) return null
  for (const c of node.children) {
    if (c.name === name) return c
    const deeper = find(c, name)
    if (deeper) return deeper
  }
  return null
}

export function findAll(
  node: XmlNode | null | undefined,
  name: string,
  out: XmlNode[] = [],
): XmlNode[] {
  for (const c of node?.children ?? []) {
    if (c.name === name) out.push(c)
    findAll(c, name, out)
  }
  return out
}

/** A part's path from a relationship's target, relative to the part that names it. */
export function resolvePart(from: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1)
  const parts = from.split('/').slice(0, -1)
  for (const segment of target.split('/')) {
    if (segment === '..') parts.pop()
    else if (segment !== '.' && segment !== '') parts.push(segment)
  }
  return parts.join('/')
}

export function relsPath(part: string): string {
  const slash = part.lastIndexOf('/')
  return `${part.slice(0, slash)}/_rels/${part.slice(slash + 1)}.rels`
}

export async function readText(zip: JSZip, path: string): Promise<string | null> {
  return (await zip.file(path)?.async('string')) ?? null
}

export async function relations(zip: JSZip, part: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const xml = await readText(zip, relsPath(part))
  const root = xml ? parseXml(xml) : null
  for (const rel of children(root, 'Relationship')) {
    if (rel.attrs.Id && rel.attrs.Target && rel.attrs.TargetMode !== 'External') {
      out.set(rel.attrs.Id, resolvePart(part, rel.attrs.Target))
    }
  }
  return out
}
