import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseDeck } from '@shared/artifact-slides'
import { CONTENT_ENTRIES } from '@shared/artifact-types'
import { diagramRefKey, type ResolvedEmbeddedDiagrams } from '@shared/diagram-embed'
import { placeDiagram } from '@shared/diagram/update'
import { bakePublishedDiagrams, preparePublishedDiagrams } from './bake-diagrams'
import { SharingError } from './provider'

const DIAGRAM_ID = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
const FOREIGN_ID = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D9'
const DOC_ID = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2E1'
const SECRET_PAGE_TEXT = 'SECRET_SECOND_PAGE_SHOULD_NEVER_PUBLISH'
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

let dir: string

function resolvedFor(pageId: string): ResolvedEmbeddedDiagrams {
  const placed = placeDiagram(
    {
      title: 'Architecture',
      pages: [
        {
          id: pageId,
          name: 'Public flow',
          direction: 'right',
          nodes: [{ id: 'a', shape: 'step', text: 'Client' }],
          edges: [],
        },
      ],
    },
    null,
  )
  const key = diagramRefKey({ id: DIAGRAM_ID, page: pageId })
  const foreignKey = diagramRefKey({ id: FOREIGN_ID })
  return {
    snapshots: {
      [key]: {
        key,
        id: DIAGRAM_ID,
        pageId,
        status: 'ready',
        title: 'Architecture',
        version: 2,
        page: placed.pages[0]!,
        pages: [
          { id: pageId, name: 'Public flow' },
          { id: 'secret', name: SECRET_PAGE_TEXT },
        ],
      },
      [foreignKey]: {
        key: foreignKey,
        id: FOREIGN_ID,
        status: 'other_project',
      },
    },
    svgs: [
      {
        key,
        id: DIAGRAM_ID,
        pageId,
        title: 'Architecture',
        pageName: 'Public flow',
        svg: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"></svg>',
        width: 320,
        height: 180,
      },
    ],
    digest: 'digest-1',
  }
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-bake-diag-'))
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('publishing embedded diagrams without leaking diagram data', () => {
  it('bakes referenced pages in a document to static PNGs and strips all artifact links, IDs and other pages', async () => {
    const md = [
      '# Release spec',
      '',
      `![Public flow](kettu://artifact/${DIAGRAM_ID}/page/public)`,
      '',
      `![Private diagram](kettu://artifact/${FOREIGN_ID})`,
    ].join('\n')

    const baked = await bakePublishedDiagrams({
      type: 'document',
      entryText: md,
      existingPaths: new Set([CONTENT_ENTRIES.document]),
      embedded: resolvedFor('public'),
      rasterize: async () => PNG_BYTES,
    })

    expect(baked).not.toBeNull()
    expect(baked!.extraFiles).toHaveLength(1)
    expect(baked!.extraFiles[0]!.path).toBe('images/kettu-diagram-1.png')
    expect(baked!.entryText).toContain('![Public flow](images/kettu-diagram-1.png)')
    expect(baked!.entryText).toContain('*(Private diagram)*')
    // No kettu://artifact/ URLs, no art_* IDs, and no content from unreferenced pages remain.
    expect(baked!.entryText).not.toContain('kettu://artifact/')
    expect(baked!.entryText).not.toContain(DIAGRAM_ID)
    expect(baked!.entryText).not.toContain(FOREIGN_ID)
    expect(baked!.entryText).not.toContain(SECRET_PAGE_TEXT)
  })

  it('bakes slide decks (diagram layout, bullets.diagram and free elements) to static image slides with zero ID leaks', async () => {
    const deckJson = JSON.stringify({
      theme: 'light',
      slides: [
        {
          layout: 'diagram',
          title: 'System flow',
          diagram: DIAGRAM_ID,
          page: 'public',
          boxes: { diagram: { x: 80, y: 120, w: 900, h: 480 } },
        },
        {
          layout: 'bullets',
          title: 'Key points',
          bullets: ['Fast'],
          diagram: DIAGRAM_ID,
          page: 'public',
        },
        {
          layout: 'diagram',
          title: 'Unavailable',
          diagram: FOREIGN_ID,
          alt: 'Restricted diagram',
        },
        {
          layout: 'blank',
          elements: [
            { type: 'diagram', x: 50, y: 50, w: 400, h: 240, diagram: DIAGRAM_ID, page: 'public' },
            {
              type: 'diagram',
              x: 500,
              y: 50,
              w: 400,
              h: 240,
              diagram: FOREIGN_ID,
              alt: 'Missing chart',
            },
          ],
        },
      ],
    })

    const baked = await bakePublishedDiagrams({
      type: 'slides',
      entryText: deckJson,
      existingPaths: new Set([CONTENT_ENTRIES.slides]),
      embedded: resolvedFor('public'),
      rasterize: async () => PNG_BYTES,
    })

    expect(baked).not.toBeNull()
    expect(baked!.extraFiles).toHaveLength(1)
    expect(baked!.entryText).not.toContain(DIAGRAM_ID)
    expect(baked!.entryText).not.toContain(FOREIGN_ID)
    expect(baked!.entryText).not.toContain(SECRET_PAGE_TEXT)
    expect(baked!.entryText).not.toContain('kettu://artifact/')

    const parsed = JSON.parse(baked!.entryText) as { slides: Record<string, unknown>[] }
    expect(parsed.slides[0]).toMatchObject({
      layout: 'image',
      image: 'images/kettu-diagram-1.png',
      boxes: { image: { x: 80, y: 120, w: 900, h: 480 } },
    })
    expect(parsed.slides[1]).toMatchObject({
      layout: 'bullets',
      image: 'images/kettu-diagram-1.png',
    })
    expect(parsed.slides[2]).toMatchObject({ layout: 'blank' })
    const blankElements = parsed.slides[3]!.elements as Record<string, unknown>[]
    expect(blankElements[0]).toMatchObject({ type: 'image', image: 'images/kettu-diagram-1.png' })
    expect(blankElements[1]).toMatchObject({ type: 'text', text: 'Missing chart' })
    const valid = parseDeck(baked!.entryText, new Set(baked!.extraFiles.map((file) => file.path)))
    expect('deck' in valid).toBe(true)
  })

  it('drops orphaned alt and diagram box when a bullets slide diagram is unavailable', async () => {
    const deckJson = JSON.stringify({
      slides: [
        { layout: 'title', title: 'Cover' },
        {
          layout: 'bullets',
          title: 'Steps',
          bullets: ['Review'],
          diagram: FOREIGN_ID,
          page: 'flow',
          alt: 'Order flow',
          boxes: { diagram: { x: 640, y: 120, w: 560, h: 480 } },
        },
        {
          layout: 'bullets',
          title: 'With kept box',
          bullets: ['Keep layout'],
          diagram: FOREIGN_ID,
          alt: 'Missing chart',
          boxes: {
            title: { x: 80, y: 40, w: 900, h: 80 },
            diagram: { x: 640, y: 120, w: 560, h: 480 },
          },
        },
      ],
    })

    const baked = await bakePublishedDiagrams({
      type: 'slides',
      entryText: deckJson,
      existingPaths: new Set([CONTENT_ENTRIES.slides]),
      embedded: {
        snapshots: {
          [diagramRefKey({ id: FOREIGN_ID, page: 'flow' })]: {
            key: diagramRefKey({ id: FOREIGN_ID, page: 'flow' }),
            id: FOREIGN_ID,
            pageId: 'flow',
            status: 'deleted',
          },
          [diagramRefKey({ id: FOREIGN_ID })]: {
            key: diagramRefKey({ id: FOREIGN_ID }),
            id: FOREIGN_ID,
            status: 'deleted',
          },
        },
        svgs: [],
        digest: 'digest-deleted',
      },
      rasterize: async () => PNG_BYTES,
    })

    expect(baked).not.toBeNull()
    const parsed = parseDeck(baked!.entryText, new Set())
    expect('deck' in parsed, 'problems' in parsed ? parsed.problems.join('\n') : '').toBe(true)
    if (!('deck' in parsed)) return
    expect(parsed.deck.slides[0]).toMatchObject({ layout: 'title', title: 'Cover' })
    expect(parsed.deck.slides[1]).toEqual({
      layout: 'bullets',
      title: 'Steps',
      bullets: ['Review'],
    })
    expect(parsed.deck.slides[2]).toEqual({
      layout: 'bullets',
      title: 'With kept box',
      bullets: ['Keep layout'],
      boxes: { title: { x: 80, y: 40, w: 900, h: 80 } },
    })
  })

  it('produces valid decks when a diagram slide has whitespace alt or caption', async () => {
    const deckJson = JSON.stringify({
      slides: [
        {
          layout: 'diagram',
          title: '   ',
          diagram: DIAGRAM_ID,
          page: 'public',
          alt: '   ',
          caption: 'Ready caption',
        },
        {
          layout: 'diagram',
          title: 'Missing',
          diagram: FOREIGN_ID,
          alt: '   ',
          caption: 'Gone caption',
          boxes: { diagram: { x: 80, y: 120, w: 900, h: 480 } },
        },
      ],
    })

    const baked = await bakePublishedDiagrams({
      type: 'slides',
      entryText: deckJson,
      existingPaths: new Set([CONTENT_ENTRIES.slides]),
      embedded: resolvedFor('public'),
      rasterize: async () => PNG_BYTES,
    })

    expect(baked).not.toBeNull()
    const parsed = parseDeck(baked!.entryText, new Set(baked!.extraFiles.map((file) => file.path)))
    expect('deck' in parsed, 'problems' in parsed ? parsed.problems.join('\n') : '').toBe(true)
    if (!('deck' in parsed)) return
    expect(parsed.deck.slides[0]).toMatchObject({
      layout: 'image',
      image: 'images/kettu-diagram-1.png',
      alt: 'Diagram',
    })
    expect(parsed.deck.slides[1]).toMatchObject({
      layout: 'blank',
    })
  })

  it('localizes fallback copy when baking unavailable diagrams for zh-CN', async () => {
    const md = `![](kettu://artifact/${FOREIGN_ID})\n`
    const baked = await bakePublishedDiagrams({
      type: 'document',
      entryText: md,
      existingPaths: new Set([CONTENT_ENTRIES.document]),
      embedded: resolvedFor('public'),
      rasterize: async () => PNG_BYTES,
      locale: 'zh-CN',
    })
    expect(baked?.entryText).toBe('*(图暂不可用)*\n')

    const deckJson = JSON.stringify({
      theme: 'light',
      slides: [{ layout: 'diagram', diagram: FOREIGN_ID }],
    })
    const bakedSlides = await bakePublishedDiagrams({
      type: 'slides',
      entryText: deckJson,
      existingPaths: new Set([CONTENT_ENTRIES.slides]),
      embedded: resolvedFor('public'),
      rasterize: async () => PNG_BYTES,
      locale: 'zh-CN',
    })
    expect(bakedSlides?.entryText).toContain('图暂不可用')
    expect(bakedSlides?.entryText).not.toContain('Diagram unavailable')
  })

  it('refuses publishing whenever a document or deck has diagram refs and resolution/rasterization is missing, not_found, unsupported, or failed', async () => {
    const withRef = path.join(dir, 'with-ref.md')
    writeFileSync(withRef, `![Flow](kettu://artifact/${DIAGRAM_ID})\n`)
    const docFile = [{ path: CONTENT_ENTRIES.document, file: withRef, size: 64 }]

    // 1. Unsupported older host
    await expect(
      preparePublishedDiagrams({
        id: DOC_ID,
        version: 1,
        type: { name: 'document', format: 1 },
        files: docFile,
        embeddedDiagrams: async () => ({ kind: 'unsupported' }),
        rasterize: async () => PNG_BYTES,
      }),
    ).rejects.toBeInstanceOf(SharingError)

    // 2. Host returns not_found
    await expect(
      preparePublishedDiagrams({
        id: DOC_ID,
        version: 1,
        type: { name: 'document', format: 1 },
        files: docFile,
        embeddedDiagrams: async () => ({ kind: 'not_found' }),
        rasterize: async () => PNG_BYTES,
      }),
    ).rejects.toMatchObject({ failure: 'not_found' })

    // 3. Missing embeddedDiagrams hook
    await expect(
      preparePublishedDiagrams({
        id: DOC_ID,
        version: 1,
        type: { name: 'document', format: 1 },
        files: docFile,
        rasterize: async () => PNG_BYTES,
      }),
    ).rejects.toMatchObject({ failure: 'unavailable' })

    // 4. Missing rasterize hook
    await expect(
      preparePublishedDiagrams({
        id: DOC_ID,
        version: 1,
        type: { name: 'document', format: 1 },
        files: docFile,
        embeddedDiagrams: async () => ({ kind: 'resolved', resolved: resolvedFor('public') }),
      }),
    ).rejects.toMatchObject({ failure: 'unavailable' })

    // 5. Slides with diagram ref and missing embeddedDiagrams hook
    const slidesWithRef = path.join(dir, 'slides-with-ref.json')
    writeFileSync(
      slidesWithRef,
      JSON.stringify({ slides: [{ layout: 'diagram', diagram: DIAGRAM_ID }] }),
    )
    await expect(
      preparePublishedDiagrams({
        id: DOC_ID,
        version: 1,
        type: { name: 'slides', format: 1 },
        files: [{ path: CONTENT_ENTRIES.slides, file: slidesWithRef, size: 96 }],
      }),
    ).rejects.toMatchObject({ failure: 'unavailable' })

    // 6. Plain document with no diagram refs still publishes cleanly even without hooks
    const plain = path.join(dir, 'plain.md')
    writeFileSync(plain, '# Plain document\n')
    const result = await preparePublishedDiagrams({
      id: DOC_ID,
      version: 1,
      type: { name: 'document', format: 1 },
      files: [{ path: CONTENT_ENTRIES.document, file: plain, size: 17 }],
    })
    expect(result).toBeNull()

    // 7. Resolved document returns the embedded diagram digest
    const prepared = await preparePublishedDiagrams({
      id: DOC_ID,
      version: 1,
      type: { name: 'document', format: 1 },
      files: docFile,
      embeddedDiagrams: async () => ({ kind: 'resolved', resolved: resolvedFor('public') }),
      rasterize: async () => PNG_BYTES,
    })
    expect(prepared?.diagramsDigest).toBe('digest-1')
  })

  it('bakes end-of-document reference-style diagrams and strips mixed-case Kettu:// refs on publish', async () => {
    const refDoc = path.join(dir, 'ref-and-mixed.md')
    writeFileSync(
      refDoc,
      [
        '# Release spec',
        '',
        '![Public flow][flow]',
        '',
        `![Mixed scheme](Kettu://artifact/${FOREIGN_ID})`,
        '',
        `[flow]: kettu://artifact/${DIAGRAM_ID}/page/public`,
      ].join('\n'),
    )

    const prepared = await preparePublishedDiagrams({
      id: DOC_ID,
      version: 1,
      type: { name: 'document', format: 1 },
      files: [{ path: CONTENT_ENTRIES.document, file: refDoc, size: 200 }],
      embeddedDiagrams: async () => ({ kind: 'resolved', resolved: resolvedFor('public') }),
      rasterize: async () => PNG_BYTES,
    })

    expect(prepared).not.toBeNull()
    const published = prepared!.entryBytes.toString('utf8')
    expect(prepared!.extraFiles).toHaveLength(1)
    expect(published).toContain('![Public flow](images/kettu-diagram-1.png)')
    expect(published).toContain('*(Mixed scheme)*')
    expect(published).not.toMatch(/kettu:\/\//i)
    expect(published).not.toContain(DIAGRAM_ID)
    expect(published).not.toContain(FOREIGN_ID)

    // Document containing ONLY a mixed-case Kettu:// reference must not skip baking.
    const mixedOnly = path.join(dir, 'mixed-only.md')
    writeFileSync(mixedOnly, `# Only mixed\n\n![Mixed](Kettu://artifact/${FOREIGN_ID})\n`)
    const preparedMixed = await preparePublishedDiagrams({
      id: DOC_ID,
      version: 1,
      type: { name: 'document', format: 1 },
      files: [{ path: CONTENT_ENTRIES.document, file: mixedOnly, size: 100 }],
      embeddedDiagrams: async () => ({
        kind: 'resolved',
        resolved: { snapshots: {}, svgs: [], digest: '' },
      }),
      rasterize: async () => PNG_BYTES,
    })
    expect(preparedMixed).not.toBeNull()
    expect(preparedMixed!.entryBytes.toString('utf8')).toContain('*(Mixed)*')
    expect(preparedMixed!.entryBytes.toString('utf8')).not.toMatch(/kettu:\/\//i)
  })
})
