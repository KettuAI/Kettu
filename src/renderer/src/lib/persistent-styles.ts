import { useEffect, useLayoutEffect } from 'react'

export interface PersistentStyleSheet {
  id: string
  css: string
}

/** 基础界面样式表的固定级联顺序，确保后置应用自定义 CSS 始终覆盖其上。 */
const SHEET_ORDER: readonly string[] = [
  'ui-app-shell',
  'ui-button-clean',
  'ui-settings-general',
  'ui-settings-security',
  'ui-settings-models',
  'ui-settings-preferences',
  'ui-screen-integrations',
]

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect

const installed = new Set<string>()

function sheetOrder(id: string): number {
  const index = SHEET_ORDER.indexOf(id)
  return index === -1 ? SHEET_ORDER.length : index
}

export interface PersistentStyleTarget {
  head: {
    children: ArrayLike<Element> & Iterable<Element>
    querySelector: (selector: string) => Element | null
    insertBefore: <T extends Node>(node: T, child: Node | null) => T
  } | null
  createElement: (tagName: 'style') => HTMLStyleElement
}

/**
 * 将基础样式表按固定顺序一次性常驻注入 document.head，并置于应用自定义样式之前。
 * 页面卸载时不再移除该样式表，避免切页反复插删 <style> 引发全文档样式重算。
 */
export function ensurePersistentStyle(
  id: string,
  css: string,
  target?: PersistentStyleTarget | null,
): void {
  const doc = target ?? (typeof document !== 'undefined' ? document : null)
  if (!css || installed.has(id) || !doc?.head) return
  installed.add(id)
  if (doc.head.querySelector(`style[data-kettu-sheet="${id}"], style[data-href="${id}"]`)) return

  const style = doc.createElement('style')
  style.dataset.kettuSheet = id
  style.textContent = css

  const rank = sheetOrder(id)
  let anchor: ChildNode | null = null
  for (const child of doc.head.children) {
    if (child.tagName === 'STYLE') {
      const existingId = (child as HTMLStyleElement).dataset.kettuSheet
      if (existingId) {
        if (sheetOrder(existingId) > rank) {
          anchor = child
          break
        }
        continue
      }
      anchor = child
      break
    }
    if (child.tagName === 'LINK' && (child as HTMLLinkElement).rel === 'stylesheet') {
      anchor = child
      break
    }
  }
  doc.head.insertBefore(style, anchor)
}

/** 在首帧绘制前幂等确保一组基础样式表已常驻挂载。 */
export function usePersistentStyles(sheets: readonly PersistentStyleSheet[]): void {
  useIsomorphicLayoutEffect(() => {
    for (const sheet of sheets) ensurePersistentStyle(sheet.id, sheet.css)
  }, [sheets])
}

/** 仅用于单元测试重置模块级已挂载记录。 */
export function resetPersistentStylesForTest(): void {
  installed.clear()
}
