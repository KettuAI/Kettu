import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CONTENT_ENTRIES } from '@shared/artifact-types'
import {
  MAX_EMBEDDED_DIAGRAMS,
  diagramRefKey,
  type DiagramExportPictures,
} from '@shared/diagram-embed'
import { DIAGRAM_FILE, parseDiagram, type Diagram } from '@shared/diagram/format'
import { placeDiagram } from '@shared/diagram/update'
import { startThreadService } from '../threads/service'
import { ThreadStoreError, type ThreadStore } from '../threads/store'
import {
  checkNewDiagramRefs,
  createDiagramArtifact,
  resolveEmbeddedDiagrams,
} from './embedded-diagrams'
import { ArtifactStore } from './store'
import { ArtifactTools, type Caller } from './tools'
import { exportVersion } from './types/export'

const ACCOUNT_A = '6f9619ff-8b86-d011-b42d-00c04fc964ff'
const ACCOUNT_B = '7a1122bb-9c00-4d11-9e22-00c04fc964aa'
// Minimal valid 1x1 transparent PNG.
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

let dir: string
let projectA: string
let projectB: string
let store: ArtifactStore
let tools: ArtifactTools
let callerA: Caller
let callerB: Caller

function threadsAt(folder: string): ThreadStore {
  const pending = new Map<number, { resolve(value: unknown): void; reject(e: unknown): void }>()
  let next = 0
  const handle = startThreadService(
    { file: path.join(folder, 'threads.db'), contentDir: path.join(folder, 'content') },
    (reply) => {
      if (reply.type !== 'result' && reply.type !== 'error') return
      const waiting = pending.get(reply.id)
      pending.delete(reply.id)
      if (reply.type === 'result') waiting?.resolve(reply.value)
      else waiting?.reject(new ThreadStoreError(reply.message, reply.code, reply.data))
    },
  )
  const ask =
    (op: 'artifact' | 'runtime') =>
    (name: string, params: unknown): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const id = ++next
        pending.set(id, { resolve, reject })
        handle({ id, op, call: { name, params } as never })
      })
  return { artifact: ask('artifact'), runtime: ask('runtime') } as unknown as ThreadStore
}

function twoPageDiagram(title: string, extraNodeText = 'Secret ops token'): Diagram {
  return placeDiagram(
    {
      title,
      pages: [
        {
          id: 'refund',
          name: 'Refund flow',
          direction: 'right',
          nodes: [
            { id: 'req', shape: 'start-end', text: 'Request', color: 'blue' },
            { id: 'pay', shape: 'step', text: 'Refund', color: 'green' },
          ],
          edges: [{ from: 'req', to: 'pay' }],
        },
        {
          id: 'internal',
          name: 'Internal ops',
          direction: 'right',
          nodes: [{ id: 'sec', shape: 'step', text: extraNodeText }],
          edges: [],
        },
      ],
    },
    null,
  )
}

async function createDiagram(project: string, title: string, diagram = twoPageDiagram(title)) {
  return store.create({
    project,
    sessionId: 's1',
    title,
    files: [{ path: DIAGRAM_FILE, data: Buffer.from(JSON.stringify(diagram, null, 2), 'utf8') }],
    pages: diagram.pages.length,
    note: null,
    type: { name: 'diagram', format: 1 },
  })
}

async function createDoc(project: string, title: string, markdown: string) {
  return store.create({
    project,
    sessionId: 's1',
    title,
    files: [{ path: CONTENT_ENTRIES.document, data: Buffer.from(markdown, 'utf8') }],
    pages: 1,
    note: null,
    type: { name: 'document', format: 1 },
  })
}

