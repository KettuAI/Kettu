// Host-side resolution, validation and creation for live diagram references inside documents
// (`document.md`) and slide decks (`slides.json`).

import { createHash } from 'node:crypto'
import { NO_SESSION } from '@shared/artifacts'
import { deckDiagramRefs, parseDeck } from '@shared/artifact-slides'
import { CONTENT_ENTRIES } from '@shared/artifact-types'
import {
  DIAGRAM_STARTERS,
  MAX_EMBEDDED_DIAGRAMS,
  diagramRefKey,
  starterDiagram,
  uniqueMarkdownDiagramRefs,
  type CreatedDiagram,
  type DiagramRef,
  type DiagramStarter,
  type EmbeddedDiagramSnapshot,
  type EmbeddedDiagramSnapshots,
  type EmbeddedDiagramSvg,
  type ResolvedEmbeddedDiagrams,
} from '@shared/diagram-embed'
import { DIAGRAM_FILE, parseDiagram, type Diagram } from '@shared/diagram/format'
import { DARK_PALETTE, LIGHT_PALETTE } from '@shared/diagram/palette'
import { diagramSvg } from '@shared/diagram/svg'
import { invalidParams } from '../errors'
import { currentLocale } from '../i18n'
import { ArtifactError, type ArtifactStore, type FoundVersion } from './store'

type TargetResult =
  | { kind: 'ready'; title: string; version: number; diagram: Diagram }
  | { kind: 'deleted'; title: string }
  | { kind: 'other_project' }
  | { kind: 'forbidden' }
  | { kind: 'not_found' }
  | { kind: 'not_diagram'; title: string }
  | { kind: 'unavailable'; title?: string }

function emptyResolved(): ResolvedEmbeddedDiagrams {
  return { snapshots: {}, svgs: [], digest: '' }
}

/**
 * Resolves all diagram references declared in a document or slide version, enforcing same-project
 * and active-account isolation. Never leaks titles or pages from other projects or other accounts,
 * and returns only the specific page referenced by each embed.
 */
