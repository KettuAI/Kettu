import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  attachAppVisibilityListeners,
  MAC_APP_DID_HIDE_NOTIFICATION,
  MAC_APP_DID_UNHIDE_NOTIFICATION,
  WindowVisibilityTracker,
  type TrackedWindow,
  type WindowVisibilityCommand,
} from './window-visibility'

interface FakeWindow extends TrackedWindow {
  id: string
  visible: boolean
  minimized: boolean
  destroyed: boolean
  commands: WindowVisibilityCommand[]
}

function createFakeWindow(
  id: string,
  initial: Partial<Pick<FakeWindow, 'visible' | 'minimized' | 'destroyed'>> = {},
): FakeWindow {
  const win: FakeWindow = {
    id,
    visible: initial.visible ?? true,
    minimized: initial.minimized ?? false,
    destroyed: initial.destroyed ?? false,
    commands: [],
    isDestroyed: () => win.destroyed,
    isVisible: () => win.visible,
    isMinimized: () => win.minimized,
  }
  return win
}

function createHarness(options?: { windows?: FakeWindow[]; appHidden?: boolean }) {
  const windows = options?.windows ?? [createFakeWindow('w1')]
  const hiddenOnClose = new WeakSet<FakeWindow>()
  let systemAppHidden = options?.appHidden ?? false
  const onVisibilityChanged = vi.fn()

  const tracker = new WindowVisibilityTracker<FakeWindow>({
    getWindows: () => windows,
    isHiddenOnClose: (win) => hiddenOnClose.has(win),
    isAppHidden: () => systemAppHidden,
    sendCommand: (win, command) => {
      win.commands.push(command)
    },
    onVisibilityChanged,
  })

  return {
    windows,
    hiddenOnClose,
    tracker,
    onVisibilityChanged,
    setSystemAppHidden(value: boolean) {
      systemAppHidden = value
    },
  }
}