async function createSlides(project: string, title: string, deck: Record<string, unknown>) {
  return store.create({
    project,
    sessionId: 's1',
    title,
    files: [{ path: CONTENT_ENTRIES.slides, data: Buffer.from(JSON.stringify(deck), 'utf8') }],
    pages: Array.isArray(deck.slides) ? deck.slides.length : 1,
    note: null,
    type: { name: 'slides', format: 1 },
  })
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-embed-diag-'))
  projectA = path.join(dir, 'project-a')
  projectB = path.join(dir, 'project-b')
  mkdirSync(projectA, { recursive: true })
  mkdirSync(projectB, { recursive: true })
  store = new ArtifactStore({
    threads: threadsAt(dir),
    contentDir: path.join(dir, 'content'),
    log: () => {},
    changed: () => {},
    version: () => {},
    activity: () => {},
  })
  tools = new ArtifactTools({ store, sessionTitle: () => 'Session', runningTurn: () => null })
  callerA = { sessionId: 's1', project: projectA }
  callerB = { sessionId: 's2', project: projectB }
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('resolveEmbeddedDiagrams', () => {
  it('resolves same-project pages without leaking unreferenced pages, cross-project titles, or other accounts', async () => {
    const owned = await createDiagram(projectA, 'Refund diagram', twoPageDiagram('Refund diagram'))
    const otherProj = await createDiagram(
      projectB,
      'Confidential Project B Diagram',
      twoPageDiagram('Confidential Project B Diagram'),
    )
    const deleted = await createDiagram(projectA, 'Removed flow')
    await store.delete(deleted.id)
    const plainDoc = await createDoc(projectA, 'Plain doc', '# Notes')
    const missingId = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2ZZ'

    // Create an account-B owned diagram in the same project, then switch active account to A.
    await store.setAccount(ACCOUNT_B)
    const otherAccount = await createDiagram(projectA, 'Account B Private Diagram')
    await store.setAccount(ACCOUNT_A)

    const md = [
      '# Spec',
      '',
      `![Flow](kettu://artifact/${owned.id}/page/refund)`,
      '',
      `![Missing page](kettu://artifact/${owned.id}/page/nope)`,
      '',
      `![Other project](kettu://artifact/${otherProj.id})`,
      '',
      `![Other account](kettu://artifact/${otherAccount.id})`,
      '',
      `![Deleted](kettu://artifact/${deleted.id})`,
      '',
      `![Wrong type](kettu://artifact/${plainDoc.id})`,
      '',
      `![Gone](kettu://artifact/${missingId})`,
    ].join('\n')
    const doc = await createDoc(projectA, 'Spec', md)
    const found = await store.get(doc.id)
    const resolved = await resolveEmbeddedDiagrams(store, found)

    const readySnap = resolved.snapshots[diagramRefKey({ id: owned.id, page: 'refund' })]
    expect(readySnap?.status).toBe('ready')
    expect(readySnap?.page?.id).toBe('refund')
    // Only the referenced page is included; unreferenced page nodes are never serialized.
    const serialized = JSON.stringify(resolved)
    expect(serialized).not.toContain('Secret ops token')
    expect(serialized).not.toContain('Confidential Project B Diagram')
    expect(serialized).not.toContain('Account B Private Diagram')

    expect(resolved.snapshots[diagramRefKey({ id: owned.id, page: 'nope' })]?.status).toBe(
      'missing_page',
    )
    expect(resolved.snapshots[diagramRefKey({ id: otherProj.id })]).toMatchObject({
      status: 'other_project',
    })
    expect(resolved.snapshots[diagramRefKey({ id: otherProj.id })]?.title).toBeUndefined()
    expect(resolved.snapshots[diagramRefKey({ id: otherAccount.id })]).toMatchObject({
      status: 'forbidden',
    })
    expect(resolved.snapshots[diagramRefKey({ id: otherAccount.id })]?.title).toBeUndefined()
    expect(resolved.snapshots[diagramRefKey({ id: deleted.id })]).toMatchObject({
      status: 'deleted',
      title: 'Removed flow',
    })
    expect(resolved.snapshots[diagramRefKey({ id: plainDoc.id })]?.status).toBe('not_diagram')
    expect(resolved.snapshots[diagramRefKey({ id: missingId })]?.status).toBe('not_found')
    expect(resolved.svgs).toHaveLength(1)
    expect(resolved.digest).toHaveLength(64)

    const rewrite = (baseVersion: number, diagram: Diagram) =>
      store.write({
        id: owned.id,
        baseVersion,
        changes: [{ path: DIAGRAM_FILE, data: Buffer.from(JSON.stringify(diagram), 'utf8') }],
        pages: 2,
        note: null,
        author: null,
        type: { name: 'diagram', format: 1 },
      })
    // The digest is of what is shown: a page nothing refers to leaves it as it is.
    const updatedDiagram = twoPageDiagram('Refund diagram', 'Still hidden')
    await rewrite(1, updatedDiagram)
    expect((await resolveEmbeddedDiagrams(store, found)).digest).toBe(resolved.digest)
    updatedDiagram.pages[0]!.nodes[0]!.text = 'Edited request'
    await rewrite(2, updatedDiagram)
    expect((await resolveEmbeddedDiagrams(store, found)).digest).not.toBe(resolved.digest)
  })
})

describe('checkNewDiagramRefs and ArtifactTools validation', () => {
  it('validates new references, keeps mermaid fences unchanged, and allows edits around pre-existing deleted diagrams', async () => {
    const diagram = await createDiagram(projectA, 'Payment flow')
    const foreign = await createDiagram(projectB, 'Foreign diagram')

    const ok = await tools.call(callerA, 'create_artifact_from_type', {
      title: 'Architecture',
      type: 'document',
      files: [
        {
          path: CONTENT_ENTRIES.document,
          content: [
            '# Architecture',
            '',
            `![Flow](kettu://artifact/${diagram.id}/page/refund)`,
            '',
            '```mermaid',
            'flowchart LR',
            '  A --> B',
            '```',
          ].join('\n'),
        },
      ],
    })
    expect(ok.isError).toBeFalsy()
    const docId = (ok.structuredContent as { id: string }).id

    // Cross-project reference is refused with an actionable error.
    const cross = await tools.call(callerA, 'create_artifact_from_type', {
      title: 'Bad ref',
      type: 'document',
      files: [
        {
          path: CONTENT_ENTRIES.document,
          content: `![Other](kettu://artifact/${foreign.id})`,
        },
      ],
    })
    expect(cross.isError).toBe(true)
    expect((cross.structuredContent as { message: string }).message).toContain('No diagram')

    // Missing page lists valid page IDs.
    const badPage = await checkNewDiagramRefs(
      store,
      projectA,
      'document',
      `![Bad page](kettu://artifact/${diagram.id}/page/ghost)`,
      null,
    )
    expect(badPage[0]).toContain('refund (Refund flow)')

    // Delete the diagram: editing unrelated text in the existing document still succeeds,
    // while adding a brand-new reference to the deleted diagram is refused.
    await store.delete(diagram.id)
    const editOk = await tools.call(callerA, 'update_artifact', {
      id: docId,
      base_version: 1,
      files: [
        {
          path: CONTENT_ENTRIES.document,
          content: [
            '# Architecture (updated)',
            '',
            `![Flow](kettu://artifact/${diagram.id}/page/refund)`,
          ].join('\n'),
        },
      ],
    })
    expect(editOk.isError).toBeFalsy()

    const addDeleted = await tools.call(callerB, 'create_artifact_from_type', {
      title: 'Slide bad ref',
      type: 'slides',
      files: [
        {
          path: CONTENT_ENTRIES.slides,
          content: JSON.stringify({ slides: [{ layout: 'diagram', diagram: diagram.id }] }),
        },
      ],
    })
    expect(addDeleted.isError).toBe(true)
  })

  it('rejects agent writes exceeding 40 distinct diagram refs and marks overflow refs as too_many on read', async () => {
    const diagram = await createDiagram(projectA, 'Big flow')
    const refs = Array.from(
      { length: MAX_EMBEDDED_DIAGRAMS + 2 },
      (_, i) => `![P${i}](kettu://artifact/${diagram.id}/page/p${i + 1})`,
    ).join('\n\n')

    const problems = await checkNewDiagramRefs(store, projectA, 'document', refs, null)
    expect(problems[0]).toContain(`at most ${MAX_EMBEDDED_DIAGRAMS}`)

    const doc = await createDoc(projectA, 'Overflow doc', refs)
    const found = await store.get(doc.id)
    const resolved = await resolveEmbeddedDiagrams(store, found)
    expect(
      resolved.snapshots[diagramRefKey({ id: diagram.id, page: `p${MAX_EMBEDDED_DIAGRAMS + 1}` })]
        ?.status,
    ).toBe('too_many')
    expect(
      resolved.snapshots[diagramRefKey({ id: diagram.id, page: `p${MAX_EMBEDDED_DIAGRAMS + 2}` })]
        ?.status,
    ).toBe('too_many')
  })
})

describe('createDiagramArtifact', () => {
  it('inherits the exact project of a document or slide, localizes starter content, and refuses deleted or wrong-type sources', async () => {
    const doc = await createDoc(projectA, 'Design doc', '# Hello')
    const created = await createDiagramArtifact(store, doc.id, ' 退款流程 ', 'flow', 'zh-CN')
    expect(created.title).toBe('退款流程')
    expect(created.version).toBe(1)
    const loaded = await store.get(created.id)
    expect(loaded.artifact.project).toBe(projectA)
    expect(loaded.type?.name).toBe('diagram')
    const parsed = parseDiagram(
      (
        await store.bytes(
          loaded,
          loaded.files.find((f) => f.path === DIAGRAM_FILE)!,
        )
      ).toString('utf8'),
    )
    expect('diagram' in parsed).toBe(true)
    if ('diagram' in parsed) {
      expect(parsed.diagram.pages[0]!.nodes.map((n) => n.text)).toContain('开始')
      expect(parsed.diagram.pages[0]!.nodes.map((n) => n.text)).toContain('完成')
    }

    // Refuses non-document/slides artifact.
    await expect(createDiagramArtifact(store, created.id, 'Nested', 'flow')).rejects.toThrow(
      /document or slide deck/,
    )

    // Refuses deleted source document.
    await store.delete(doc.id)
    await expect(createDiagramArtifact(store, doc.id, 'After delete', 'flow')).rejects.toThrow()
  })
})

describe('exports with embedded diagrams', () => {
  it('embeds diagram PNGs in docx and pptx and rewrites Markdown exports', async () => {
    const diagram = await createDiagram(projectA, 'Checkout flow')
    const key = diagramRefKey({ id: diagram.id, page: 'refund' })
    const pictures: DiagramExportPictures = {
      [key]: { pngBase64: SAMPLE_PNG_BASE64, width: 640, height: 320, title: 'Checkout flow' },
    }

    const doc = await createDoc(
      projectA,
      'Spec',
      `# Spec\n\n![Checkout](kettu://artifact/${diagram.id}/page/refund)\n`,
    )
    const docFound = await store.get(doc.id)

    // Word (.docx)
    const docxFiles = await exportVersion(store, docFound, 'docx', undefined, undefined, pictures)
    expect(docxFiles).toHaveLength(1)
    const docxZip = await JSZip.loadAsync(docxFiles[0]!.bytes)
    expect(
      Object.keys(docxZip.files).some((k) => k.startsWith('word/media/') && k.endsWith('.png')),
    ).toBe(true)
    expect(await docxZip.file('word/document.xml')!.async('string')).not.toContain(
      'kettu://artifact/',
    )

    // Markdown (.md) with PNG picture
    const mdFiles = await exportVersion(store, docFound, 'md', undefined, undefined, pictures)
    const mdEntry = mdFiles.find((f) => f.path.endsWith('.md'))!
    const mdText = new TextDecoder().decode(mdEntry.bytes)
    expect(mdText).toContain('images/diagram-1.png')
    expect(mdText).not.toContain('kettu://artifact/')
    expect(mdFiles.some((f) => f.path === 'images/diagram-1.png')).toBe(true)

    // Markdown (.md) fallback to SVG when PNG not supplied
    const mdSvgFiles = await exportVersion(store, docFound, 'md')
    expect(mdSvgFiles.some((f) => f.path === 'images/diagram-1.svg')).toBe(true)

    // PowerPoint (.pptx) covering diagram layout, bullets.diagram, and free diagram element
    const slides = await createSlides(projectA, 'Deck', {
      theme: 'light',
      slides: [
        { layout: 'diagram', title: 'Flow', diagram: diagram.id, page: 'refund' },
        {
          layout: 'bullets',
          title: 'Summary',
          bullets: ['Fast'],
          diagram: diagram.id,
          page: 'refund',
        },
        {
          layout: 'blank',
          elements: [
            {
              type: 'diagram',
              x: 100,
              y: 100,
              w: 600,
              h: 300,
              diagram: diagram.id,
              page: 'refund',
            },
          ],
        },
      ],
    })
    const slidesFound = await store.get(slides.id)
    const pptxFiles = await exportVersion(
      store,
      slidesFound,
      'pptx',
      undefined,
      undefined,
      pictures,
    )
    expect(pptxFiles).toHaveLength(1)
    const pptxZip = await JSZip.loadAsync(pptxFiles[0]!.bytes)
    expect(
      Object.keys(pptxZip.files).some((k) => k.startsWith('ppt/media/') && k.endsWith('.png')),
    ).toBe(true)
  })
})