export async function resolveEmbeddedDiagrams(
  store: ArtifactStore,
  found: FoundVersion,
): Promise<ResolvedEmbeddedDiagrams> {
  const typeName = found.type?.name
  if (typeName !== 'document' && typeName !== 'slides') return emptyResolved()

  const entryPath = CONTENT_ENTRIES[typeName]
  const entryFile = found.files.find((file) => file.path === entryPath)
  if (!entryFile) return emptyResolved()
  const text = (await store.bytes(found, entryFile)).toString('utf8')

  let allRefs: DiagramRef[]
  let palette = LIGHT_PALETTE
  if (typeName === 'document') {
    allRefs = uniqueMarkdownDiagramRefs(text)
  } else {
    const parsed = parseDeck(text)
    if ('problems' in parsed) return emptyResolved()
    allRefs = deckDiagramRefs(parsed.deck)
    palette = parsed.deck.theme === 'dark' ? DARK_PALETTE : LIGHT_PALETTE
  }
  if (allRefs.length === 0) return emptyResolved()
  const refs = allRefs.slice(0, MAX_EMBEDDED_DIAGRAMS)
  const overflowRefs = allRefs.slice(MAX_EMBEDDED_DIAGRAMS, MAX_EMBEDDED_DIAGRAMS + 200)

  const hidden = new Set(await store.hiddenIds().catch(() => []))
  const hostProject = found.artifact.project
  const cache = new Map<string, Promise<TargetResult>>()

  const loadTarget = (id: string): Promise<TargetResult> => {
    const existing = cache.get(id)
    if (existing) return existing
    const promise = (async (): Promise<TargetResult> => {
      if (hidden.has(id)) return { kind: 'forbidden' }
      let target: FoundVersion
      try {
        target = await store.get(id)
      } catch (error) {
        if (error instanceof ArtifactError && error.reason === 'not_found') {
          return { kind: 'not_found' }
        }
        return { kind: 'unavailable' }
      }
      if (target.artifact.project !== hostProject) return { kind: 'other_project' }
      if (target.artifact.deletedAt !== null) {
        return { kind: 'deleted', title: target.artifact.title }
      }
      if (target.type?.name !== 'diagram') {
        return { kind: 'not_diagram', title: target.artifact.title }
      }
      const diagramFile = target.files.find((file) => file.path === DIAGRAM_FILE)
      if (!diagramFile) return { kind: 'unavailable', title: target.artifact.title }
      try {
        const raw = (await store.bytes(target, diagramFile)).toString('utf8')
        const parsed = parseDiagram(raw)
        if ('problems' in parsed) return { kind: 'unavailable', title: target.artifact.title }
        return {
          kind: 'ready',
          title: target.artifact.title,
          version: target.version.version,
          diagram: parsed.diagram,
        }
      } catch {
        return { kind: 'unavailable', title: target.artifact.title }
      }
    })()
    cache.set(id, promise)
    return promise
  }

  const snapshots: EmbeddedDiagramSnapshots = {}
  const svgs: EmbeddedDiagramSvg[] = []
  const digestParts: string[] = []

  for (const ref of refs) {
    const key = diagramRefKey(ref)
    const target = await loadTarget(ref.id)
    let snapshot: EmbeddedDiagramSnapshot
    if (target.kind === 'ready') {
      const page = ref.page
        ? target.diagram.pages.find((p) => p.id === ref.page)
        : target.diagram.pages[0]
      const pages = target.diagram.pages.map((p) => ({ id: p.id, name: p.name }))
      if (!page) {
        snapshot = {
          key,
          id: ref.id,
          ...(ref.page ? { pageId: ref.page } : {}),
          status: 'missing_page',
          title: target.title,
          version: target.version,
          pages,
        }
      } else {
        snapshot = {
          key,
          id: ref.id,
          ...(ref.page ? { pageId: ref.page } : {}),
          status: 'ready',
          title: target.title,
          version: target.version,
          page,
          pages,
        }
        const rendered = diagramSvg(page, palette)
        svgs.push({
          key,
          id: ref.id,
          ...(ref.page ? { pageId: ref.page } : {}),
          title: target.title,
          pageName: page.name,
          svg: rendered.svg,
          width: rendered.width,
          height: rendered.height,
        })
      }
    } else {
      snapshot = {
        key,
        id: ref.id,
        ...(ref.page ? { pageId: ref.page } : {}),
        status: target.kind,
        ...('title' in target && target.title !== undefined ? { title: target.title } : {}),
      }
    }
    snapshots[key] = snapshot
    // The page as drawn, not the diagram's version: an edit to another page changes nothing here.
    const drawn = snapshot.page ? JSON.stringify(snapshot.page) : ''
    digestParts.push(`${key}\0${snapshot.status}\0${snapshot.title ?? ''}\0${drawn}`)
  }

  for (const ref of overflowRefs) {
    const key = diagramRefKey(ref)
    snapshots[key] = {
      key,
      id: ref.id,
      ...(ref.page ? { pageId: ref.page } : {}),
      status: 'too_many',
    }
    digestParts.push(`${key}\0too_many\0\0`)
  }

  digestParts.sort()
  const digest = createHash('sha256').update(digestParts.join('\n'), 'utf8').digest('hex')
  return { snapshots, svgs, digest }
}

function refsOfEntry(type: 'document' | 'slides', text: string): DiagramRef[] {
  if (type === 'document') return uniqueMarkdownDiagramRefs(text)
  const parsed = parseDeck(text)
  return 'problems' in parsed ? [] : deckDiagramRefs(parsed.deck)
}

/**
 * Validates newly added or changed diagram references when an agent creates or updates a document
 * or slide deck. Pre-existing references are not re-checked so editing around a deleted diagram
 * remains possible.
 */
