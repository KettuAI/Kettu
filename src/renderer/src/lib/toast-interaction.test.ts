import { describe, expect, it } from 'vitest'
import {
  INITIAL_TOAST_INTERACTION,
  deriveToastFlags,
  reduceToastInteraction,
} from './toast-interaction'

describe('toast-interaction', () => {
  it('清空全部存活 Toast 时同步复位 hovered、focused 与 touched，避免后续新 Toast 卡在暂停态', () => {
    let state = INITIAL_TOAST_INTERACTION
    state = reduceToastInteraction(state, { type: 'hover', active: true, liveCount: 1 })
    state = reduceToastInteraction(state, { type: 'focus', active: true, liveCount: 1 })
    state = reduceToastInteraction(state, { type: 'touch', active: true, liveCount: 2 })
    expect(deriveToastFlags(state, { expand: false, tabHidden: false })).toEqual({
      expanded: true,
      paused: true,
    })

    // 模拟点击关闭按钮后 live.length 归零（光标仍在原位置、浏览器未补发 pointerleave）
    const cleared = reduceToastInteraction(state, { type: 'clear' })
    expect(cleared).toEqual(INITIAL_TOAST_INTERACTION)
    expect(deriveToastFlags(cleared, { expand: false, tabHidden: false })).toEqual({
      expanded: false,
      paused: false,
    })

    // 再次 clear 保持引用不变，避免多余重渲染
    expect(reduceToastInteraction(cleared, { type: 'clear' })).toBe(cleared)
  })

  it('无存活 Toast 时忽略激活事件，防止空容器残留交互态', () => {
    const afterHover = reduceToastInteraction(INITIAL_TOAST_INTERACTION, {
      type: 'hover',
      active: true,
      liveCount: 0,
    })
    const afterFocus = reduceToastInteraction(INITIAL_TOAST_INTERACTION, {
      type: 'focus',
      active: true,
      liveCount: 0,
    })
    const afterTouch = reduceToastInteraction(INITIAL_TOAST_INTERACTION, {
      type: 'touch',
      active: true,
      liveCount: 0,
    })

    expect(afterHover).toBe(INITIAL_TOAST_INTERACTION)
    expect(afterFocus).toBe(INITIAL_TOAST_INTERACTION)
    expect(afterTouch).toBe(INITIAL_TOAST_INTERACTION)
  })

  it('悬停、键盘焦点与触屏展开各自独立切换，离开后仅清除对应标记', () => {
    let state = reduceToastInteraction(INITIAL_TOAST_INTERACTION, {
      type: 'hover',
      active: true,
      liveCount: 2,
    })
    state = reduceToastInteraction(state, { type: 'focus', active: true, liveCount: 2 })
    expect(state).toEqual({ hovered: true, focused: true, touched: false })

    state = reduceToastInteraction(state, { type: 'hover', active: false })
    expect(state).toEqual({ hovered: false, focused: true, touched: false })
    expect(deriveToastFlags(state, { expand: false, tabHidden: false })).toEqual({
      expanded: true,
      paused: true,
    })

    state = reduceToastInteraction(state, { type: 'focus', active: false })
    expect(state).toEqual(INITIAL_TOAST_INTERACTION)
    expect(deriveToastFlags(state, { expand: false, tabHidden: false })).toEqual({
      expanded: false,
      paused: false,
    })
  })

  it('expand 仅展开堆叠而不暂停倒计时，tabHidden 仅暂停倒计时而不展开堆叠', () => {
    expect(deriveToastFlags(INITIAL_TOAST_INTERACTION, { expand: true, tabHidden: false })).toEqual(
      {
        expanded: true,
        paused: false,
      },
    )

    expect(deriveToastFlags(INITIAL_TOAST_INTERACTION, { expand: false, tabHidden: true })).toEqual(
      {
        expanded: false,
        paused: true,
      },
    )
  })
})
