// What a key or a press in one of the built-in browser's pages means to Kettu.

import type { Input } from 'electron'

/**
 * 判断在 Agent 接管页面期间是否应拦截派发到底层网页的鼠标事件。
 * Agent 控制期间全面拦截用户的点击、滚动与悬停输入，防止滚动视口或触发 hover 菜单导致 Agent 点错元素；
 * Agent 自身通过 CDP 注入的输入在 holdsInput 中会因 isInjecting 为 true 而放行。
 */
export function isHeldMouse(type: string): boolean {
  return type.length > 0
}

/** Input event types that represent an explicit user pointer or touch activation of a page. */
export function isUserActivationInput(type: string): boolean {
  return (
    type === 'mouseDown' ||
    type === 'contextMenu' ||
    type === 'touchStart' ||
    type === 'pointerDown' ||
    type === 'gestureTapDown' ||
    type === 'gestureTap'
  )
}

/**
 * The page's own keys: `Mod+[`, `Mod+]`, `Mod+R`, `Mod+T`, `Mod+F`, `Alt+Cmd+I` / `Ctrl+Shift+I`,
 * and outside macOS `Alt+Left` and `Alt+Right` as well, the platform's back and forward in a browser.
 */
export function pageKey(
  input: Input,
  platform: NodeJS.Platform,
): 'back' | 'forward' | 'reload' | 'new-tab' | 'find' | 'devtools' | null {
  if (input.type !== 'keyDown' || input.isAutoRepeat) return null
  const key = input.key.toLowerCase()
  const isKeyI = input.code === 'KeyI' || key === 'i'
  if (platform === 'darwin') {
    if (input.meta && input.alt && !input.control && !input.shift && isKeyI) return 'devtools'
  } else {
    if (input.control && input.shift && !input.alt && !input.meta && isKeyI) return 'devtools'
  }
  if (input.alt) {
    if (platform === 'darwin' || input.control || input.meta || input.shift) return null
    return input.code === 'ArrowLeft' ? 'back' : input.code === 'ArrowRight' ? 'forward' : null
  }
  if (!(platform === 'darwin' ? input.meta : input.control)) return null
  if (input.key === '[') return 'back'
  if (input.key === ']') return 'forward'
  if (key === 't' && !input.shift) return 'new-tab'
  if ((input.code === 'KeyF' || key === 'f') && !input.shift) return 'find'
  return key === 'r' ? 'reload' : null
}