describe('WindowVisibilityTracker', () => {
  it('在单窗口 hide/show 与 minimize/restore 时准确同步且不重复抖动', () => {
    const win = createFakeWindow('w1')
    const { tracker } = createHarness({ windows: [win] })

    // 最小化 -> 发送一次 window-hidden，重复触发不重发
    win.minimized = true
    tracker.onWindowMinimize(win)
    tracker.onWindowMinimize(win)
    expect(win.commands).toEqual(['window-hidden'])
    expect(tracker.hasVisibleWindow()).toBe(false)

    // 恢复最小化 -> 发送一次 window-shown，随后再触发 show/focus 不重发
    win.minimized = false
    tracker.onWindowRestore(win)
    tracker.onWindowShow(win)
    tracker.onWindowFocus(win)
    expect(win.commands).toEqual(['window-hidden', 'window-shown'])
    expect(tracker.hasVisibleWindow()).toBe(true)

    // 窗口隐藏 -> 发送一次 window-hidden，再 show 恢复发送一次 window-shown
    win.visible = false
    tracker.onWindowHide(win)
    tracker.onWindowHide(win)
    expect(win.commands).toEqual(['window-hidden', 'window-shown', 'window-hidden'])
    expect(tracker.hasVisibleWindow()).toBe(false)

    win.visible = true
    tracker.onWindowShow(win)
    tracker.onWindowShow(win)
    expect(win.commands).toEqual(['window-hidden', 'window-shown', 'window-hidden', 'window-shown'])
    expect(tracker.hasVisibleWindow()).toBe(true)
  })

  it('窗口同时处于 hide 与 minimize 时必须两者均恢复后才发出 window-shown', () => {
    const win = createFakeWindow('w1')
    const { tracker } = createHarness({ windows: [win] })

    win.minimized = true
    tracker.onWindowMinimize(win)
    win.visible = false
    tracker.onWindowHide(win)
    expect(win.commands).toEqual(['window-hidden'])

    // 仅 restore 但窗口仍隐藏，不得误发 window-shown
    win.minimized = false
    tracker.onWindowRestore(win)
    expect(win.commands).toEqual(['window-hidden'])
    expect(tracker.hasVisibleWindow()).toBe(false)

    // 再 show 恢复可见后才发一次 window-shown
    win.visible = true
    tracker.onWindowShow(win)
    expect(win.commands).toEqual(['window-hidden', 'window-shown'])
    expect(tracker.hasVisibleWindow()).toBe(true)
  })

  it('与红叉/⌘+W hideOnClose（含全屏退出过渡期）完全一致且互不冲突', () => {
    const win = createFakeWindow('w1')
    const { tracker, hiddenOnClose } = createHarness({ windows: [win] })

    // 全屏关闭隐藏：退出全屏前 isVisible 仍为 true，应立即发出一次 window-hidden
    hiddenOnClose.add(win)
    tracker.onWindowHideOnClose(win)
    expect(win.commands).toEqual(['window-hidden'])
    expect(tracker.hasVisibleWindow()).toBe(false)

    // 退出全屏后 window.hide() 触发 hide 事件，不应重复发送
    win.visible = false
    tracker.onWindowHide(win)
    expect(win.commands).toEqual(['window-hidden'])

    // 重新显示：主监听先清除 hiddenOnClose 并同步一次，once('show') 再次进入也不重复发送
    hiddenOnClose.delete(win)
    win.visible = true
    tracker.onWindowShow(win)
    tracker.onWindowShow(win)
    expect(win.commands).toEqual(['window-hidden', 'window-shown'])
    expect(tracker.hasVisibleWindow()).toBe(true)
  })

  it('多窗口场景下单个窗口最小化/隐藏不误判全局无可见主窗口，全隐藏后才置全局不可见', () => {
    const w1 = createFakeWindow('w1')
    const w2 = createFakeWindow('w2')
    const { tracker } = createHarness({ windows: [w1, w2] })

    // 仅 w1 最小化：只通知 w1，w2 保持可见，全局仍有可见主窗口
    w1.minimized = true
    tracker.onWindowMinimize(w1)
    expect(w1.commands).toEqual(['window-hidden'])
    expect(w2.commands).toEqual([])
    expect(tracker.hasVisibleWindow()).toBe(true)

    // w2 随后也隐藏：通知 w2，不向 w1 重发，全局变为无可见主窗口
    w2.visible = false
    tracker.onWindowHide(w2)
    expect(w1.commands).toEqual(['window-hidden'])
    expect(w2.commands).toEqual(['window-hidden'])
    expect(tracker.hasVisibleWindow()).toBe(false)

    // 任意主窗口 w1 恢复：仅通知 w1，w2 仍隐藏，全局恢复有可见主窗口
    w1.minimized = false
    tracker.onWindowRestore(w1)
    expect(w1.commands).toEqual(['window-hidden', 'window-shown'])
    expect(w2.commands).toEqual(['window-hidden'])
    expect(tracker.hasVisibleWindow()).toBe(true)

    // w1 关闭后仅剩隐藏中的 w2：不向已销毁的 w1 发送消息，全局变为无可见主窗口
    w1.destroyed = true
    tracker.onWindowClosed(w1)
    expect(w1.commands).toEqual(['window-hidden', 'window-shown'])
    expect(w2.commands).toEqual(['window-hidden'])
    expect(tracker.hasVisibleWindow()).toBe(false)
  })

  it('macOS ⌘+H 隐藏与恢复在多窗口含最小化窗口时精准下发且普通失焦不误判', () => {
    const w1 = createFakeWindow('w1')
    const w2 = createFakeWindow('w2')
    const { tracker, setSystemAppHidden } = createHarness({ windows: [w1, w2] })

    // 普通切去其他应用（did-resign-active 且 app.isHidden() 为 false）：不应发 window-hidden
    setSystemAppHidden(false)
    tracker.onAppResignActive()
    expect(w1.commands).toEqual([])
    expect(w2.commands).toEqual([])
    expect(tracker.hasVisibleWindow()).toBe(true)

    // w1 先单独最小化
    w1.minimized = true
    tracker.onWindowMinimize(w1)
    expect(w1.commands).toEqual(['window-hidden'])
    expect(w2.commands).toEqual([])
    expect(tracker.hasVisibleWindow()).toBe(true)

    // 按 ⌘+H 隐藏整个应用（同时可能到达 did-resign-active、NSApplicationDidHide、window.hide）
    setSystemAppHidden(true)
    tracker.onAppResignActive()
    tracker.onAppHide()
    tracker.onWindowHide(w2)
    expect(w1.commands).toEqual(['window-hidden'])
    expect(w2.commands).toEqual(['window-hidden'])
    expect(tracker.hasVisibleWindow()).toBe(false)

    // 取消隐藏应用（同时可能到达 NSApplicationDidUnhide、did-become-active、show）
    setSystemAppHidden(false)
    tracker.onAppShow()
    tracker.onAppBecomeActive()
    tracker.onWindowShow(w2)
    // w2 恢复可见，而 w1 仍处于最小化态，绝不能给 w1 误发 window-shown
    expect(w2.commands).toEqual(['window-hidden', 'window-shown'])
    expect(w1.commands).toEqual(['window-hidden'])
    expect(tracker.hasVisibleWindow()).toBe(true)

    // 随后用户还原 w1，才发送 w1 的 window-shown
    w1.minimized = false
    tracker.onWindowRestore(w1)
    expect(w1.commands).toEqual(['window-hidden', 'window-shown'])
  })

  it('应用隐藏后通过单窗口唤醒可自愈清除 appHidden 并同步恢复其余可见窗口', () => {
    const w1 = createFakeWindow('w1')
    const w2 = createFakeWindow('w2')
    const { tracker, setSystemAppHidden } = createHarness({ windows: [w1, w2] })

    setSystemAppHidden(true)
    tracker.onAppHide()
    expect(w1.commands).toEqual(['window-hidden'])
    expect(w2.commands).toEqual(['window-hidden'])

    // 系统已取消隐藏但仅收到 w1 的 show 事件时，应自愈恢复所有可见主窗口
    setSystemAppHidden(false)
    tracker.onWindowShow(w1)
    expect(w1.commands).toEqual(['window-hidden', 'window-shown'])
    expect(w2.commands).toEqual(['window-hidden', 'window-shown'])
    expect(tracker.isAppHidden()).toBe(false)
  })

  it('区分普通启动等待首次显示、静默后台启动与隐藏态崩溃重载', () => {
    const normalWin = createFakeWindow('normal', { visible: false })
    const hiddenStartWin = createFakeWindow('hidden', { visible: false })
    const { tracker } = createHarness({ windows: [normalWin, hiddenStartWin] })

    // 普通启动窗口在 ready-to-show 前 did-finish-load，不应误发 window-hidden
    tracker.registerWindow(normalWin, { awaitingFirstShow: true })
    tracker.onWindowLoaded(normalWin)
    expect(normalWin.commands).toEqual([])

    // ready-to-show 显示后零多余 IPC
    normalWin.visible = true
    tracker.onWindowShow(normalWin)
    expect(normalWin.commands).toEqual([])

    // 静默后台启动窗口 did-finish-load 时立即下发 window-hidden
    tracker.registerWindow(hiddenStartWin, { awaitingFirstShow: false })
    tracker.onWindowLoaded(hiddenStartWin)
    expect(hiddenStartWin.commands).toEqual(['window-hidden'])

    // 后台隐藏态页面崩溃重载完成后，新页面状态重置为 false，应重新补发一次 window-hidden
    tracker.onWindowLoaded(hiddenStartWin)
    expect(hiddenStartWin.commands).toEqual(['window-hidden', 'window-hidden'])
  })
})

