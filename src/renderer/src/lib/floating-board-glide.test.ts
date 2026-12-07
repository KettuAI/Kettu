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
  readCssPx,
  readCssTranslateX,
  type FloatingBoardDomElement,
} from '../features/board/floating-board-glide'

function makeDom(): { el: FloatingBoardDomElement; props: Map<string, string> } {
  const props = new Map<string, string>()
  const el: FloatingBoardDomElement = {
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
  return { el, props }
}

describe('悬浮看板滑移状态机', () => {
  it('正常打开与关闭时保持关闭期间挂载，动画结束后干净落位', () => {
    const start = initialFloatingBoardGlideState('s1', false, true, false)
    expect(start).toEqual({
      sessionId: 's1',
      held: false,
      open: false,
      glide: null,
      available: true,
      overlay: false,
    })

    const opening = nextFloatingBoardGlideState(start, {
      sessionId: 's1',
      open: true,
      available: true,
      overlay: false,
      reducedMotion: false,
    })
    expect(opening).toMatchObject({ held: true, open: true, glide: 'open', overlay: false })

    const settledOpen = finishFloatingBoardGlideState(opening)
    expect(settledOpen).toMatchObject({ held: true, open: true, glide: null })

    const closing = nextFloatingBoardGlideState(settledOpen, {
      sessionId: 's1',
      open: false,
      available: true,
      overlay: false,
      reducedMotion: false,
    })
    expect(closing).toMatchObject({ held: true, open: false, glide: 'close' })

    const settledClose = finishFloatingBoardGlideState(closing)
    expect(settledClose).toMatchObject({ held: false, open: false, glide: null })
  })

  it('快速连续开关打断时在双方向上对称反转且最终稳定落位', () => {
    let state = initialFloatingBoardGlideState('s1', false, true, false)

    state = nextFloatingBoardGlideState(state, {
      sessionId: 's1',
      open: true,
      available: true,
      overlay: false,
      reducedMotion: false,
    })
    expect(state).toMatchObject({ held: true, open: true, glide: 'open' })

    state = nextFloatingBoardGlideState(state, {
      sessionId: 's1',
      open: false,
      available: true,
      overlay: false,
      reducedMotion: false,
    })
    expect(state).toMatchObject({ held: true, open: false, glide: 'close' })

    state = nextFloatingBoardGlideState(state, {
      sessionId: 's1',
      open: true,
      available: true,
      overlay: false,
      reducedMotion: false,
    })
    expect(state).toMatchObject({ held: true, open: true, glide: 'open' })

    state = finishFloatingBoardGlideState(state)
    expect(state).toMatchObject({ held: true, open: true, glide: null })
  })

  it('切换会话、进出窄窗叠层模式、停靠切换及减弱动态效果时直接跳过动画', () => {
    const open = initialFloatingBoardGlideState('s1', true, true, false)
    const closing = nextFloatingBoardGlideState(open, {
      sessionId: 's1',
      open: false,
      available: true,
      overlay: false,
      reducedMotion: false,
    })
    expect(closing.glide).toBe('close')

    // 关闭中途跨 720px 阈值进入窄窗叠层模式，直接落位避免几何撕裂。
    const enteredOverlayMidClose = nextFloatingBoardGlideState(closing, {
      sessionId: 's1',
      open: false,
      available: true,
      overlay: true,
      reducedMotion: false,
    })
    expect(enteredOverlayMidClose).toMatchObject({
      held: false,
      open: false,
      glide: null,
      overlay: true,
    })

    // 稳态打开时退出窄窗叠层模式，不触发开合 glide（交由叠层过渡逻辑衔接）。
    const openOverlay = initialFloatingBoardGlideState('s1', true, true, true)
    const leftOverlay = nextFloatingBoardGlideState(openOverlay, {
      sessionId: 's1',
      open: true,
      available: true,
      overlay: false,
      reducedMotion: false,
    })
    expect(leftOverlay).toMatchObject({ held: true, open: true, glide: null, overlay: false })

    // 切至停靠或手机模式（available -> false）时直接落位。
    const docked = nextFloatingBoardGlideState(leftOverlay, {
      sessionId: 's1',
      open: false,
      available: false,
      overlay: false,
      reducedMotion: false,
    })
    expect(docked).toMatchObject({ held: false, open: false, glide: null, available: false })

    // 切回悬浮模式时直接恢复打开态，不重复播入场动画。
    const backFloating = nextFloatingBoardGlideState(docked, {
      sessionId: 's1',
      open: true,
      available: true,
      overlay: false,
      reducedMotion: false,
    })
    expect(backFloating).toMatchObject({ held: true, open: true, glide: null, available: true })

    // 切换会话直接落位。
    const switched = nextFloatingBoardGlideState(backFloating, {
      sessionId: 's2',
      open: false,
      available: true,
      overlay: false,
      reducedMotion: false,
    })
    expect(switched).toMatchObject({ sessionId: 's2', held: false, open: false, glide: null })

    // 开启减弱动态效果时跳过打开与关闭动画。
    const reducedOpen = nextFloatingBoardGlideState(switched, {
      sessionId: 's2',
      open: true,
      available: true,
      overlay: false,
      reducedMotion: true,
    })
    expect(reducedOpen).toMatchObject({ held: true, open: true, glide: null })

    const reducedClose = nextFloatingBoardGlideState(reducedOpen, {
      sessionId: 's2',
      open: false,
      available: true,
      overlay: false,
      reducedMotion: true,
    })
    expect(reducedClose).toMatchObject({ held: false, open: false, glide: null })
  })
})

describe('computeFloatingBoardMetrics 列宽与位移计算', () => {
  it('宽屏场景（openRoom >= maxColumnWidth）仅做居中平移，列宽不变', () => {
    const m = computeFloatingBoardMetrics({
      stageWidth: 1600,
      gutterPx: 0,
      railWidth: 352,
      maxColumnWidth: 728,
      overlay: false,
    })
    expect(m.closedColumnWidth).toBe(728)
    expect(m.openColumnWidth).toBe(728)
    expect(m.widthDelta).toBe(0)
    expect(m.resizesContent).toBe(false)
    expect(m.contentShift).toBe(176)
    expect(m.scrollerShift).toBe(176)
    expect(m.findShift).toBe(352)
  })

  it('默认窗口 + 标准列宽（closedRoom > maxColumnWidth > openRoom）同时计算居中位移与列宽收缩', () => {
    // 1280px 主窗展开侧栏后 stageWidth ≈ 990px，默认 railWidth ≈ 297px，标准列宽 728px
    const m = computeFloatingBoardMetrics({
      stageWidth: 990,
      gutterPx: 0,
      railWidth: 297,
      maxColumnWidth: 728,
      overlay: false,
    })
    expect(m.closedColumnWidth).toBe(728)
    expect(m.openColumnWidth).toBe(629)
    expect(m.widthDelta).toBe(99)
    expect(m.contentShift).toBe(99)
    expect(m.resizesContent).toBe(true)
  })

  it('宽栏模式 / 拖宽对话列 / 分屏（contentShift === 0）识别纯列宽收缩与扩张', () => {
    // 宽栏预设 1088px，在 stageWidth = 990px 下 leftClosed 与 leftOpen 均钳位为 0
    const m = computeFloatingBoardMetrics({
      stageWidth: 990,
      gutterPx: 0,
      railWidth: 297,
      maxColumnWidth: 1088,
      overlay: false,
    })
    expect(m.contentShift).toBe(0)
    expect(m.closedColumnWidth).toBe(926)
    expect(m.openColumnWidth).toBe(629)
    expect(m.widthDelta).toBe(297)
    expect(m.resizesContent).toBe(true)
  })

  it('用户自定义拖拽宽度（如 480px）准确参与列宽变化与行程计算', () => {
    const m = computeFloatingBoardMetrics({
      stageWidth: 1200,
      gutterPx: 12,
      railWidth: 480,
      maxColumnWidth: 728,
      overlay: false,
    })
    expect(m.railWidth).toBe(480)
    expect(m.railTravel).toBe(492)
    expect(m.closedColumnWidth).toBe(728)
    expect(m.openColumnWidth).toBe(644)
    expect(m.widthDelta).toBe(84)
    expect(m.resizesContent).toBe(true)
  })

  it('窄窗叠层模式不挤压对话侧，位移与列宽变化均为 0', () => {
    const m = computeFloatingBoardMetrics({
      stageWidth: 680,
      gutterPx: 0,
      railWidth: 280,
      maxColumnWidth: 728,
      overlay: true,
    })
    expect(m.resizesContent).toBe(false)
    expect(m.contentShift).toBe(0)
    expect(m.widthDelta).toBe(0)
    expect(m.scrollerShift).toBe(0)
    expect(m.findShift).toBe(0)
    expect(m.railTravel).toBe(280)
  })
})

describe('prepareFloatingBoardGlideDom 与 clearFloatingBoardGlideDom', () => {
  it('宽屏纯位移场景进入 shift 模式且不写入留白过渡变量', () => {
    const stage = makeDom()
    const cardA = makeDom()
    const cardB = makeDom()

    const prepared = prepareFloatingBoardGlideDom({
      stage: stage.el,
      cards: [cardA.el, cardB.el],
      glide: 'open',
      stageWidth: 1600,
      gutterPx: 0,
      railWidth: 352,
      maxColumnWidth: 728,
      overlay: false,
      interrupted: null,
    })

    expect(prepared).toEqual({
      ready: true,
      mode: 'shift',
      contentFromX: 176,
      padFrom: 0,
      padTo: 0,
    })
    expect(stage.el.dataset.boardGlideMode).toBe('shift')
    expect(stage.el.dataset.boardGlideDir).toBe('open')
    expect(stage.el.dataset.boardGlideReady).toBe('true')
    expect(stage.props.get('--kb-content-from-x')).toBe('176px')
    expect(stage.props.has('--kb-pad-from')).toBe(false)
    expect(stage.props.has('--kb-pad-to')).toBe(false)
    expect(cardA.props.get('--kb-card-delay')).toBe('0ms')
    expect(cardB.props.get('--kb-card-delay')).toBe('35ms')
  })

  it('宽栏与默认窗口场景进入 space 模式，关闭期间完整保留自定义拖拽宽度', () => {
    const stage = makeDom()
    const cardTop = makeDom()
    const cardBottom = makeDom()

    const opening = prepareFloatingBoardGlideDom({
      stage: stage.el,
      cards: [cardTop.el, cardBottom.el],
      glide: 'open',
      stageWidth: 1100,
      gutterPx: 0,
      railWidth: 480,
      maxColumnWidth: 1088,
      overlay: false,
      interrupted: null,
    })

    expect(opening).toEqual({
      ready: true,
      mode: 'space',
      contentFromX: 0,
      padFrom: 0,
      padTo: 480,
    })
    expect(stage.el.dataset.boardGlideMode).toBe('space')
    expect(stage.props.get('--kb-pad-from')).toBe('0px')
    expect(stage.props.get('--kb-pad-to')).toBe('480px')
    expect(stage.props.get('--kb-content-from-x')).toBe('0px')
    expect(stage.props.get('--kb-scroller-from-x')).toBe('240px')
    expect(stage.props.get('--kb-find-from-x')).toBe('480px')

    // 关闭时应从自定义拖拽宽 480px 平滑展开到 0px，且卡片自下而上交错退场。
    const closing = prepareFloatingBoardGlideDom({
      stage: stage.el,
      cards: [cardTop.el, cardBottom.el],
      glide: 'close',
      stageWidth: 1100,
      gutterPx: 0,
      railWidth: 480,
      maxColumnWidth: 1088,
      overlay: false,
      interrupted: null,
    })

    expect(closing).toEqual({
      ready: true,
      mode: 'space',
      contentFromX: 0,
      padFrom: 480,
      padTo: 0,
    })
    expect(stage.props.get('--kb-pad-from')).toBe('480px')
    expect(stage.props.get('--kb-pad-to')).toBe('0px')
    expect(stage.props.get('--kb-rail-to-x')).toBe('480px')
    expect(stage.props.get('--kb-scroller-from-x')).toBe('-240px')
    expect(stage.props.get('--kb-find-from-x')).toBe('-480px')
    expect(cardBottom.props.get('--kb-card-delay')).toBe('0ms')
    expect(cardTop.props.get('--kb-card-delay')).toBe('35ms')
  })

  it('space 模式下快速连点打断从当前实时留白无缝反向接续，且支持缺失浮层节点推算', () => {
    const stage = makeDom()
    const cardA = makeDom()
    const cardB = makeDom()

    // 打开至一半（padRight = 190px）被立即关闭打断
    const closeAfterOpen = prepareFloatingBoardGlideDom({
      stage: stage.el,
      cards: [cardA.el, cardB.el],
      glide: 'close',
      stageWidth: 990,
      gutterPx: 0,
      railWidth: 300,
      maxColumnWidth: 1088,
      overlay: false,
      interrupted: {
        direction: 'open',
        mode: 'space',
        padRight: 190,
        railTx: 110,
        railOpacity: 0.7,
        cards: [
          { tx: 90, opacity: 0.85 },
          { tx: 140, opacity: 0.5 },
        ],
        contentTx: 0,
        scrollerTx: null,
        findTx: null,
      },
    })

    expect(closeAfterOpen).toMatchObject({
      ready: true,
      mode: 'space',
      padFrom: 190,
      padTo: 0,
    })
    expect(stage.props.get('--kb-pad-from')).toBe('190px')
    expect(stage.props.get('--kb-pad-to')).toBe('0px')
    expect(stage.props.get('--kb-scroller-from-x')).toBe('-95px')
    expect(stage.props.get('--kb-find-from-x')).toBe('-190px')
    expect(cardA.props.get('--kb-card-from-x')).toBe('90px')
    expect(cardB.props.get('--kb-card-from-x')).toBe('140px')

    // 关闭至 padRight = 80px 时再次快速点开，应从 80px 接续收缩至 300px
    const openAfterClose = prepareFloatingBoardGlideDom({
      stage: stage.el,
      cards: [cardA.el, cardB.el],
      glide: 'open',
      stageWidth: 990,
      gutterPx: 0,
      railWidth: 300,
      maxColumnWidth: 1088,
      overlay: false,
      interrupted: {
        direction: 'close',
        mode: 'space',
        padRight: 80,
        railTx: 220,
        railOpacity: 0.3,
        cards: [
          { tx: 200, opacity: 0.4 },
          { tx: 250, opacity: 0.2 },
        ],
        contentTx: 0,
        scrollerTx: -40,
        findTx: -80,
      },
    })

    expect(openAfterClose).toMatchObject({
      ready: true,
      mode: 'space',
      padFrom: 80,
      padTo: 300,
    })
    expect(stage.props.get('--kb-pad-from')).toBe('80px')
    expect(stage.props.get('--kb-pad-to')).toBe('300px')
    expect(stage.props.get('--kb-scroller-from-x')).toBe('110px')
    expect(stage.props.get('--kb-find-from-x')).toBe('220px')

    // 清理后不残留任何临时属性或 CSS 变量
    clearFloatingBoardGlideDom(stage.el, [cardA.el, cardB.el])
    expect(stage.el.dataset).toEqual({})
    expect(stage.props.size).toBe(0)
    expect(cardA.props.size).toBe(0)
    expect(cardB.props.size).toBe(0)
  })

  it('同方向意外重入时从当前进度继续滑行，不会闪回起点重播', () => {
    const stage = makeDom()
    const prepared = prepareFloatingBoardGlideDom({
      stage: stage.el,
      glide: 'open',
      stageWidth: 990,
      gutterPx: 0,
      railWidth: 300,
      maxColumnWidth: 1088,
      overlay: false,
      interrupted: {
        direction: 'open',
        mode: 'space',
        padRight: 210,
        railTx: 90,
        railOpacity: 0.8,
        cards: [],
        contentTx: 0,
        scrollerTx: 45,
        findTx: 90,
      },
    })
    expect(prepared).toMatchObject({ ready: true, mode: 'space', padFrom: 210, padTo: 300 })
    expect(stage.props.get('--kb-rail-from-x')).toBe('90px')
    expect(stage.props.get('--kb-pad-from')).toBe('210px')
  })

  it('舞台宽度无效时直接清理并返回未就绪', () => {
    const stage = makeDom()
    stage.el.dataset.boardGlideReady = 'true'
    stage.props.set('--kb-pad-from', '200px')

    const prepared = prepareFloatingBoardGlideDom({
      stage: stage.el,
      glide: 'open',
      stageWidth: 0,
      gutterPx: 0,
      railWidth: 300,
      maxColumnWidth: 728,
      overlay: false,
      interrupted: null,
    })
    expect(prepared.ready).toBe(false)
    expect(stage.el.dataset).toEqual({})
    expect(stage.props.size).toBe(0)
  })
})

describe('CSS 读取与辅助计算函数', () => {
  it('正确解析像素、平移、透明度与交错步长', () => {
    expect(readCssPx('240.5px')).toBe(240.5)
    expect(readCssPx('0px')).toBe(0)
    expect(readCssPx('-10px', 12)).toBe(12)
    expect(readCssPx('auto', 8)).toBe(8)
    expect(readCssTranslateX('matrix(1, 0, 0, 1, -120, 0)')).toBe(-120)
    expect(readCssTranslateX('48px 0px')).toBe(48)
    expect(readCssTranslateX('none')).toBe(0)
    expect(readCssOpacity('0.65', 1)).toBe(0.65)
    expect(readCssOpacity('1.5', 0)).toBe(1)
    expect(readCssOpacity('', 0.4)).toBe(0.4)

    const manyCardsStep = cardStaggerStepMs(10)
    expect(manyCardsStep * 9 + FLOATING_CARD_GLIDE_MS).toBeLessThanOrEqual(FLOATING_BOARD_GLIDE_MS)
  })

  it('窄窗叠层水填充高度分配保留短卡原高并仅限高溢出长卡', () => {
    expect(computeOverlaySectionMaxHeights(500, [120, 180])).toEqual([null, null])
    expect(computeOverlaySectionMaxHeights(400, [100, 380])).toEqual([null, 300])
    expect(computeOverlaySectionMaxHeights(150, [200, 200])).toEqual([
      OVERLAY_MIN_SECTION_HEIGHT_PX,
      OVERLAY_MIN_SECTION_HEIGHT_PX,
    ])
  })
})
