// Regression tests for #12889: DocumentSheet and OpenedFrame must save scroll positions before
// React detaches the scroller from the DOM and skip saving if a detached node reports scrollTop=0.

import { createRef } from 'react'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DOCUMENT_ENTRY } from '@shared/artifact-document-anchors'
import { ARTIFACT_ENTRY } from '@shared/artifact-files'
import { RUNTIME_VERSION } from '@shared/artifact-runtime/page-messages'
import type { CanvasPage } from '@shared/canvas-doc'
import { OpenedFrame, type Opened } from '@renderer/features/artifacts/canvas-parts'
import { DocumentSheet } from '@renderer/features/artifacts/document-sheet'
import type { ShownVersion } from '@renderer/features/artifacts/use-artifact'
import { applyLanguage } from '@renderer/lib/i18n'
import {
  clearArtifactViewerState,
  saveArtifactScroll,
  savedArtifactScroll,
} from '@renderer/stores/artifact-viewer'

const ORIGIN = 'http://127.0.0.1:41234'
const ARTIFACT_URL = `${ORIGIN}/`

const originalKettuDescriptor = Object.getOwnPropertyDescriptor(window, 'kettu')
const originalResizeObserverDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  'ResizeObserver',
)

let selectedListener: ((event: { origin: string; message: unknown }) => void) | null = null

function installSelectedBridge(): void {
  const base = (originalKettuDescriptor?.value ?? {}) as Record<string, unknown>
  const baseArtifacts = (base.artifacts ?? {}) as Record<string, unknown>
  const artifactsProxy = new Proxy(baseArtifacts, {
    get(target, key, receiver) {
      if (key === 'onSelected') {
        return (cb: (event: { origin: string; message: unknown }) => void) => {
          selectedListener = cb
          return () => {
            if (selectedListener === cb) selectedListener = null
          }
        }
      }
      return Reflect.get(target, key, receiver)
    },
  })
  const wrapped = new Proxy(base, {
    get(target, key, receiver) {
      if (key === 'artifacts') return artifactsProxy
      return Reflect.get(target, key, receiver)
    },
  })
  Object.defineProperty(window, 'kettu', { value: wrapped, configurable: true })
}

function installImmediateResizeObserver(width: number): void {
  class ImmediateResizeObserver {
    private readonly cb: ResizeObserverCallback
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb
    }
    observe(target: Element): void {
      if (target.classList.contains('ads-room')) {
        Object.defineProperty(target, 'clientWidth', { value: width, configurable: true })
        this.cb(
          [
            {
              target,
              contentRect: { width, height: 600 } as DOMRectReadOnly,
            } as ResizeObserverEntry,
          ],
          this as unknown as ResizeObserver,
        )
      }
    }
    unobserve(): void {}
    disconnect(): void {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', {
    value: ImmediateResizeObserver,
    configurable: true,
  })
}

/**
 * Simulates Chromium's real DOM scroll behavior: reading `scrollTop` / `scrollLeft` on a detached
 * node (`!el.isConnected`) yields `0`, exposing any unmount cleanup that runs after DOM removal.
 */
function installChromiumScrollGeometry(
  el: HTMLElement,
  dims: { clientHeight: number; scrollHeight: number },
): { setRawScrollTop(y: number): void } {
  let rawTop = 0
  let rawLeft = 0
  const maxTop = Math.max(0, dims.scrollHeight - dims.clientHeight)
  Object.defineProperty(el, 'clientHeight', { value: dims.clientHeight, configurable: true })
  Object.defineProperty(el, 'scrollHeight', { value: dims.scrollHeight, configurable: true })
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get() {
      return el.isConnected ? rawTop : 0
    },
    set(value: number) {
      if (!el.isConnected) return
      rawTop = Math.max(0, Math.min(maxTop, Number(value) || 0))
    },
  })
  Object.defineProperty(el, 'scrollLeft', {
    configurable: true,
    get() {
      return el.isConnected ? rawLeft : 0
    },
    set(value: number) {
      if (!el.isConnected) return
      rawLeft = Math.max(0, Number(value) || 0)
    },
  })
  el.scrollTo = ((options?: ScrollToOptions | number, y?: number) => {
    if (typeof options === 'number') {
      el.scrollLeft = options
      el.scrollTop = y ?? 0
      return
    }
    if (options?.left !== undefined) el.scrollLeft = options.left
    if (options?.top !== undefined) el.scrollTop = options.top
  }) as HTMLElement['scrollTo']
  return {
    setRawScrollTop(y: number) {
      rawTop = Math.max(0, Math.min(maxTop, y))
    },
  }
}