describe('attachAppVisibilityListeners', () => {
  it('在 macOS 上完整绑定 app hide/show、active 与 AppKit 本地通知并在清理时注销', () => {
    const win = createFakeWindow('w1')
    let appIsHidden = false
    const appEmitter = new EventEmitter()
    const app = Object.assign(appEmitter, {
      isHidden: () => appIsHidden,
    })

    const localCallbacks = new Map<string, () => void>()
    const subscribed: string[] = []
    const unsubscribed: number[] = []
    let nextId = 10
    const idToEvent = new Map<number, string>()
    const systemPreferences = {
      subscribeLocalNotification: (event: string | null, callback: () => void) => {
        const id = nextId++
        if (event) {
          subscribed.push(event)
          localCallbacks.set(event, callback)
          idToEvent.set(id, event)
        }
        return id
      },
      unsubscribeLocalNotification: (id: number) => {
        unsubscribed.push(id)
        const event = idToEvent.get(id)
        if (event) localCallbacks.delete(event)
      },
    }

    const tracker = new WindowVisibilityTracker<FakeWindow>({
      getWindows: () => [win],
      isHiddenOnClose: () => false,
      isAppHidden: () => appIsHidden,
      sendCommand: (target, command) => target.commands.push(command),
    })

    const dispose = attachAppVisibilityListeners({
      platform: 'darwin',
      app,
      systemPreferences,
      tracker,
    })

    expect(subscribed).toEqual([MAC_APP_DID_HIDE_NOTIFICATION, MAC_APP_DID_UNHIDE_NOTIFICATION])

    // 1. 通过 AppKit NSApplicationDidHideNotification / NSApplicationDidUnhideNotification 触发（如后台「隐藏其他」/「显示全部」）
    appIsHidden = true
    localCallbacks.get(MAC_APP_DID_HIDE_NOTIFICATION)?.()
    expect(win.commands).toEqual(['window-hidden'])

    appIsHidden = false
    localCallbacks.get(MAC_APP_DID_UNHIDE_NOTIFICATION)?.()
    expect(win.commands).toEqual(['window-hidden', 'window-shown'])

    // 2. 通过 app.emit('hide') / app.emit('show') 触发
    appIsHidden = true
    appEmitter.emit('hide')
    expect(win.commands).toEqual(['window-hidden', 'window-shown', 'window-hidden'])

    appIsHidden = false
    appEmitter.emit('show')
    expect(win.commands).toEqual(['window-hidden', 'window-shown', 'window-hidden', 'window-shown'])

    // 3. 通过 did-resign-active（app.isHidden() 为 true）与 did-become-active 触发
    appIsHidden = true
    appEmitter.emit('did-resign-active')
    expect(win.commands).toEqual([
      'window-hidden',
      'window-shown',
      'window-hidden',
      'window-shown',
      'window-hidden',
    ])

    appIsHidden = false
    appEmitter.emit('did-become-active')
    expect(win.commands).toEqual([
      'window-hidden',
      'window-shown',
      'window-hidden',
      'window-shown',
      'window-hidden',
      'window-shown',
    ])

    // 清理后所有监听与本地通知订阅均被移除
    dispose()
    expect(unsubscribed).toEqual([10, 11])
    expect(appEmitter.listenerCount('did-resign-active')).toBe(0)
    expect(appEmitter.listenerCount('did-become-active')).toBe(0)
    expect(appEmitter.listenerCount('hide')).toBe(0)
    expect(appEmitter.listenerCount('show')).toBe(0)
  })

  it('在非 macOS 平台上不挂载 macOS 应用级监听', () => {
    const win = createFakeWindow('w1')
    const appEmitter = new EventEmitter()
    const subscribeLocalNotification = vi.fn(() => 1)
    const tracker = new WindowVisibilityTracker<FakeWindow>({
      getWindows: () => [win],
      isHiddenOnClose: () => false,
      isAppHidden: () => false,
      sendCommand: (target, command) => target.commands.push(command),
    })

    const dispose = attachAppVisibilityListeners({
      platform: 'win32',
      app: appEmitter,
      systemPreferences: { subscribeLocalNotification },
      tracker,
    })

    expect(subscribeLocalNotification).not.toHaveBeenCalled()
    expect(appEmitter.listenerCount('did-resign-active')).toBe(0)
    expect(appEmitter.listenerCount('hide')).toBe(0)
    dispose()
  })
})
