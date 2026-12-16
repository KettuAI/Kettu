import { describe, expect, it } from 'vitest'
import { ARTIFACT_ENTRY, artifactPathProblem } from './artifact-files'
import { parseCanvasDoc } from './canvas-doc'
import { isCanvasOverview, planCanvasExport, remapCanvasIndexPath } from './canvas-overview'

const WORDS = {
  zoomIn: 'Zoom in',
  zoomOut: 'Zoom out',
  fit: 'Fit',
  empty: 'Empty canvas',
  lang: 'en',
}

describe('canvas export planning (#6556)', () => {
  it('picks a root-level non-reserved filename that avoids case-insensitive collisions', () => {
    expect(remapCanvasIndexPath(['canvas.json', 'index.html', 'page2.html'])).toBe(
      'canvas-index.html',
    )
    expect(
      remapCanvasIndexPath([
        'canvas.json',
        'index.html',
        'Canvas-Index.HTML',
        'canvas-index-2.html',
      ]),
    ).toBe('canvas-index-3.html')
    const picked = remapCanvasIndexPath(['canvas.json', 'index.html'])
    expect(picked.includes('/')).toBe(false)
    expect(artifactPathProblem(picked)).toBeNull()
  })

  it('generates canvasOverview and remaps an index.html canvas page to a root-level sibling', () => {
    const doc = parseCanvasDoc(
      JSON.stringify({
        canvases: [{ id: 'c1', name: 'Flow' }],
        pages: [
          { id: 'p1', canvas: 'c1', name: '00 · Overview', file: 'index.html' },
          { id: 'p2', canvas: 'c1', name: '01 · Detail', file: 'detail.html' },
        ],
      }),
    )

    const plan = planCanvasExport(
      doc,
      ['canvas.json', 'index.html', 'detail.html', 'style.css'],
      'Design Deck',
      WORDS,
    )

    expect(plan).not.toBeNull()
    expect(plan!.remappedIndexPath).toBe('canvas-index.html')
    expect(isCanvasOverview(plan!.overview)).toBe(true)
    expect(plan!.overview).toContain('"file":"canvas-index.html"')
    expect(plan!.overview).toContain('"file":"detail.html"')
    expect(plan!.overview).not.toContain('"file":"index.html"')

    const reparsed = parseCanvasDoc(plan!.canvasJson!)
    expect(reparsed.pages.map((p) => p.file)).toEqual(['canvas-index.html', 'detail.html'])
  })

  it('leaves normal canvases without index.html unremapped', () => {
    const doc = parseCanvasDoc(
      JSON.stringify({
        pages: [
          { id: 'p1', name: 'Home', file: 'home.html' },
          { id: 'p2', name: 'Pricing', file: 'pricing.html' },
        ],
      }),
    )

    const plan = planCanvasExport(doc, ['canvas.json', 'home.html', 'pricing.html'], 'Site', WORDS)
    expect(plan).not.toBeNull()
    expect(plan!.remappedIndexPath).toBeNull()
    expect(plan!.canvasJson).toBeNull()
    expect(isCanvasOverview(plan!.overview)).toBe(true)
    expect(plan!.overview).toContain('"file":"home.html"')
  })

  it('keeps a standalone custom index.html that is not referenced by any canvas page', () => {
    const doc = parseCanvasDoc(
      JSON.stringify({
        pages: [{ id: 'p1', name: 'Home', file: 'home.html' }],
      }),
    )

    const plan = planCanvasExport(
      doc,
      ['canvas.json', ARTIFACT_ENTRY, 'home.html'],
      'Custom Wrapper',
      WORDS,
    )
    expect(plan).toBeNull()
  })
})
