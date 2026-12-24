import { describe, expect, it } from 'vitest'
import type { CommentAnchor, CommentThread } from './artifact-comments'
import type { ArtifactFocus, ArtifactWriting } from './artifacts'
import { gatherPins, inferActiveCommentThread } from './artifact-comment-work'

function thread(id: string, anchor: Partial<CommentAnchor>): CommentThread {
  return {
    id,
    anchor: {
      version: 1,
      path: 'index.html',
      page: null,
      offset: 0,
      tag: 'p',
      text: 'Alpha',
      missing: false,
      ...anchor,
    },
    resolvedAt: null,
    sentAt: 2,
    sentTo: 's1',
    comments: [
      {
        n: 0,
        author: { person: 'owner', session: null },
        body: 'Update',
        createdAt: 1,
        sentAt: 2,
      },
    ],
  }
}

function write(
  overrides: Partial<ArtifactWriting> & Pick<ArtifactWriting, 'call' | 'place'>,
): ArtifactWriting {
  return {
    path: 'index.html',
    text: '',
    replacing: null,
    live: true,
    ...overrides,
  }
}

describe('inferActiveCommentThread', () => {
  it('prefers an explicit repliedThreadId when still among candidates', () => {
    const t1 = thread('thr_1', { path: 'a.html' })
    const t2 = thread('thr_2', { path: 'b.html' })
    expect(
      inferActiveCommentThread({
        candidates: [t1, t2],
        repliedThreadId: 'thr_2',
        writing: null,
        focus: null,
      }),
    ).toBe('thr_2')
  })

  it('matches writes across canvas frames, diagram nodes, document sections, slides, sheet ranges, and web files', () => {
    // Canvas frame
    const c1 = thread('thr_c1', { path: 'login.html', text: 'Sign in' })
    const c2 = thread('thr_c2', { path: 'home.html', text: 'Welcome' })
    expect(
      inferActiveCommentThread({
        candidates: [c1, c2],
        repliedThreadId: null,
        writing: write({ call: 'c1', path: 'login.html', place: { kind: 'frame', id: 'f-login' } }),
        focus: null,
        context: { frameFiles: new Map([['f-login', 'login.html']]) },
      }),
    ).toBe('thr_c1')

    // Diagram node
    const d1 = thread('thr_d1', { path: 'diagram.kettu.json', nodes: { page: 'p1', ids: ['n1'] } })
    const d2 = thread('thr_d2', { path: 'diagram.kettu.json', nodes: { page: 'p1', ids: ['n2'] } })
    expect(
      inferActiveCommentThread({
        candidates: [d1, d2],
        repliedThreadId: null,
        writing: write({
          call: 'c2',
          path: 'diagram.kettu.json',
          place: { kind: 'node', page: 'p1', id: 'n2' },
        }),
        focus: null,
      }),
    ).toBe('thr_d2')

    // Document section
    const doc1 = thread('thr_doc1', { path: 'document.md', offset: 120, text: 'Quarterly goal' })
    const doc2 = thread('thr_doc2', { path: 'document.md', offset: 420, text: 'Appendix' })
    expect(
      inferActiveCommentThread({
        candidates: [doc1, doc2],
        repliedThreadId: null,
        writing: write({
          call: 'c3',
          path: 'document.md',
          place: { kind: 'section', slug: 'goals' },
        }),
        focus: null,
        context: { sectionRanges: new Map([['goals', { from: 100, to: 300 }]]) },
      }),
    ).toBe('thr_doc1')

    // Slide
    const s1 = thread('thr_s1', { path: 'slides.html', page: { number: 2, name: 'Growth' } })
    const s2 = thread('thr_s2', { path: 'slides.html', page: { number: 4, name: 'Risks' } })
    expect(
      inferActiveCommentThread({
        candidates: [s1, s2],
        repliedThreadId: null,
        writing: write({
          call: 'c4',
          path: 'slides.html',
          place: { kind: 'slide', number: 4, slug: null },
        }),
        focus: null,
      }),
    ).toBe('thr_s2')

    // Sheet range overlap
    const sh1 = thread('thr_sh1', {
      path: 'workbook.json',
      page: { number: 1, name: 'Revenue' },
      tag: 'cells',
      text: 'B2:C4',
    })
    const sh2 = thread('thr_sh2', {
      path: 'workbook.json',
      page: { number: 1, name: 'Revenue' },
      tag: 'cells',
      text: 'E10',
    })
    expect(
      inferActiveCommentThread({
        candidates: [sh1, sh2],
        repliedThreadId: null,
        writing: write({
          call: 'c5',
          path: 'workbook.json',
          place: { kind: 'range', sheet: 'Revenue', range: 'C3:D5' },
        }),
        focus: null,
        context: { sheetNumbers: new Map([['revenue', 1]]) },
      }),
    ).toBe('thr_sh1')

    // Web file with exact offset focus
    const w1 = thread('thr_w1', { path: 'index.html', offset: 40, text: 'Hero CTA' })
    const w2 = thread('thr_w2', { path: 'index.html', offset: 220, text: 'Footer' })
    const focus: ArtifactFocus = { path: 'index.html', page: null, offset: 220 }
    expect(
      inferActiveCommentThread({
        candidates: [w1, w2],
        repliedThreadId: null,
        writing: write({ call: 'c6', place: { kind: 'file', path: 'index.html' } }),
        focus,
      }),
    ).toBe('thr_w2')
  })

  it('returns null instead of guessing when multiple candidates match equally or none match', () => {
    const t1 = thread('thr_1', { path: 'login.html', offset: 10, text: 'Email' })
    const t2 = thread('thr_2', { path: 'login.html', offset: 80, text: 'Password' })
    expect(
      inferActiveCommentThread({
        candidates: [t1, t2],
        repliedThreadId: null,
        writing: write({ call: 'c1', path: 'login.html', place: { kind: 'frame', id: 'f-login' } }),
        focus: null,
        context: { frameFiles: new Map([['f-login', 'login.html']]) },
      }),
    ).toBeNull()

    expect(
      inferActiveCommentThread({
        candidates: [t1, t2],
        repliedThreadId: null,
        writing: null,
        focus: null,
      }),
    ).toBeNull()
  })
})

describe('gatherPins', () => {
  it('clusters pins within radius while keeping pinned items separate', () => {
    const out = gatherPins(
      [
        { id: 'a', x: 100, y: 100, data: 1 },
        { id: 'b', x: 110, y: 105, data: 2 },
        { id: 'c', x: 105, y: 103, pinned: true, data: 3 },
        { id: 'd', x: 200, y: 200, data: 4 },
      ],
      19,
    )
    const singles = out.filter((item) => item.kind === 'single').map((item) => item.pin.id)
    const groups = out.filter((item) => item.kind === 'group')
    expect(singles).toEqual(['c', 'd'])
    expect(groups).toHaveLength(1)
    expect(groups[0]!.pins.map((p) => p.id)).toEqual(['a', 'b'])
  })
})
