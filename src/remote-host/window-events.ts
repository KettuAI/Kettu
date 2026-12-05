// 远端主机事件直连分发器：将高频实时事件（session.patches、terminal.data、git/files 变化等）
// 直接经由 MessagePort 发往各渲染窗口，避免经主进程事件循环二次拷贝转发；
// 主进程独占事件只送主进程，主进程需要的轻量元数据双路投递且主进程侧不再二次扇出。

import type { HostEvent } from '@shared/agent-host'
import type { FromHosts, HostSessionMessage } from '@shared/host-sessions'
import { PatchPacer } from '@shared/patch-pacer'
import type { PortChannel } from '@shared/port-channel'

/** 主进程独占事件：仅主进程处理，严禁下发给渲染窗口。 */
const MAIN_ONLY_EVENTS = new Set([
  'attention',
  'browser.call',
  'browser.originDecided',
  'browser.turnEnded',
  'browser.askAnswered',
  'artifacts.runtime',
])

/** 主进程自身需要消费的轻量元数据事件（同时直发窗口，主进程不再转发）。 */
const MAIN_METADATA_EVENTS = new Set([
  'session.summary',
  'session.removed',
  'agent.status',
  'agent.removed',
  'agent.options',
  'task.changed',
  'task.removed',
  'artifacts.changed',
  'artifacts.version',
])

interface WindowEntry {
  windowId: number
  port: PortChannel<FromHosts>
  /** 按远端 hostId 隔离补丁节流器，保持每台远端主机的 seq 独立连续合并。 */
  pacers: Map<string, PatchPacer>
}

export class DirectWindowEvents {
  private enabled = false
  private readonly windows = new Map<number, WindowEntry>()
  private readonly windowPaces = new Map<number, number>()

  setEnabled(enabled: boolean): void {
    this.enabled = enabled
  }

  get isEnabled(): boolean {
    return this.enabled
  }

  /** 注册一个渲染窗口的直连事件端口；同一 windowId 重连时关闭并替换旧端口。 */
  connectWindow(windowId: number, port: PortChannel<FromHosts>): void {
    if (!Number.isSafeInteger(windowId) || windowId <= 0) {
      port.close()
      return
    }
    const existing = this.windows.get(windowId)
    if (existing) {
      this.disposeEntry(existing)
      existing.port.close()
    }
    const entry: WindowEntry = { windowId, port, pacers: new Map() }
    this.windows.set(windowId, entry)
    // 该端口仅用于 remote-host -> renderer 单向事件直推；启动端口并监听关闭以释放资源。
    port.onMessage(() => {})
    port.onClose(() => {
      if (this.windows.get(windowId) !== entry) return
      this.windows.delete(windowId)
      this.disposeEntry(entry)
    })
  }

  /** 设置单个窗口的远端补丁节拍；置 0 时立即冲刷该窗口在所有远端主机上积压的补丁。 */
  setWindowPace(windowId: number, paceMs: number): void {
    if (!Number.isSafeInteger(windowId) || windowId <= 0) return
    const next = Number.isFinite(paceMs) && paceMs > 0 ? Math.round(paceMs) : 0
    if (next === 0) this.windowPaces.delete(windowId)
    else this.windowPaces.set(windowId, next)
    const entry = this.windows.get(windowId)
    if (!entry) return
    for (const pacer of entry.pacers.values()) {
      pacer.setPace(next)
    }
  }

  /** 远端主机断开时清理各窗口对应 hostId 的补丁节流器。 */
  hostClosed(hostId: string): void {
    for (const entry of this.windows.values()) {
      const pacer = entry.pacers.get(hostId)
      if (!pacer) continue
      pacer.dispose()
      entry.pacers.delete(hostId)
    }
  }

  /** 进程退出时关闭并清理全部窗口直连端口。 */
  closeAll(): void {
    for (const entry of [...this.windows.values()]) {
      this.windows.delete(entry.windowId)
      this.disposeEntry(entry)
      entry.port.close()
    }
    this.windowPaces.clear()
  }

  /**
   * 路由来自某台远端主机的一条消息：
   * - 未启用直连模式时原样走 `toMain`（兼容 headless daemon 与既有单元测试）；
   * - 启用直连模式后，高频事件直接送往各窗口直连端口，不再经过主进程。
   */
  dispatch(hostId: string, data: unknown, toMain: (message: unknown) => void): void {
    if (!this.enabled || typeof data !== 'object' || data === null) {
      toMain(data)
      return
    }
    const message = data as Record<string, unknown>
    const type = message.type
    if (type === 'response' || type === 'error') {
      toMain(data)
      return
    }
    if (type === 'resync') {
      toMain(data)
      this.sendMessageToWindows(hostId, data as HostSessionMessage)
      return
    }
    if (type === 'terminals.restarted' && Array.isArray(message.ids)) {
      this.sendMessageToWindows(hostId, data as HostSessionMessage)
      return
    }
    if (type === 'event') {
      const event = message.event as { type?: unknown } | undefined
      const eventType = typeof event?.type === 'string' ? event.type : null
      if (!eventType) {
        toMain(data)
        return
      }
      if (MAIN_ONLY_EVENTS.has(eventType)) {
        toMain(data)
        return
      }
      if (MAIN_METADATA_EVENTS.has(eventType)) {
        toMain(data)
      }
      this.sendEventToWindows(hostId, event as HostEvent, data as HostSessionMessage)
      return
    }
    toMain(data)
  }

  private sendMessageToWindows(hostId: string, message: HostSessionMessage): void {
    for (const entry of this.windows.values()) {
      this.post(entry, { kind: 'message', hostId, message })
    }
  }

  private sendEventToWindows(
    hostId: string,
    event: HostEvent,
    rawMessage: HostSessionMessage,
  ): void {
    const isPatchOrRemove = event.type === 'session.patches' || event.type === 'session.removed'
    for (const entry of this.windows.values()) {
      if (isPatchOrRemove) {
        const pace = this.windowPaces.get(entry.windowId) ?? 0
        const existing = entry.pacers.get(hostId)
        if (existing || pace > 0) {
          const pacer = existing ?? this.createPacer(entry, hostId, pace)
          pacer.enqueue(event)
          continue
        }
      }
      this.post(entry, { kind: 'message', hostId, message: rawMessage })
    }
  }

  private createPacer(entry: WindowEntry, hostId: string, paceMs: number): PatchPacer {
    const pacer = new PatchPacer((event) => {
      this.post(entry, { kind: 'message', hostId, message: { type: 'event', event } })
    })
    if (paceMs > 0) pacer.setPace(paceMs)
    entry.pacers.set(hostId, pacer)
    return pacer
  }

  private post(entry: WindowEntry, message: FromHosts): void {
    try {
      entry.port.send(message)
    } catch {
      // 窗口端口关闭竞争期间静默忽略，随后 onClose 会清理映射。
    }
  }

  private disposeEntry(entry: WindowEntry): void {
    for (const pacer of entry.pacers.values()) pacer.dispose()
    entry.pacers.clear()
  }
}
