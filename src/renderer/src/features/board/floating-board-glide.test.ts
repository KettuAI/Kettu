import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  cardStaggerStepMs,
  clearFloatingBoardGlideDom,
  computeFloatingBoardMetrics,
  computeOverlaySectionMaxHeights,
  finishFloatingBoardGlideState,
  FLOATING_BOARD_GLIDE_MS,
  FLOATING_CARD_GLIDE_MS,
  initialFloatingBoardGlideState,
  nextFloatingBoardGlideState,
  OVERLAY_MIN_SECTION_HEIGHT_PX,
  prepareFloatingBoardGlideDom,
  readCssOpacity,
  readCssTranslateX,
  type FloatingBoardDomElement,
} from './floating-board-glide'

const RENDERER_ROOT = path.resolve(import.meta.dirname, '../../..')
const readRenderer = (rel: string): string => readFileSync(path.join(RENDERER_ROOT, rel), 'utf8')

function makeStageDom(): {
  stage: FloatingBoardDomElement
  props: Map<string, string>
} {
  const props = new Map<string, string>()
  const stage: FloatingBoardDomElement = {
    dataset: {},
    style: {
      setProperty(name: string, value: string) {
        props.set(name, value)
      },
      removeProperty(name: string) {
        props.delete(name)
      },
    },
  }
  return { stage, props }
}

describe('floating-board glide state machine', () => {
  it('glides open and settles cleanly while keeping the rail open', () => {
    const start = initialFloatingBoardGlideState('s1', false, true)
    expect(start).toMatchObject({ held: false, open: false, glide: null })

    const opening = nextFloatingBoardGlideState(start, {
      sessionId: 's1',
      open: true,
      available: true,
      reducedMotion: false,
    })
    expect(opening).toMatchObject({ held: true, open: true, glide: 'open' })

    const settled = finishFloatingBoardGlideState(opening)
    expect(settled).toMatchObject({ held: true, open: true, glide: null })
  })

  it('removes layout reservation immediately on close while holding the rail until exit ends', () => {
    const open = initialFloatingBoardGlideState('s1', true, true)
    const closing = nextFloatingBoardGlideState(open, {
      sessionId: 's1',
      open: false,
      available: true,
      reducedMotion: false,
    })
    expect(closing).toMatchObject({ held: true, open: false, glide: 'close' })

    const closed = finishFloatingBoardGlideState(closing)
    expect(closed).toMatchObject({ held: false, open: false, glide: null })
  })

  it('handles rapid open/close interruptions symmetrically in both directions', () => {
    let state = initialFloatingBoardGlideState('s1', false, true)

    state = nextFloatingBoardGlideState(state, {
      sessionId: 's1',
      open: true,
      available: true,
      reducedMotion: false,
    })
    expect(state).toMatchObject({ held: true, open: true, glide: 'open' })

    state = nextFloatingBoardGlideState(state, {
      sessionId: 's1',
      open: false,
      available: true,
      reducedMotion: false,
    })
    expect(state).toMatchObject({ held: true, open: false, glide: 'close' })

    state = nextFloatingBoardGlideState(state, {
      sessionId: 's1',
      open: true,
      available: true,
      reducedMotion: false,
    })
    expect(state).toMatchObject({ held: true, open: true, glide: 'open' })

    state = finishFloatingBoardGlideState(state)
    expect(state).toMatchObject({ held: true, open: true, glide: null })
  })

  it('snaps immediately on session switch, narrow stage auto-hide, placement switch, and reduced motion', () => {
    const open = initialFloatingBoardGlideState('s1', true, true)
    const closing = nextFloatingBoardGlideState(open, {
      sessionId: 's1',
      open: false,
      available: true,
      reducedMotion: false,
    })
    expect(closing.glide).toBe('close')

    // Narrow stage auto-hide mid-close snaps closed immediately without flashing.
    const narrowed = nextFloatingBoardGlideState(closing, {
      sessionId: 's1',
      open: false,
      available: false,
      reducedMotion: false,
    })
    expect(narrowed).toMatchObject({ held: false, open: false, glide: null, available: false })

    // Widening back into floating mode snaps open without replaying an open glide.
    const widened = nextFloatingBoardGlideState(narrowed, {
      sessionId: 's1',
      open: true,
      available: true,
      reducedMotion: false,
    })
    expect(widened).toMatchObject({ held: true, open: true, glide: null, available: true })

    // Switching sessions snaps immediately.
    const switched = nextFloatingBoardGlideState(widened, {
      sessionId: 's2',
      open: false,
      available: true,
      reducedMotion: false,
    })
    expect(switched).toMatchObject({ sessionId: 's2', held: false, open: false, glide: null })

    // Reduced motion skips both open and close glides.
    const reducedOpen = nextFloatingBoardGlideState(switched, {
      sessionId: 's2',
      open: true,
      available: true,
      reducedMotion: true,
    })
    expect(reducedOpen).toMatchObject({ held: true, open: true, glide: null })

    const reducedClose = nextFloatingBoardGlideState(reducedOpen, {
      sessionId: 's2',
      open: false,
      available: true,
      reducedMotion: true,
    })
    expect(reducedClose).toMatchObject({ held: false, open: false, glide: null })
  })
})

