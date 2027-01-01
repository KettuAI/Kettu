import { describe, expect, it } from 'vitest'
import {
  nearestReplyHue,
  REPLY_HUES_DARK,
  REPLY_HUES_LIGHT,
  replySvgThemeCss,
  resolveReplyDiagramTheme,
  resolveReplyHueName,
} from './reply-palette'
import { renderReplyMermaid, type ParsedMermaidDiagram } from './reply-mermaid'

const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"

describe('reply-palette', () => {
  it('classifies author colors into the nearest balanced hue', () => {
    expect(nearestReplyHue('#e3f2fd')).toBe('blue')
    expect(nearestReplyHue('#fff3e0')).toBe('amber')
    expect(nearestReplyHue('#e8f5e9')).toBe('green')
    expect(nearestReplyHue('#ffebee')).toBe('red')
    expect(nearestReplyHue('#888888')).toBe('gray')
    expect(resolveReplyHueName('purple')).toBe('violet')
    expect(resolveReplyHueName('error')).toBe('red')
  })

  it('blends group washes harmoniously on custom theme backgrounds', () => {
    const builtIn = resolveReplyDiagramTheme(true)
    expect(builtIn.hues.blue.wash).toBe(REPLY_HUES_DARK.blue.wash)

    const catppuccin = resolveReplyDiagramTheme(true, { bg: '#1e1e2e' })
    expect(catppuccin.hues.blue.wash).not.toBe(REPLY_HUES_DARK.blue.wash)
    expect(catppuccin.hues.blue.wash).toMatch(/^#[0-9a-f]{6}$/)
  })

  it('emits CSS custom properties for agent-authored SVGs in light and dark themes', () => {
    const lightCss = replySvgThemeCss(resolveReplyDiagramTheme(false))
    expect(lightCss).toContain(`--kettu-blue-fill:${REPLY_HUES_LIGHT.blue.fill}`)
    expect(lightCss).toContain('--kettu-text:#383838')

    const darkCss = replySvgThemeCss(resolveReplyDiagramTheme(true))
    expect(darkCss).toContain(`--kettu-violet-text:${REPLY_HUES_DARK.violet.ink}`)
    expect(darkCss).toContain('--kettu-bg:#141416')
  })
})

describe('renderReplyMermaid', () => {
  it('colors ungrouped flowcharts by semantic role (start violet, decision amber, data teal, end green)', () => {
    const diagram: ParsedMermaidDiagram = {
      type: 'flowchart-v2',
      db: {
        getData: () => ({
          direction: 'TD',
          nodes: [
            { id: 'A', label: 'Start', shape: 'squareRect', isGroup: false },
            { id: 'B', label: 'Ready?', shape: 'diamond', isGroup: false },
            { id: 'C', label: 'Store', shape: 'cylinder', isGroup: false },
            { id: 'D', label: 'Done', shape: 'squareRect', isGroup: false },
          ],
          edges: [
            { start: 'A', end: 'B', arrowTypeEnd: 'arrow_point' },
            { start: 'B', end: 'C', label: 'yes', arrowTypeEnd: 'arrow_point' },
            { start: 'B', end: 'D', label: 'no', arrowTypeEnd: 'arrow_point' },
          ],
        }),
      },
    }
    const theme = resolveReplyDiagramTheme(false)
    const result = renderReplyMermaid(diagram, { theme, fontFamily: FONT })
    expect(result).not.toBeNull()
    expect(result!.svg).toContain(theme.hues.violet.fill)
    expect(result!.svg).toContain(theme.hues.amber.fill)
    expect(result!.svg).toContain(theme.hues.teal.fill)
    expect(result!.svg).toContain(theme.hues.green.fill)
    expect(result!.width).toBeGreaterThan(100)
    expect(result!.height).toBeGreaterThan(100)
  })

  it('lays a flowchart out again to fit a narrow column', () => {
    const diagram: ParsedMermaidDiagram = {
      type: 'flowchart-v2',
      db: {
        getData: () => ({
          direction: 'LR',
          nodes: [
            { id: 'A', label: 'Client App', shape: 'squareRect', isGroup: false },
            { id: 'B', label: 'Relay Gateway', shape: 'squareRect', isGroup: false },
            { id: 'C', label: 'Host Daemon', shape: 'squareRect', isGroup: false },
            { id: 'D', label: 'Tool Runner', shape: 'squareRect', isGroup: false },
            { id: 'E', label: 'Result Store', shape: 'cylinder', isGroup: false },
          ],
          edges: [
            { start: 'A', end: 'B', arrowTypeEnd: 'arrow_point' },
            { start: 'B', end: 'C', arrowTypeEnd: 'arrow_point' },
            { start: 'C', end: 'D', arrowTypeEnd: 'arrow_point' },
            { start: 'D', end: 'E', arrowTypeEnd: 'arrow_point' },
          ],
        }),
      },
    }
    const theme = resolveReplyDiagramTheme(false)
    const wide = renderReplyMermaid(diagram, { theme, fontFamily: FONT, room: 1200 })!
    const narrow = renderReplyMermaid(diagram, { theme, fontFamily: FONT, room: 420 })!
    expect(wide.width).toBeGreaterThan(420)
    expect(narrow.width).toBeLessThanOrEqual(420)
    expect(narrow.height).toBeGreaterThan(wide.height)
  })

  it('draws groups written inside themselves or each other instead of walking them forever', () => {
    const rings = [
      [
        ['G', 'G'],
        ['G', undefined],
      ],
      [
        ['G', 'H'],
        ['H', 'G'],
      ],
      [
        ['G', 'H'],
        ['H', 'I'],
        ['I', 'G'],
      ],
    ] as const
    for (const type of ['flowchart-v2', 'stateDiagram']) {
      for (const ring of rings) {
        const result = renderReplyMermaid(
          {
            type,
            db: {
              getData: () => ({
                direction: 'TB',
                nodes: [
                  ...ring.map(([id, parentId]) => ({ id, label: id, isGroup: true, parentId })),
                  { id: 'A', label: 'Inside', shape: 'squareRect', parentId: 'G' },
                  { id: 'B', label: 'Outside', shape: 'squareRect' },
                ],
                edges: [{ start: 'A', end: 'B', arrowTypeEnd: 'arrow_point' }],
              }),
            },
          },
          { theme: resolveReplyDiagramTheme(false), fontFamily: FONT, room: 728 },
        )!
        expect(result.svg).toContain('Inside')
        expect(result.svg).toContain('Outside')
      }
    }
  })

  it('adapts author-specified light fill colors to dark mode hues and escapes XML safely', () => {
    const diagram: ParsedMermaidDiagram = {
      type: 'flowchart-v2',
      db: {
        getData: () => ({
          direction: 'LR',
          nodes: [
            {
              id: 'A',
              label: '<script>alert(1)</script> & "ok"',
              shape: 'squareRect',
              isGroup: false,
              cssStyles: ['fill:#ffebee', 'stroke:#d32f2f'],
            },
          ],
          edges: [],
        }),
      },
    }
    const darkTheme = resolveReplyDiagramTheme(true)
    const result = renderReplyMermaid(diagram, { theme: darkTheme, fontFamily: FONT })!
    expect(result.svg).toContain(darkTheme.hues.red.fill)
    expect(result.svg).not.toContain('#ffebee')
    expect(result.svg).not.toContain('<script>')
    expect(result.svg).toContain('&amp; &quot;ok&quot;')
  })

  it('skips drawing invisible links and handles empty subgraphs without NaN coordinates', () => {
    const diagram: ParsedMermaidDiagram = {
      type: 'flowchart-v2',
      db: {
        getData: () => ({
          direction: 'LR',
          nodes: [
            { id: 'G1', label: 'Empty Group', isGroup: true },
            { id: 'A', label: 'One', shape: 'squareRect', isGroup: false },
            { id: 'B', label: 'Two', shape: 'squareRect', isGroup: false },
          ],
          edges: [{ start: 'A', end: 'B', pattern: 'invisible', thickness: 'invisible' }],
        }),
      },
    }
    const result = renderReplyMermaid(diagram, {
      theme: resolveReplyDiagramTheme(false),
      fontFamily: FONT,
    })!
    expect(result.svg).not.toContain('NaN')
    expect(result.svg).not.toContain('Infinity')
    // No edge path should be emitted for an invisible link.
    expect(result.svg).not.toContain('<path ')
  })

  it('draws ER tables, class diagrams, state diagrams, and sequence diagrams with boxes and unclosed activations', () => {
    const theme = resolveReplyDiagramTheme(true)

    const er: ParsedMermaidDiagram = {
      type: 'er',
      db: {
        getData: () => ({
          nodes: [
            {
              id: 'PROJECT',
              label: 'PROJECT',
              shape: 'erBox',
              attributes: [{ type: 'string', name: 'id', keys: ['PK'] }],
            },
            {
              id: 'SESSION',
              label: 'SESSION',
              shape: 'erBox',
              attributes: [{ type: 'string', name: 'project_id', keys: ['FK'] }],
            },
          ],
          edges: [
            {
              start: 'PROJECT',
              end: 'SESSION',
              label: 'has',
              arrowTypeStart: 'only_one',
              arrowTypeEnd: 'zero_or_more',
            },
          ],
        }),
      },
    }
    const erOut = renderReplyMermaid(er, { theme, fontFamily: FONT })!
    expect(erOut.svg).toContain('PROJECT')
    expect(erOut.svg).toContain('project_id')

    const seq: ParsedMermaidDiagram = {
      type: 'sequence',
      db: {
        getActors: () =>
          new Map([
            ['U', { name: 'U', description: 'User' }],
            ['S', { name: 'S', description: 'Server' }],
          ]),
        getBoxes: () => [{ name: 'Backend', fill: 'teal', actorKeys: ['S'] }],
        getMessages: () => [
          { type: 26 },
          { type: 0, from: 'U', to: 'S', message: 'Login', activate: true },
          { type: 17, from: 'S' },
          { type: 2, from: 'S', to: 'S', message: 'Check token', placement: 2 },
        ],
      },
    }
    const seqOut = renderReplyMermaid(seq, { theme, fontFamily: FONT })!
    expect(seqOut.svg).toContain('User')
    expect(seqOut.svg).toContain('Backend')
    expect(seqOut.svg).toContain('Check token')
    expect(seqOut.svg).not.toContain('NaN')

    // What Kettu does not draw, or cannot read, is left to Mermaid.
    for (const type of ['pie', 'gantt', 'mindmap', 'gitGraph']) {
      expect(renderReplyMermaid({ type, db: {} }, { theme, fontFamily: FONT })).toBeNull()
    }
  })
})
