// A device that draws tool calls folded gets their long outputs and inputs as digests in the pages
// it reads, which are most of their bytes; `sessions.entry` reads an entry whole when it opens one.

import type { DigestedThreadEntry, ThreadEntry } from '@shared/thread'
import { digestToolCall } from '@shared/tool-digest'

/** 标记某个快照/分页对象已经在 worker 侧完成工具摘要，宿主线程直接 O(1) 跳过二次遍历。 */
const alreadyDigestedPages = new WeakSet<object>()

export function markPageDigested<T extends object>(page: T): T {
  alreadyDigestedPages.add(page)
  return page
}

export function isPageDigested(page: object): boolean {
  return alreadyDigestedPages.has(page)
}

/** The entries with each long tool output and input as a digest; the same entries otherwise. */
export function digestEntries<T extends { entries: ThreadEntry[] }>(
  page: T,
): Omit<T, 'entries'> & { entries: DigestedThreadEntry[] } {
  if (alreadyDigestedPages.has(page)) {
    return page as unknown as Omit<T, 'entries'> & { entries: DigestedThreadEntry[] }
  }
  return { ...page, entries: page.entries.map(digestEntry) }
}

const byteLength = (text: string): number => Buffer.byteLength(text)

/** A tool call rendered as an inline card or waiting for an answer stays whole. */
export function digestEntry(entry: ThreadEntry): DigestedThreadEntry {
  return entry.kind === 'tool' ? digestToolCall(entry, byteLength) : entry
}