describe('floating-board glide DOM geometry and compositor contract', () => {
  it('parses transform matrices, css translate strings, and opacity safely', () => {
    expect(readCssTranslateX('none')).toBe(0)
    expect(readCssTranslateX('matrix(1, 0, 0, 1, 148, 0)')).toBe(148)
    expect(readCssTranslateX('matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -96, 0, 0, 1)')).toBe(
      -96,
    )
    expect(readCssTranslateX('212px')).toBe(212)
    expect(readCssTranslateX('124.5px 0px')).toBe(124.5)
    expect(readCssOpacity('0.42', 1)).toBe(0.42)
    expect(readCssOpacity('invalid', 1)).toBe(1)
  })

  it('computes exact left-aligned shifts across wide, medium, and tight stage widths', () => {
    // Wide stage: both open and closed fit 728px column -> shift equals railWidth / 2 (165px).
    const wide = computeFloatingBoardMetrics({
      stageWidth: 1200,
      gutterPx: 0,
      railWidth: 330,
      maxColumnWidth: 728,
    })
    expect(wide.contentShift).toBe(165)
    expect(wide.scrollerShift).toBe(165)
    expect(wide.findShift).toBe(330)

    // Medium stage: closed has 84px left margin, open clamps to 0px -> shift is 84px (no left clip on close).
    const medium = computeFloatingBoardMetrics({
      stageWidth: 960,
      gutterPx: 0,
      railWidth: 296,
      maxColumnWidth: 728,
    })
    expect(medium.contentShift).toBe(84)

    // Tight wide stage: both open and closed have 0px left margin -> shift is 0px (no backward jolt).
    const tight = computeFloatingBoardMetrics({
      stageWidth: 750,
      gutterPx: 0,
      railWidth: 296,
      maxColumnWidth: 728,
    })
    expect(tight.contentShift).toBe(0)

    // Narrow overlay stage (< 720px): thread stays full-width, so all horizontal shifts are 0 while railStill slides.
    const narrowOverlay = computeFloatingBoardMetrics({
      stageWidth: 640,
      gutterPx: 0,
      railWidth: 296,
      maxColumnWidth: 728,
      overlay: true,
    })
    expect(narrowOverlay).toEqual({
      railWidth: 296,
      railTravel: 296,
      contentShift: 0,
      scrollerShift: 0,
      findShift: 0,
    })
  })

  it('sets pixel custom properties for open, close, staggered cards, interrupted reversal, and skips narrow stages', () => {
    const { stage, props } = makeStageDom()
    const card0 = makeStageDom()
    const card1 = makeStageDom()
    const card2 = makeStageDom()
    const cards = [card0.stage, card1.stage, card2.stage]

    expect(cardStaggerStepMs(3)).toBe(35)
    expect(cardStaggerStepMs(5) * 4 + FLOATING_CARD_GLIDE_MS).toBeLessThanOrEqual(
      FLOATING_BOARD_GLIDE_MS,
    )
    expect(cardStaggerStepMs(8) * 7 + FLOATING_CARD_GLIDE_MS).toBeLessThanOrEqual(
      FLOATING_BOARD_GLIDE_MS,
    )

    // Narrow overlay stages still glide the cards without shifting thread layout.
    const narrow = prepareFloatingBoardGlideDom({
      stage,
      cards,
      glide: 'open',
      stageWidth: 680,
      gutterPx: 0,
      railWidth: 296,
      maxColumnWidth: 728,
      overlay: true,
      interrupted: null,
    })
    expect(narrow).toEqual({ ready: true, contentFromX: 0 })
    expect(stage.dataset.boardGlideDir).toBe('open')
    expect(stage.dataset.boardGlideReady).toBe('true')
    expect(props.get('--kb-content-from-x')).toBe('0px')
    expect(card0.props.get('--kb-card-delay')).toBe('0ms')
    expect(card1.props.get('--kb-card-delay')).toBe('35ms')
    expect(card2.props.get('--kb-card-delay')).toBe('70ms')
    clearFloatingBoardGlideDom(stage, cards)

    const opened = prepareFloatingBoardGlideDom({
      stage,
      cards,
      glide: 'open',
      stageWidth: 1200,
      gutterPx: 15,
      railWidth: 330,
      maxColumnWidth: 728,
      interrupted: null,
    })
    expect(opened).toEqual({ ready: true, contentFromX: 165 })
    expect(stage.dataset.boardGlideDir).toBe('open')
    expect(stage.dataset.boardGlideReady).toBe('true')
    expect(props.get('--kb-rail-from-x')).toBe('345px')
    expect(props.get('--kb-rail-from-opacity')).toBe('0')
    expect(props.get('--kb-content-from-x')).toBe('165px')
    expect(props.get('--kb-scroller-from-x')).toBe('165px')
    expect(props.get('--kb-find-from-x')).toBe('330px')
    // Cards stagger in sequentially from top to bottom on open.
    expect(card0.props.get('--kb-card-delay')).toBe('0ms')
    expect(card1.props.get('--kb-card-delay')).toBe('35ms')
    expect(card2.props.get('--kb-card-delay')).toBe('70ms')
    expect(card2.props.get('--kb-card-from-x')).toBe('345px')
    expect(card2.props.get('--kb-card-from-opacity')).toBe('0')

    // Interrupting open mid-flight reverses each card from its live position, bottom-to-top,
    // skipping stagger wait for cards that had not faded in yet.
    const reversedClose = prepareFloatingBoardGlideDom({
      stage,
      cards,
      glide: 'close',
      stageWidth: 1200,
      gutterPx: 15,
      railWidth: 330,
      maxColumnWidth: 728,
      interrupted: {
        direction: 'open',
        railTx: 120,
        railOpacity: 0.7,
        cards: [
          { tx: 90, opacity: 0.85 },
          { tx: 180, opacity: 0.45 },
          { tx: 345, opacity: 0 },
        ],
        contentTx: 60,
        scrollerTx: 60,
        findTx: 120,
      },
    })
    expect(reversedClose).toEqual({ ready: true, contentFromX: -105 })
    expect(stage.dataset.boardGlideDir).toBe('close')
    expect(props.get('--kb-rail-from-x')).toBe('120px')
    expect(props.get('--kb-rail-to-x')).toBe('345px')
    expect(props.get('--kb-rail-from-opacity')).toBe('0.7')
    expect(props.get('--kb-content-from-x')).toBe('-105px')
    expect(props.get('--kb-scroller-from-x')).toBe('-105px')
    expect(props.get('--kb-find-from-x')).toBe('-210px')
    expect(card0.props.get('--kb-card-from-x')).toBe('90px')
    expect(card0.props.get('--kb-card-from-opacity')).toBe('0.85')
    expect(card0.props.get('--kb-card-delay')).toBe('35ms')
    expect(card1.props.get('--kb-card-from-x')).toBe('180px')
    expect(card1.props.get('--kb-card-delay')).toBe('0ms')
    expect(card2.props.get('--kb-card-from-x')).toBe('345px')
    expect(card2.props.get('--kb-card-from-opacity')).toBe('0')

    // Settled close staggers in strict reverse order (bottom card first, top card last).
    prepareFloatingBoardGlideDom({
      stage,
      cards,
      glide: 'close',
      stageWidth: 1200,
      gutterPx: 15,
      railWidth: 330,
      maxColumnWidth: 728,
      interrupted: null,
    })
    expect(card2.props.get('--kb-card-delay')).toBe('0ms')
    expect(card1.props.get('--kb-card-delay')).toBe('35ms')
    expect(card0.props.get('--kb-card-delay')).toBe('70ms')

    clearFloatingBoardGlideDom(stage, cards)
    expect(stage.dataset.boardGlideDir).toBeUndefined()
    expect(stage.dataset.boardGlideReady).toBeUndefined()
    expect(props.size).toBe(0)
    expect(card0.props.size).toBe(0)
  })

  it('animates the floating board with compositor keyframes and prevents grip/trigger overlap in board.css', () => {
    const css = readRenderer('src/features/board/board.css')
    const sessionView = readRenderer('src/features/session/session-view.tsx')

    // Problem 1: compositor keyframes + exemptions
    expect(css).toContain('@keyframes kb-board-rail-open')
    expect(css).toContain('@keyframes kb-board-rail-close')
    expect(css).toContain('@keyframes kb-board-content-open')
    expect(css).toContain('@keyframes kb-board-content-close')
    expect(css).toContain('@keyframes kb-board-scroller-open')
    expect(css).toContain('@keyframes kb-board-scroller-close')
    expect(css).toContain('@keyframes kb-board-find-open')
    expect(css).toContain('@keyframes kb-board-find-close')
    expect(css).toContain(".ks-session-stage[data-board-glide-dir='close'] .kb-floating-rail")
    expect(css).toContain(".ks-session-stage[data-board-overlay='true'] .kb-floating-rail")
    expect(css).toContain('max-height: calc(100% - var(--kb-composer-h, 0px))')
    expect(css).not.toContain('max-height: 50%')
    expect(css).not.toContain('.kb-floating-blur-fade')
    expect(css).toContain('.kb-rail-resizer')
    expect(css).toContain('.kb-sec-inner-fade')
    expect(css).toContain('grid-template-columns: 22px minmax(0, 1fr);')
    expect(css).toContain('.kb-st-row2--hover-trail .kb-st-trailing--hover')
    expect(css).toContain(":root[data-reduce-motion='always']")
    expect(css).toContain('@media (prefers-reduced-motion: reduce)')
    expect(css).toContain('@container ks-stage (inline-size < 720px)')
    expect(sessionView).toContain('--kb-composer-h')

    // TooltipTrigger overwrites data-slot="message-scroller-button" on JumpToLatest (.ks-jump).
    expect(css).toContain('.ks-jump')
    expect(css).toContain('.ks-sent-back')
    expect(css).toContain('.ks-older-loading')
    expect(css).toContain('.ks-drop-overlay')
    expect(sessionView).toContain('.ks-jump')

    // Problem 2: no negative left margin on .kb-sec-trigger that overlaps .kb-sec-grip
    const triggerRule = css.match(/\.kb-sec-trigger\s*\{[^}]*\}/)?.[0] ?? ''
    expect(triggerRule).not.toContain('margin-left: -5px')
  })

  it('allocates narrow overlay section heights via water-filling without shrinking short cards', () => {
    // 总高度未超出预算时，所有卡片按自然高度完整展开
    expect(computeOverlaySectionMaxHeights(540, [96, 330])).toEqual([null, null])

    // 一短一长超出预算：短卡片（96px）保持原高，仅长卡片精准收缩至剩余预算
    expect(computeOverlaySectionMaxHeights(530, [96, 540])).toEqual([null, 434])

    // 一短两长超出预算：短卡片保持原高，两张长卡片平分剩余预算
    expect(computeOverlaySectionMaxHeights(530, [96, 300, 400])).toEqual([null, 217, 217])

    // 极端矮屏下保底最小高度（128px），且低于最小高度的短卡片仍不被错误限制
    expect(computeOverlaySectionMaxHeights(260, [96, 400, 400, 400])).toEqual([
      null,
      OVERLAY_MIN_SECTION_HEIGHT_PX,
      OVERLAY_MIN_SECTION_HEIGHT_PX,
      OVERLAY_MIN_SECTION_HEIGHT_PX,
    ])

    // 空列表或无效预算直接返回全 null
    expect(computeOverlaySectionMaxHeights(0, [200, 300])).toEqual([null, null])
    expect(computeOverlaySectionMaxHeights(500, [])).toEqual([])
  })
})
