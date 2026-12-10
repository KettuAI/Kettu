import { useLayoutEffect, useRef, type RefObject } from 'react'
import { isShellResizing, observeShellResize } from '@renderer/features/shell/shell-resize'

interface ObservedMeta {
  el: HTMLElement
  width: number
}

const pending = new Set<HTMLElement>()
const deferredDuringResize = new Set<HTMLElement>()
const observedHeads = new Map<Element, ObservedMeta>()
let resizeObserver: ResizeObserver | null = null
let stopResizeWatch: (() => void) | null = null
let flushScheduled = false

/** 在单次微任务批次中将所有待测元素的 DOM 写与读彻底分离，消除卡片挂载时的同步重排风暴。 */
function flushPending(): void {
  flushScheduled = false
  if (pending.size === 0) return

  const elements: HTMLElement[] = []
  for (const el of pending) {
    if (el.isConnected) elements.push(el)
  }
  pending.clear()
  if (elements.length === 0) return

  // 阶段 1（批量写）：统一进入测量态并重置为完整显示
  for (const el of elements) {
    el.dataset.fitting = ''
    el.dataset.drop = '0'
  }

  // 阶段 2（批量读）：全批共享一次布局计算，同时顺带同步父容器宽度缓存
  const needDrop1: HTMLElement[] = []
  const directDrop2: HTMLElement[] = []
  for (const el of elements) {
    const head = el.parentElement
    if (head) {
      const entry = observedHeads.get(head)
      if (entry) entry.width = head.clientWidth
    }
    if (el.scrollWidth > el.clientWidth) {
      // 若无数量段（.k-art__count），降级到 drop=1 不会缩窄宽度，可直接进入 drop=2
      if (el.querySelector('.k-art__count')) needDrop1.push(el)
      else directDrop2.push(el)
    }
  }

  // 阶段 3（批量写）：对仍溢出的卡片执行降级
  for (const el of directDrop2) el.dataset.drop = '2'
  if (needDrop1.length > 0) {
    for (const el of needDrop1) el.dataset.drop = '1'
    // 阶段 4（批量读）：仅对降级到 drop=1 的卡片复测是否仍然溢出
    const stillOverflow: HTMLElement[] = []
    for (const el of needDrop1) {
      if (el.scrollWidth > el.clientWidth) stillOverflow.push(el)
    }
    // 阶段 5（批量写）：对依然溢出的卡片继续隐藏版本号
    for (const el of stillOverflow) el.dataset.drop = '2'
  }

  // 收尾（批量写）：统一退出测量态
  for (const el of elements) {
    delete el.dataset.fitting
  }
}

function scheduleFit(el: HTMLElement): void {
  pending.add(el)
  if (flushScheduled) return
  flushScheduled = true
  queueMicrotask(flushPending)
}

function getResizeObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === 'undefined') return null
  resizeObserver ??= new ResizeObserver((entries) => {
    const shellResizing = isShellResizing()
    for (const entry of entries) {
      const item = observedHeads.get(entry.target)
      if (!item) continue
      const inlineSize = entry.contentBoxSize?.[0]?.inlineSize
      const width =
        typeof inlineSize === 'number' && inlineSize > 0
          ? Math.round(inlineSize)
          : Math.round(entry.contentRect.width)
      if (width === item.width) continue
      item.width = width
      if (shellResizing) {
        deferredDuringResize.add(item.el)
      } else {
        scheduleFit(item.el)
      }
    }
    if (shellResizing && deferredDuringResize.size > 0) {
      stopResizeWatch ??= observeShellResize(null, (resizing) => {
        if (resizing) return
        stopResizeWatch?.()
        stopResizeWatch = null
        if (deferredDuringResize.size === 0) return
        const batch = [...deferredDuringResize]
        deferredDuringResize.clear()
        for (const el of batch) scheduleFit(el)
      })
    }
  })
  return resizeObserver
}

/**
 * 适配卡片元信息行宽度：超宽时优先隐藏页数/幻灯片数，再隐藏版本号，始终保留时间；
 * 通过模块级批处理与共享 ResizeObserver 避免多卡挂载时的强制同步重排与观察器膨胀。
 */
export function useMetaFit(contentKey?: string): RefObject<HTMLSpanElement | null> {
  const ref = useRef<HTMLSpanElement>(null)

  useLayoutEffect(() => {
    const el = ref.current
    const head = el?.parentElement
    if (!el || !head) return

    const item: ObservedMeta = { el, width: -1 }
    observedHeads.set(head, item)
    const ro = getResizeObserver()
    ro?.observe(head)
    scheduleFit(el)

    return () => {
      pending.delete(el)
      deferredDuringResize.delete(el)
      observedHeads.delete(head)
      ro?.unobserve(head)
      if (observedHeads.size === 0 && resizeObserver) {
        resizeObserver.disconnect()
        resizeObserver = null
        stopResizeWatch?.()
        stopResizeWatch = null
      }
    }
  }, [])

  useLayoutEffect(() => {
    const el = ref.current
    if (el && contentKey !== undefined) scheduleFit(el)
  }, [contentKey])

  return ref
}
