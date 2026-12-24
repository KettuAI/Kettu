// An agent's write of a diagram made ready to store: Mermaid files turned into the pages they
// draw, concurrent edits merged against the current head when another version landed after the
// agent's base version, and every node placed while keeping existing nodes where they stood.

import {
  DIAGRAM_FILE,
  DIAGRAM_LIMITS,
  type Diagram,
  type DiagramPage,
  diagramText,
  isDiagramId,
  parseDiagram,
} from '@shared/diagram/format'
import { mergeDiagrams } from '@shared/diagram/merge'
import { mermaidSentences, readMermaid } from '@shared/diagram/mermaid'
import { mergeMermaid, placeDiagram } from '@shared/diagram/update'
import type { ArtifactStore, FoundVersion } from './store'

/** Reads `diagram.json` from `base` and `mergeHead` (when present) and runs `prepareDiagram`. */
export async function prepareDiagramFromStore(
  store: ArtifactStore,
  sizes: Map<string, number>,
  changed: Map<string, Buffer | null>,
  base: FoundVersion | null,
  mergeHead: FoundVersion | null = null,
): Promise<DiagramWrite> {
  const readText = async (found: FoundVersion | null): Promise<string | null> => {
    const file = found?.files.find((each) => each.path === DIAGRAM_FILE)
    return file && found ? (await store.bytes(found, file)).toString('utf8') : null
  }
  return prepareDiagram(sizes, changed, await readText(base), await readText(mergeHead))
}

const MERMAID_FILE = /\.(?:mmd|mermaid)$/i
/** How many of the lines a conversion left out an answer names. */
const NOTES = 12

export type DiagramWrite =
  /** What to tell the agent of its Mermaid text; empty when it was taken whole. */
  { notes: string[] } | { refused: string }

function utf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

function read(text: string | null): Diagram | null {
  const parsed = text === null ? null : parseDiagram(text)
  return parsed && 'diagram' in parsed ? parsed.diagram : null
}

/** A page's id from its file's name. */
function pageId(path: string): string {
  const stem = path.slice(path.lastIndexOf('/') + 1).replace(MERMAID_FILE, '')
  const id = stem.replace(/[^\p{L}\p{M}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '')
  return isDiagramId(id) ? id : 'page'
}

/**
 * Changes `changed` and `sizes`, a write over the version whose content is `before`, in place.
 * When `headBefore` is provided (another version landed since `before`), three-way merges the
 * agent's changes onto `headBefore` and places only unplaced nodes so user-moved nodes stay put.
 * Content that does not read is left as it is, for the type's own check to refuse.
 */
export function prepareDiagram(
  sizes: Map<string, number>,
  changed: Map<string, Buffer | null>,
  before: string | null,
  headBefore: string | null = null,
): DiagramWrite {
  const base = read(before)
  const head = headBefore === null ? null : read(headBefore)
  const files = [...changed].filter(([path, bytes]) => bytes && MERMAID_FILE.test(path)) as [
    string,
    Buffer,
  ][]
  const given = changed.get(DIAGRAM_FILE)
  if (files.length === 0) {
    const next = given ? read(utf8(given)) : null
    if (next) {
      const merged = base && head ? mergeDiagrams(base, head, next, 'incoming') : next
      store(sizes, changed, placeDiagram(merged, head ?? base))
    }
    return { notes: [] }
  }
  if (given) {
    return { refused: `Give a diagram as ${DIAGRAM_FILE} or as Mermaid, not both in one write.` }
  }
  if (files.length > DIAGRAM_LIMITS.pages) {
    return { refused: `A diagram holds at most ${DIAGRAM_LIMITS.pages} pages, a .mmd file each.` }
  }
  const pages: DiagramPage[] = [...(base?.pages ?? [])]
  const written = new Set<string>()
  const notes: string[] = []
  for (const [path, bytes] of files) {
    const text = utf8(bytes)
    if (text === null) return { refused: `${path} is not UTF-8 text.` }
    const result = readMermaid(text)
    if (!result.page) {
      return { refused: `${path}: ${mermaidSentences(result.problems).join(' ')}` }
    }
    notes.push(...mermaidSentences(result.notes).map((note) => `${path}: ${note}`))
    let id = pageId(path)
    // A diagram of one page has one text, whatever its page is called.
    if (id === 'diagram' && !pages.some((page) => page.id === id)) {
      if (base && base.pages.length > 1) {
        return {
          refused:
            `${path} names no page. Name the file after the page it writes: ` +
            `${base.pages.map((page) => `${page.id}.mmd`).join(', ')}; or give it a new id.`,
        }
      }
      id = base?.pages[0]!.id ?? 'page-1'
    }
    if (written.has(id)) return { refused: `Two .mmd files write the page ${id}; keep one.` }
    written.add(id)
    const at = pages.findIndex((page) => page.id === id)
    const old = pages[at] ?? {
      id,
      name: id === 'page-1' ? 'Page 1' : id.replace(/[-_]+/g, ' '),
      nodes: [],
      edges: [],
    }
    const page = mergeMermaid(old, result.page)
    const kept = page.nodes.filter((node) => !result.page!.nodes.some((n) => n.id === node.id))
    if (kept.length > 0) {
      notes.push(
        `${path}: ${kept.length} ${kept.length === 1 ? 'note or text' : 'notes and texts'} it ` +
          `leaves out stayed (${kept
            .slice(0, 5)
            .map((node) => node.id)
            .join(', ')}); remove them in ${DIAGRAM_FILE}.`,
      )
    }
    if (at >= 0) pages[at] = page
    else pages.push(page)
    changed.delete(path)
    sizes.delete(path)
  }
  const incoming: Diagram = { ...base, pages }
  const merged = base && head ? mergeDiagrams(base, head, incoming, 'incoming') : incoming
  store(sizes, changed, placeDiagram(merged, head ?? base))
  return {
    notes:
      notes.length > NOTES
        ? [...notes.slice(0, NOTES), `${notes.length - NOTES} more lines like these.`]
        : notes,
  }
}

function store(
  sizes: Map<string, number>,
  changed: Map<string, Buffer | null>,
  diagram: Diagram,
): void {
  const bytes = Buffer.from(diagramText(diagram), 'utf8')
  changed.set(DIAGRAM_FILE, bytes)
  sizes.set(DIAGRAM_FILE, bytes.length)
}
