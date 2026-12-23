// 读取画布（Canvas）或幻灯片（Deck）的大纲结构（页面与帧列表或幻灯片数）：
// 当卡片进入视口后按并发上限拉取，并按 key 精准分桶订阅，避免单张卡片就绪触发全页通知。

import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { CONTENT_ENTRIES } from '@shared/artifact-types'
import { CANVAS_FILE, parseCanvasDoc } from '@shared/canvas-doc'
import { host } from '@renderer/lib/host'

export interface OutlineFrame {
  id: string
  width: number
  height: number
}

export type Outline =
  | { kind: 'canvas'; pages: { name: string; frames: OutlineFrame[] }[] }
  | { kind: 'slides'; slides: number }
  | { kind: 'diagram'; pages: { id: string; name: string }[] }

/** 缓存上限，超出后按 FIFO 淘汰最早条目并在再次可见时重新拉取。 */
const KEPT = 200
const AT_ONCE = 2
const noopSubscribe = () => () => {}

/** null 表示该版本无大纲或读取失败。 */
const read = new Map<string, Outline | null>()
const waiting: { key: string; run: () => Promise<Outline | null> }[] = []
const listenersByKey = new Map<string, Set<() => void>>()
let reading = 0

function subscribeKey(key: string, listener: () => void): () => void {
  let set = listenersByKey.get(key)
  if (!set) {
    set = new Set()
    listenersByKey.set(key, set)
  }
  set.add(listener)
  return () => {
    set.delete(listener)
    if (set.size === 0) listenersByKey.delete(key)
  }
}

function notifyKey(key: string): void {
  const set = listenersByKey.get(key)
  if (!set) return
  for (const listener of [...set]) listener()
}

function settle(key: string, outline: Outline | null): void {
  read.set(key, outline)
  let evicted: string | undefined
  if (read.size > KEPT) {
    evicted = read.keys().next().value
    if (evicted !== undefined && evicted !== key) read.delete(evicted)
    else evicted = undefined
  }
  notifyKey(key)
  if (evicted) notifyKey(evicted)
}

function pump(): void {
  if (reading >= AT_ONCE) return
  const next = waiting.shift()
  if (!next) return
  reading++
  next
    .run()
    .catch(() => null)
    .then((outline) => settle(next.key, outline))
    .finally(() => {
      reading--
      pump()
    })
  pump()
}

async function text(id: string, version: number, path: string): Promise<string> {
  const { bytes } = await host('artifacts.file', { id, version, path })
  return new TextDecoder().decode(bytes)
}

async function outlineOf(id: string, version: number, kind: Outline['kind']) {
  if (kind === 'diagram') {
    const { parseDiagram } = await import('@shared/diagram/format')
    const parsed = parseDiagram(await text(id, version, CONTENT_ENTRIES.diagram))
    return 'diagram' in parsed
      ? {
          kind: 'diagram' as const,
          pages: parsed.diagram.pages.map((page) => ({ id: page.id, name: page.name })),
        }
      : null
  }
  if (kind === 'slides') {
    const { parseDeck } = await import('@shared/artifact-slides')
    const parsed = parseDeck(await text(id, version, CONTENT_ENTRIES.slides))
    return 'deck' in parsed ? { kind: 'slides' as const, slides: parsed.deck.slides.length } : null
  }
  const doc = parseCanvasDoc(await text(id, version, CANVAS_FILE))
  const pages = doc.canvases
    .map((sheet) => ({
      name: sheet.name,
      frames: doc.pages
        .filter((page) => page.canvas === sheet.id)
        .sort((a, b) => a.y - b.y || a.x - b.x)
        .map((page) => ({ id: page.id, width: page.width, height: page.height })),
    }))
    .filter((page) => page.frames.length > 0)
  return pages.length > 0 ? { kind: 'canvas' as const, pages } : null
}

/**
 * 读取指定版本的画布或幻灯片大纲：仅当 `enabled` 为真时排队拉取；
 * 读取中返回 undefined，非画布/幻灯片或读取失败返回 null。
 */
export function useOutline(
  id: string,
  version: number,
  kind: Outline['kind'] | null,
  enabled: boolean,
): Outline | null | undefined {
  const key = kind ? `${id}:${version}:${kind}` : null
  const subscribe = useCallback(
    (listener: () => void) => (key ? subscribeKey(key, listener) : noopSubscribe()),
    [key],
  )
  const outline = useSyncExternalStore(subscribe, () => (key ? read.get(key) : null))
  useEffect(() => {
    if (!enabled || !key || !kind || read.has(key) || waiting.some((w) => w.key === key)) return
    waiting.push({ key, run: () => outlineOf(id, version, kind) })
    pump()
    return () => {
      const at = waiting.findIndex((w) => w.key === key)
      if (at >= 0) waiting.splice(at, 1)
    }
  }, [id, version, kind, key, enabled])
  return outline
}