beforeEach(() => {
  applyLanguage('en')
  clearArtifactViewerState()
  installSelectedBridge()
  installImmediateResizeObserver(960)
})

afterEach(() => {
  cleanup()
  clearArtifactViewerState()
  if (originalKettuDescriptor) {
    Object.defineProperty(window, 'kettu', originalKettuDescriptor)
  }
  if (originalResizeObserverDescriptor) {
    Object.defineProperty(globalThis, 'ResizeObserver', originalResizeObserverDescriptor)
  }
})

describe('Artifact unmount/remount scroll restoration (#12889)', () => {
  it('preserves and restores DocumentSheet scroll position across unmount and remount', async () => {
    const shown: ShownVersion = {
      version: 1,
      title: 'Long report',
      files: 1,
      canvas: null,
      doc: null,
      paths: new Set([DOCUMENT_ENTRY]),
      sums: null,
      loadFrom: new Map([[ARTIFACT_ENTRY, 1]]),
    }
    const target = { panel: 'session-a', artifactId: 'art-doc-1', version: 1, page: DOCUMENT_ENTRY }
    let capturedChannel: string | null = null

    const captureChannelFromFrame = (container: HTMLElement): string => {
      const iframe = container.querySelector('iframe')!
      Object.defineProperty(iframe, 'contentWindow', {
        configurable: true,
        value: {
          postMessage(msg: unknown) {
            if (msg && typeof msg === 'object' && 'channel' in msg) {
              const ch = (msg as { channel?: unknown }).channel
              if (typeof ch === 'string') capturedChannel = ch
            }
          },
        },
      })
      fireEvent.load(iframe)
      expect(capturedChannel).toBeTruthy()
      return capturedChannel!
    }

    const renderDoc = () =>
      render(
        <DocumentSheet
          id={target.artifactId}
          panel={target.panel}
          url={ARTIFACT_URL}
          shown={shown}
          title="Long report"
          reloads={0}
          since={0}
          latest
          mode="view"
          onMode={() => {}}
          walk={null}
          asked={null}
          onAsked={() => {}}
          comments={{
            threads: [],
            shown: false,
            blocks: true,
            draft: () => null,
            thread: () => null,
          }}
          agent={null}
          ask={null}
          onAsk={null}
          onOutline={() => {}}
          focusThread={null}
          byline={[]}
          onComments={() => {}}
          onTyped={() => {}}
        />,
      )

    const first = renderDoc()
    const firstScroller = first.container.querySelector<HTMLElement>('.ads-sheet')!
    expect(firstScroller).not.toBeNull()
    installChromiumScrollGeometry(firstScroller, { clientHeight: 600, scrollHeight: 2400 })
    const firstChannel = captureChannelFromFrame(first.container)

    act(() => {
      selectedListener?.({
        origin: ORIGIN,
        message: {
          v: RUNTIME_VERSION,
          id: 'doc-layout-1',
          kind: 'select',
          channel: firstChannel,
          selection: null,
          doc: { t: 'layout', version: 1, height: 2400, headings: [], places: [], agent: null },
        },
      })
    })

    // User scrolls partway down, then switches away to another session (unmounting DocumentSheet).
    act(() => {
      firstScroller.scrollTop = 740
      fireEvent.scroll(firstScroller)
    })
    expect(savedArtifactScroll(target)).toEqual({ x: 0, y: 740 })

    // Even if scrollTop shifts right before unmount without another scroll event, useLayoutEffect
    // captures the connected scroller position before React removes the node.
    firstScroller.scrollTop = 820
    first.unmount()
    expect(firstScroller.isConnected).toBe(false)
    expect(firstScroller.scrollTop).toBe(0)
    expect(savedArtifactScroll(target)).toEqual({ x: 0, y: 820 })

    // Switching back remounts DocumentSheet and restores scrollTop once embedded layout reports.
    capturedChannel = null
    const second = renderDoc()
    const secondScroller = second.container.querySelector<HTMLElement>('.ads-sheet')!
    installChromiumScrollGeometry(secondScroller, { clientHeight: 600, scrollHeight: 2400 })
    const secondChannel = captureChannelFromFrame(second.container)

    act(() => {
      selectedListener?.({
        origin: ORIGIN,
        message: {
          v: RUNTIME_VERSION,
          id: 'doc-layout-2',
          kind: 'select',
          channel: secondChannel,
          selection: null,
          doc: { t: 'layout', version: 1, height: 2400, headings: [], places: [], agent: null },
        },
      })
    })

    await waitFor(() => {
      expect(secondScroller.scrollTop).toBe(820)
    })

    // If the scroller is already disconnected before unmount, saved scroll is never clobbered to 0.
    saveArtifactScroll(target, { x: 0, y: 820 })
    Object.defineProperty(secondScroller, 'isConnected', { value: false, configurable: true })
    expect(secondScroller.isConnected).toBe(false)
    expect(secondScroller.scrollTop).toBe(0)
    second.unmount()
    expect(savedArtifactScroll(target)).toEqual({ x: 0, y: 820 })
  })

  it('preserves and restores OpenedFrame scroll position across unmount and remount', () => {
    const page: CanvasPage = {
      id: 'frame-1',
      canvas: 'c1',
      file: 'frame-1.html',
      name: 'Landing',
      x: 0,
      y: 0,
      width: 800,
      height: 2200,
      locked: false,
    }
    const opened: Opened = {
      id: 'frame-1',
      x: 40,
      y: 20,
      z: 1,
      long: true,
      camera: { x: 0, y: 0, z: 1 },
      bottom: 80,
      viewHeight: 600,
    }
    const target = {
      panel: 'session-a',
      artifactId: 'art-canvas-1',
      version: 1,
      page: 'frame-1.html',
    }

    const firstRef = createRef<HTMLDivElement>()
    const first = render(
      <OpenedFrame
        page={page}
        opened={opened}
        src={`${ARTIFACT_URL}frame-1.html`}
        origin={ORIGIN}
        editor={undefined}
        index={0}
        mode={null}
        reloads={0}
        scroller={firstRef}
        scrollTarget={target}
        shouldRestore={() => true}
        onRestored={() => {}}
        onScroll={() => {}}
        onKey={() => {}}
        onPicked={() => {}}
        before={null}
      />,
    )
    const firstScroller = firstRef.current!
    installChromiumScrollGeometry(firstScroller, { clientHeight: 600, scrollHeight: 2300 })

    act(() => {
      firstScroller.scrollTop = 460
      fireEvent.scroll(firstScroller)
    })
    expect(savedArtifactScroll(target)).toEqual({ x: 0, y: 460 })

    firstScroller.scrollTop = 530
    first.unmount()
    expect(firstScroller.isConnected).toBe(false)
    expect(firstScroller.scrollTop).toBe(0)
    expect(savedArtifactScroll(target)).toEqual({ x: 0, y: 530 })

    // Remounting OpenedFrame restores the saved scroll position.
    const secondRef = createRef<HTMLDivElement>()
    const restoredScrolls: number[] = []
    const second = render(
      <OpenedFrame
        page={page}
        opened={opened}
        src={`${ARTIFACT_URL}frame-1.html`}
        origin={ORIGIN}
        editor={undefined}
        index={0}
        mode={null}
        reloads={0}
        scroller={secondRef}
        scrollTarget={target}
        shouldRestore={() => true}
        onRestored={() => {}}
        onScroll={(top) => restoredScrolls.push(top)}
        onKey={() => {}}
        onPicked={() => {}}
        before={null}
      />,
    )
    const secondScroller = secondRef.current!
    expect(secondScroller.scrollTop).toBe(530)
    expect(restoredScrolls.at(-1)).toBe(530)

    // Detached scroller on unmount must not overwrite the saved offset with 0.
    installChromiumScrollGeometry(secondScroller, { clientHeight: 600, scrollHeight: 2300 })
    Object.defineProperty(secondScroller, 'isConnected', { value: false, configurable: true })
    expect(secondScroller.isConnected).toBe(false)
    expect(secondScroller.scrollTop).toBe(0)
    second.unmount()
    expect(savedArtifactScroll(target)).toEqual({ x: 0, y: 530 })
  })
})