export async function checkNewDiagramRefs(
  store: ArtifactStore,
  project: string,
  type: 'document' | 'slides',
  nextText: string,
  prevText: string | null,
): Promise<string[]> {
  const nextRefs = refsOfEntry(type, nextText)
  if (nextRefs.length === 0) return []
  const prevKeys = new Set(prevText ? refsOfEntry(type, prevText).map(diagramRefKey) : [])
  const added = nextRefs.filter((ref) => !prevKeys.has(diagramRefKey(ref)))
  const problems: string[] = []
  if (nextRefs.length > MAX_EMBEDDED_DIAGRAMS && added.length > 0) {
    problems.push(
      `Too many embedded diagrams (${nextRefs.length}): a document or slide deck can hold at most ${MAX_EMBEDDED_DIAGRAMS} distinct diagram references.`,
    )
  }
  if (added.length === 0) return problems

  const hidden = new Set(await store.hiddenIds().catch(() => []))
  const loaded = new Map<string, FoundVersion | 'deleted' | 'missing'>()

  for (const ref of added) {
    if (hidden.has(ref.id)) {
      problems.push(
        `No diagram ${ref.id} in this project. Create a diagram artifact in this project first, or call list_artifacts to see the ones here.`,
      )
      continue
    }
    let state = loaded.get(ref.id)
    if (state === undefined) {
      try {
        state = await store.get(ref.id, { project })
      } catch (error) {
        if (error instanceof ArtifactError && error.reason === 'deleted') {
          state = 'deleted'
        } else {
          state = 'missing'
        }
      }
      loaded.set(ref.id, state)
    }
    if (state === 'deleted') {
      problems.push(
        `Diagram ${ref.id} is in Recently deleted. Restore it first or pick an active diagram in this project.`,
      )
      continue
    }
    if (state === 'missing') {
      problems.push(
        `No diagram ${ref.id} in this project. Create a diagram artifact in this project first, or call list_artifacts to see the ones here.`,
      )
      continue
    }
    if (state.type?.name !== 'diagram') {
      problems.push(
        `${ref.id} is a ${state.type?.name ?? 'plain'} artifact, not a diagram; only diagram artifacts can be embedded.`,
      )
      continue
    }
    if (ref.page) {
      const file = state.files.find((f) => f.path === DIAGRAM_FILE)
      const parsed = file
        ? parseDiagram((await store.bytes(state, file)).toString('utf8'))
        : { problems: ['missing diagram.json'] }
      if ('problems' in parsed) {
        problems.push(`Diagram ${ref.id} could not be read.`)
        continue
      }
      if (!parsed.diagram.pages.some((p) => p.id === ref.page)) {
        const list = parsed.diagram.pages.map((p) => `${p.id} (${p.name})`).join(', ')
        problems.push(`Diagram ${ref.id} has no page "${ref.page}". Its pages: ${list}.`)
      }
    }
  }
  return problems
}

/**
 * Creates a new version-1 diagram artifact in the same project as `fromId` (inheriting its exact
 * project or scratch folder) from one of the built-in starters.
 */
export async function createDiagramArtifact(
  store: ArtifactStore,
  fromId: string,
  title: string,
  starter: DiagramStarter,
  locale?: string,
): Promise<CreatedDiagram> {
  const from = await store.get(fromId)
  store.refuseDeleted(from)
  if (from.type?.name !== 'document' && from.type?.name !== 'slides') {
    throw invalidParams('fromId must be a document or slide deck')
  }
  const cleanTitle = title.trim()
  const safeStarter = (DIAGRAM_STARTERS as readonly string[]).includes(starter) ? starter : 'flow'
  const diagram = starterDiagram(safeStarter, cleanTitle, locale ?? currentLocale())
  const json = `${JSON.stringify(diagram, null, 2)}\n`
  const { id, version } = await store.create({
    project: from.artifact.project,
    sessionId: NO_SESSION,
    title: cleanTitle,
    files: [{ path: DIAGRAM_FILE, data: Buffer.from(json, 'utf8') }],
    pages: 1,
    note: null,
    type: { name: 'diagram', format: 1 },
  })
  const first = diagram.pages[0]!
  return { id, version, title: cleanTitle, pageId: first.id, pageName: first.name }
}
