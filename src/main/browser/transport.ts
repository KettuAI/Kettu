// Transport abstraction for driving any Chromium DevTools Protocol (CDP) target, whether an
// Electron WebContents in Kettu's built-in browser or an external desktop browser tab.

import type { WebContents } from 'electron'

export type CdpMessageListener = (method: string, params: Record<string, unknown>) => void

/** Minimal CDP target contract required by `BrowserCdp`. */
export interface CdpTarget {
  getURL(): string
  getTitle(): string
  isDestroyed(): boolean
  isCrashed(): boolean
  sendCommand<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>
  onMessage(listener: CdpMessageListener): () => void
}

/** Either a native Electron `WebContents` or an abstract `CdpTarget`. */
export type CdpTargetLike = WebContents | CdpTarget

const electronTargets = new WeakMap<WebContents, CdpTarget>()

export function isCdpTarget(value: CdpTargetLike): value is CdpTarget {
  return typeof (value as CdpTarget).sendCommand === 'function'
}

/** Adapts an Electron `WebContents` into a `CdpTarget`, caching one wrapper per instance. */
export function electronCdpTarget(contents: WebContents): CdpTarget {
  let target = electronTargets.get(contents)
  if (!target) {
    target = {
      getURL: () => contents.getURL(),
      getTitle: () => contents.getTitle(),
      isDestroyed: () => contents.isDestroyed(),
      isCrashed: () => contents.isCrashed(),
      sendCommand: <T = unknown>(method: string, params?: Record<string, unknown>) =>
        contents.debugger.sendCommand(method, params) as Promise<T>,
      onMessage: (listener) => {
        const handler = (
          _event: Electron.Event,
          method: string,
          params: Record<string, unknown>,
        ): void => {
          listener(method, params)
        }
        contents.debugger.on('message', handler)
        return () => {
          contents.debugger.removeListener?.('message', handler)
        }
      },
    }
    electronTargets.set(contents, target)
  }
  return target
}

/** Normalizes either an Electron `WebContents` or an already-abstract `CdpTarget`. */
export function asCdpTarget(source: CdpTargetLike): CdpTarget {
  return isCdpTarget(source) ? source : electronCdpTarget(source)
}
