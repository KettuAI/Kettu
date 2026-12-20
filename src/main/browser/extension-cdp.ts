// CdpTarget implementation backed by the Kettu MV3 browser extension (chrome.debugger over Native Messaging).

import { normalizeReportedTargetId, type ExtensionConnection } from './extension-server'
import type { CdpMessageListener, CdpTarget } from './transport'

export class ExtensionCdpTarget implements CdpTarget {
  readonly id: string
  readonly tabId: number
  private readonly conn: ExtensionConnection
  private url: string
  private title: string
  private cdpTargetId: string | null
  private attached = false
  private attachedOnce = false
  private destroyed = false
  private readonly listeners = new Set<CdpMessageListener>()

  constructor(
    conn: ExtensionConnection,
    tabId: number,
    initial: { url: string; title: string; cdpTargetId?: string | null },
  ) {
    this.conn = conn
    this.tabId = tabId
    this.id = formatExtensionTabId(conn.instanceId, tabId)
    this.url = initial.url
    this.title = initial.title
    this.cdpTargetId = normalizeReportedTargetId(initial.cdpTargetId) ?? null
  }

  get instanceId(): string {
    return this.conn.instanceId
  }

  isDestroyed(): boolean {
    return this.destroyed || !this.conn.alive
  }

  isCrashed(): boolean {
    return false
  }

  isAttached(): boolean {
    return this.attached && !this.isDestroyed()
  }

  hasBeenAttached(): boolean {
    return this.attachedOnce
  }

  async ensureAttached(): Promise<void> {
    if (this.isDestroyed()) throw new Error('Extension tab is no longer available')
    if (this.attached) return
    const res = await this.conn.request<{ attached?: boolean; targetId?: string }>('cdp.attach', {
      tabId: this.tabId,
    })
    this.attached = true
    this.attachedOnce = true
    const reported = normalizeReportedTargetId(res?.targetId)
    if (reported) this.cdpTargetId = reported
  }

  getCdpTargetId(): string | null {
    return this.cdpTargetId
  }

  async detach(): Promise<void> {
    if (!this.attached) return
    this.attached = false
    if (this.conn.alive) {
      await this.conn.request('cdp.detach', { tabId: this.tabId }).catch(() => {})
    }
  }

  markDetached(): void {
    this.attached = false
  }

  markDestroyed(): void {
    this.destroyed = true
    this.attached = false
    this.listeners.clear()
  }

  updateMeta(meta: { url?: string; title?: string; cdpTargetId?: string | null }): void {
    if (meta.url !== undefined) this.url = meta.url
    if (meta.title !== undefined) this.title = meta.title
    if (meta.cdpTargetId !== undefined) {
      this.cdpTargetId = normalizeReportedTargetId(meta.cdpTargetId) ?? null
    }
  }

  getURL(): string {
    return this.url
  }

  getTitle(): string {
    return this.title
  }

  async sendCommand<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    await this.ensureAttached()
    return this.conn.request<T>('cdp.send', { tabId: this.tabId, method, params })
  }

  onMessage(listener: CdpMessageListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  dispatchEvent(method: string, params: Record<string, unknown>): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(method, params)
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
}

export function formatExtensionTabId(instanceId: string, tabId: number): string {
  return `ext:${instanceId}:${tabId}`
}

export function parseExtensionTabId(id: string): { instanceId: string; tabId: number } | null {
  if (!id.startsWith('ext:')) return null
  const lastColon = id.lastIndexOf(':')
  if (lastColon <= 4) return null
  const instanceId = id.slice(4, lastColon)
  const rawTabId = id.slice(lastColon + 1)
  if (!instanceId || !/^\d+$/.test(rawTabId)) return null
  const tabId = Number(rawTabId)
  return Number.isSafeInteger(tabId) ? { instanceId, tabId } : null
}
