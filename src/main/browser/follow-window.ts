// Keeps the built-in browser's pages through the opening and closing of the app's windows.

import type { BrowserWindow } from 'electron'
import { tabWindows } from '../tab-windows'
import { appWindows, isOwnWindow, isTabWindow, mainWindows } from '../window'
import type { BrowserViews } from './views'

interface FollowWindowDeps {
  views: Pick<
    BrowserViews,
    'attachWindow' | 'setHtmlFullscreen' | 'parkDrivingViews' | 'closeAll' | 'detachWindow'
  >
  quit: { readonly quitting: boolean; readonly staysInBackground: boolean }
}

/**
 * Follows one of the app's windows. Called after the quit flow watches it, whose answer to a close
 * decides whether the pages have to go somewhere else.
 */
export function followBrowserWindow(
  window: BrowserWindow,
  { views, quit }: FollowWindowDeps,
): void {
  // 真实主窗口打开后，将后台隐藏宿主窗口中存活的内置浏览器视图平滑迁回可见窗口；会话和标签的独立窗口只在自己显示时取走自己的页面。
  if (!isOwnWindow(window)) views.attachWindow(window)
  // 主窗口进入/退出 HTML 全屏（如视频全屏）时暂隐并无损恢复内置浏览器视图，防止原生子视图压盖全屏内容。
  window.on('enter-html-full-screen', () => views.setHtmlFullscreen(window, true))
  window.on('leave-html-full-screen', () => views.setHtmlFullscreen(window, false))
  // 若最后一个主窗口真实关闭且应用留在后台，则先将活跃 Agent 浏览器迁入隐藏宿主
  window.on('close', (event) => {
    if (event.defaultPrevented || quit.quitting) return
    // A page in a window of its own goes back to its session, whatever becomes of the app.
    if (isTabWindow(window)) return tabWindows.leave(window)
    const others = appWindows().filter((other) => other !== window)
    const staysAlive = process.platform === 'darwin' || quit.staysInBackground || others.length > 0
    const last = mainWindows().every((other) => other === window)
    if (staysAlive && (isOwnWindow(window) || last)) views.parkDrivingViews(window)
  })
}

/** After a window closed: its pages end with it, except those something still uses. */
export function browserWindowClosed(
  window: BrowserWindow,
  { views, quit }: FollowWindowDeps,
): void {
  views.setHtmlFullscreen(window, false)
  if (mainWindows().length > 0) return
  const over = quit.quitting || (process.platform !== 'darwin' && !quit.staysInBackground)
  if (over && appWindows().length === 0) views.closeAll()
  // A tab's own window left its page behind before it closed.
  else if (!isTabWindow(window)) views.detachWindow(window)
}
