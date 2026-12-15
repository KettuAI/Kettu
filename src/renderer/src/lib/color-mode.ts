import { syncSwitchingThemeStyles } from '@renderer/lib/conditional-styles'
import { invalidateThemeNoMotion } from '@renderer/lib/theme-no-motion'

export type ColorMode = 'light' | 'dark'

export interface ColorModeTransitionLike {
  ready: Promise<unknown>
  finished: Promise<unknown>
  updateCallbackDone?: Promise<unknown>
}

export interface ColorModeEnv {
  root: { dataset: Record<string, string | undefined> }
  startViewTransition?: (update: () => void) => ColorModeTransitionLike
  requestAnimationFrame: (callback: () => void) => number
  kettu?: {
    platform?: string
    client?: string
    app?: {
      syncColorMode?: (mode: ColorMode) => void
    }
  }
}

let shown: ColorMode | undefined
let switches = 0

function defaultEnv(): ColorModeEnv {
  const kettu =
    typeof window !== 'undefined' ? (window as { kettu?: ColorModeEnv['kettu'] }).kettu : undefined
  return {
    root: document.documentElement,
    startViewTransition:
      typeof document.startViewTransition === 'function'
        ? (update) => document.startViewTransition(update)
        : undefined,
    requestAnimationFrame: (callback) => requestAnimationFrame(callback),
    kettu,
  }
}

function syncDesktopColorMode(env: ColorModeEnv, mode: ColorMode): void {
  // 仅 Windows 桌面端需要同步原生 titleBarOverlay 符号色；macOS、Linux、Web 及托盘面板均无副作用。
  if (env.kettu?.platform !== 'win32' || env.kettu.client === 'web') return
  env.kettu.app?.syncColorMode?.(mode)
}

/** 仅用于单元测试重置模块级主题切换状态。 */
export function resetColorModeForTest(): void {
  shown = undefined
  switches = 0
}

/**
 * Shows `mode` on <html>, every color in the same frame: while it switches, elements' own
 * transitions wait (globals.css), so none lands after the rest. With `fade`, the window
 * cross-fades from the old colors as a view transition.
 */
export function showColorMode(mode: ColorMode, fade: boolean, env?: ColorModeEnv): void {
  if (mode === shown) return
  shown = mode
  const target = env ?? defaultEnv()
  const { root } = target
  const current = ++switches
  let synced = false
  const syncOnce = (): void => {
    if (synced || current !== switches) return
    synced = true
    syncDesktopColorMode(target, mode)
  }
  const syncDomSheet = typeof document !== 'undefined' && root === document.documentElement
  const flip = (): void => {
    if (syncDomSheet) syncSwitchingThemeStyles(true)
    root.dataset.switchingTheme = ''
    root.dataset.theme = mode
    invalidateThemeNoMotion()
  }
  // Only after a frame has drawn the new colors, or releasing them would start the transitions.
  const release = (): void =>
    void target.requestAnimationFrame(() =>
      target.requestAnimationFrame(() => {
        if (current === switches) {
          delete root.dataset.switchingTheme
          if (syncDomSheet) syncSwitchingThemeStyles(false)
        }
      }),
    )
  if (fade && target.startViewTransition) {
    const transition = target.startViewTransition(flip)
    // 在 View Transition 准备就绪（新帧已光栅化、淡入淡出起播）时对齐 Windows titleBarOverlay 符号色；
    // 若窗口隐藏等原因导致过渡被跳过，则在 flip 完成后兜底同步，且旧切换绝不覆盖后续切换。
    void transition.ready.then(syncOnce, () => {
      if (transition.updateCallbackDone) {
        void transition.updateCallbackDone.then(syncOnce, syncOnce)
      } else {
        syncOnce()
      }
    })
    void transition.finished.then(release, release)
  } else {
    flip()
    syncOnce()
    release()
  }
}
