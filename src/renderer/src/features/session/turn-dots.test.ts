import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { BY_PHASE, turnDotAnimations } from './turn-dot-patterns'
import { BackgroundDots, TurnDots } from './turn-dots'

const ROOT = path.resolve(import.meta.dirname, '../../..')
const read = (rel: string): string => readFileSync(path.join(ROOT, rel), 'utf8')

describe('TurnDots and composited animation contracts', () => {
  let AgentSteering: typeof import('@renderer/components/affect/agent-steering').AgentSteering
  let ShimmerText: typeof import('@renderer/components/affect/shimmer-loader').ShimmerText
  let Skeleton: typeof import('@renderer/components/affect/shimmer-loader').Skeleton
  let ThinkingState: typeof import('@renderer/components/affect/thinking-state').ThinkingState

  beforeAll(async () => {
    vi.stubGlobal('window', {
      kettu: {
        platform: 'darwin',
        hostPlatform: () => 'darwin',
      },
    })
    ;({ AgentSteering } = await import('@renderer/components/affect/agent-steering'))
    ;({ ShimmerText, Skeleton } = await import('@renderer/components/affect/shimmer-loader'))
    ;({ ThinkingState } = await import('@renderer/components/affect/thinking-state'))
  })

  afterAll(() => {
    vi.unstubAllGlobals()
  })

  it('renders TurnDots and BackgroundDots as 3x3 HTML span grids without SVG elements', () => {
    const html = renderToStaticMarkup(
      createElement(TurnDots, { phase: 'working', className: 'size-2.5 kc-dots', slower: 1.5 }),
    )
    expect(html).not.toContain('<svg')
    expect(html).not.toContain('<circle')
    expect(html).toContain('data-turn-dots')
    expect(html).toContain('aria-hidden="true"')
    expect(html).toContain('grid-cols-3')
    expect(html).toContain('grid-rows-3')
    expect(html).toContain('size-2.5')
    expect(html).toContain('kc-dots')
    // 1 outer container span + 9 inner dot spans = 10 spans.
    expect(html.match(/<span\b/g)).toHaveLength(10)
    // Chase pattern animates 8 edge dots at 960 * 1.5 = 1440ms and leaves center dot still.
    const chase = turnDotAnimations(BY_PHASE.working, 1.5)
    expect(chase.filter((dot) => dot?.timing.duration === 1440)).toHaveLength(8)
    expect(chase[4]).toBeNull()
    expect(chase[0]?.keyframes).toEqual([
      { offset: 0, opacity: 1, easing: 'linear' },
      { offset: 0.4, opacity: 0.22, easing: 'linear' },
      { offset: 1, opacity: 0.22, easing: 'linear' },
    ])
    expect(chase.map((dot) => dot?.timing.delay ?? null)).toEqual([
      -1440,
      -1260,
      -1080,
      -180,
      null,
      -900,
      -360,
      -540,
      -720,
    ])

    const bgHtml = renderToStaticMarkup(createElement(BackgroundDots))
    expect(bgHtml).not.toContain('<svg')
    expect(bgHtml).toContain('data-turn-dots')
    expect(bgHtml).toContain('text-secondary')
    expect(bgHtml.match(/<span\b/g)).toHaveLength(10)
    expect(
      turnDotAnimations(BY_PHASE.working, 2).filter((dot) => dot?.timing.duration === 1920),
    ).toHaveLength(8)
  })

  it('enforces contain: strict on TurnDots and pauses ks-caret when page is hidden', () => {
    const globals = read('src/styles/globals.css')
    const sessionCss = read('src/styles/session.css')

    expect(globals).toContain('[data-turn-dots] {\n  contain: strict;\n}')
    expect(globals).toContain('[data-turn-dots] > span')
    expect(globals).not.toContain('[data-turn-dots] circle')
    expect(sessionCss).not.toContain('[data-turn-dots] circle')

    // `:root[data-page-hidden]` must pause ks-caret pseudo-elements and composited glints.
    const hiddenBlock = globals.slice(globals.indexOf(':root[data-page-hidden]'))
    expect(hiddenBlock).toContain(".ui-ansc[data-phase='writing']")
    expect(hiddenBlock).toContain('.markdown-chunk:last-child')
    expect(hiddenBlock).toContain('& .ui-thinkc__glint')
    expect(hiddenBlock).toContain('& .ui-stc__glint')
    expect(hiddenBlock).toContain('& .ui-cwc__glint')
    expect(hiddenBlock).toContain('& .ui-shm::after')
    expect(hiddenBlock).toContain('& .ui-shm-text__glint')
  })

  it('uses compositor-only transform shimmers without background-position keyframes', () => {
    for (const rel of [
      'src/components/affect/thinking-state.tsx',
      'src/components/affect/shimmer-loader.tsx',
      'src/components/affect/agent-steering.tsx',
      'src/components/affect/context-window.tsx',
    ]) {
      const source = read(rel)
      expect(source, `${rel} should not animate background-position`).not.toContain(
        'background-position',
      )
    }

    const thinkingHtml = renderToStaticMarkup(
      createElement(ThinkingState, { steps: [{ kind: 'step', label: 'Analyzing' }] }),
    )
    expect(thinkingHtml).toContain('ui-thinkc__glint')
    expect(thinkingHtml).toContain('data-text="Thinking"')
    expect(thinkingHtml).toContain('data-text="Analyzing"')

    const shimmerHtml = renderToStaticMarkup(
      createElement(ShimmerText, {
        className: 'kettu-ultra-text',
        duration: 2.4,
        children: 'Ultra',
      }),
    )
    expect(shimmerHtml).toContain('ui-shm-text__glint')
    expect(shimmerHtml).toContain('data-text="Ultra"')
    expect(
      shimmerHtml
        .replace(/<style[\s\S]*?<\/style>/g, '')
        .replace(/<[^>]+>/g, '')
        .trim(),
    ).toBe('Ultra')

    const skeletonHtml = renderToStaticMarkup(createElement(Skeleton, { width: 120, height: 12 }))
    expect(skeletonHtml).toContain('ui-shm')

    const steerHtml = renderToStaticMarkup(
      createElement(AgentSteering, {
        title: 'Task',
        status: 'running',
        steps: [{ id: '1', title: 'Build plan', status: 'active' }],
        queue: [],
      }),
    )
    expect(steerHtml).toContain('ui-stc__glint')
    expect(steerHtml).toContain('data-text="Build plan"')
  })
})
