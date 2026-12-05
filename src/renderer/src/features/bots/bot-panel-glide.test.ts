import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  finishBotPanelGlideState,
  initialBotPanelGlideState,
  nextBotPanelGlideState,
  SIDE_PANEL_GLIDE_MS,
} from './bot-panel-glide'

describe('bot-panel-glide state transitions', () => {
  it('shares the exact glide duration with the session side panel', () => {
    expect(SIDE_PANEL_GLIDE_MS).toBe(420)
  })

  it('glides split and overlay panels open and closed, holding the panel mounted until close finishes', () => {
    // 初始展开态静止，不触发入场动效。
    const s0 = initialBotPanelGlideState('bot-1', 'split', false)
    expect(s0).toEqual({ heldMode: 'split', botId: 'bot-1', suppressed: false, glide: null })

    // 点击收起：保持 split 挂载并进入 close 滑移。
    const closing = nextBotPanelGlideState(s0, {
      botId: 'bot-1',
      mode: null,
      suppressed: false,
      reducedMotion: false,
    })
    expect(closing).toEqual({
      heldMode: 'split',
      botId: 'bot-1',
      suppressed: false,
      glide: 'close',
    })

    // 定时结束后卸载面板。
    const closed = finishBotPanelGlideState(closing)
    expect(closed).toEqual({ heldMode: null, botId: 'bot-1', suppressed: false, glide: null })

    // 再次点击展开：进入 open 滑移并在结束后归于静止。
    const opening = nextBotPanelGlideState(closed, {
      botId: 'bot-1',
      mode: 'split',
      suppressed: false,
      reducedMotion: false,
    })
    expect(opening).toEqual({ heldMode: 'split', botId: 'bot-1', suppressed: false, glide: 'open' })
    expect(finishBotPanelGlideState(opening)).toEqual({
      heldMode: 'split',
      botId: 'bot-1',
      suppressed: false,
      glide: null,
    })

    // 窄屏 overlay 模式同样平滑滑入与滑出。
    const ov0 = initialBotPanelGlideState('bot-1', null, false)
    const ovOpen = nextBotPanelGlideState(ov0, {
      botId: 'bot-1',
      mode: 'overlay',
      suppressed: false,
      reducedMotion: false,
    })
    expect(ovOpen).toEqual({
      heldMode: 'overlay',
      botId: 'bot-1',
      suppressed: false,
      glide: 'open',
    })
    const ovClose = nextBotPanelGlideState(finishBotPanelGlideState(ovOpen), {
      botId: 'bot-1',
      mode: null,
      suppressed: false,
      reducedMotion: false,
    })
    expect(ovClose).toEqual({
      heldMode: 'overlay',
      botId: 'bot-1',
      suppressed: false,
      glide: 'close',
    })
    expect(finishBotPanelGlideState(ovClose).heldMode).toBeNull()
  })

  it('reverses smoothly when interrupted mid-glide', () => {
    const open = initialBotPanelGlideState('bot-1', 'split', false)
    const closing = nextBotPanelGlideState(open, {
      botId: 'bot-1',
      mode: null,
      suppressed: false,
      reducedMotion: false,
    })
    expect(closing.glide).toBe('close')

    // 收起中途再次点击展开，直接反转为 open。
    const reopened = nextBotPanelGlideState(closing, {
      botId: 'bot-1',
      mode: 'split',
      suppressed: false,
      reducedMotion: false,
    })
    expect(reopened).toEqual({
      heldMode: 'split',
      botId: 'bot-1',
      suppressed: false,
      glide: 'open',
    })

    // 展开中途再次点击收起，直接反转为 close。
    const reclosed = nextBotPanelGlideState(reopened, {
      botId: 'bot-1',
      mode: null,
      suppressed: false,
      reducedMotion: false,
    })
    expect(reclosed).toEqual({
      heldMode: 'split',
      botId: 'bot-1',
      suppressed: false,
      glide: 'close',
    })
  })

  it('snaps immediately on bot switch, breakpoint switch, suppression transitions, and reduced motion', () => {
    const open = initialBotPanelGlideState('bot-1', 'split', false)

    // 切换 Bot 直接落位。
    expect(
      nextBotPanelGlideState(open, {
        botId: 'bot-2',
        mode: null,
        suppressed: false,
        reducedMotion: false,
      }),
    ).toEqual({ heldMode: null, botId: 'bot-2', suppressed: false, glide: null })

    // 跨窄屏断点（split <-> overlay）直接落位。
    expect(
      nextBotPanelGlideState(open, {
        botId: 'bot-1',
        mode: 'overlay',
        suppressed: false,
        reducedMotion: false,
      }),
    ).toEqual({ heldMode: 'overlay', botId: 'bot-1', suppressed: false, glide: null })

    // 进出设置页 / 工作记录 / 外层侧边栏让位态直接落位，避免双层动画叠加。
    const suppressed = nextBotPanelGlideState(open, {
      botId: 'bot-1',
      mode: null,
      suppressed: true,
      reducedMotion: false,
    })
    expect(suppressed).toEqual({ heldMode: null, botId: 'bot-1', suppressed: true, glide: null })
    const restored = nextBotPanelGlideState(suppressed, {
      botId: 'bot-1',
      mode: 'split',
      suppressed: false,
      reducedMotion: false,
    })
    expect(restored).toEqual({ heldMode: 'split', botId: 'bot-1', suppressed: false, glide: null })

    // 减弱动态效果下直接落位，不保留关闭中的面板。
    expect(
      nextBotPanelGlideState(open, {
        botId: 'bot-1',
        mode: null,
        suppressed: false,
        reducedMotion: true,
      }),
    ).toEqual({ heldMode: null, botId: 'bot-1', suppressed: false, glide: null })
  })

  it('keeps bot-pages.css glide rules compositor-only with reduced-motion guards', () => {
    const css = readFileSync(join(import.meta.dirname, 'bot-pages.css'), 'utf8')
    expect(css).not.toMatch(/\.kbw-page\[data-glide\][^{]*\{[^}]*(?:width|flex-grow)\s+420ms/)
    expect(css).toContain('.kbw-page > *')
    expect(css).toContain('--kp-glide-w: inherit;')
    expect(css).toContain('animation: kp-glide-open-wing 420ms var(--ease) both;')
    expect(css).toContain('animation: kp-glide-open-panel 420ms var(--ease) both;')
    expect(css).toContain('animation: kp-glide-close-content 420ms var(--ease) both;')
    expect(css).toContain('animation: kp-glide-close-panel 420ms var(--ease) both;')
    expect(css).toContain('kp-glide-overlay-in 260ms var(--ease) both')
    expect(css).toContain('kp-glide-overlay-out 260ms var(--ease) both')
    expect(css).toContain(":root[data-reduce-motion='always']")
  })
})
