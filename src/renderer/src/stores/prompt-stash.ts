// 输入框提示词主动暂存草稿箱（Prompt Stash）的状态与本地持久化存储：
// 完整保存文本（含 `@` 文件/上下文引用）、插件 `@` 引用、已就绪附件、行内引用芯片、
// 产物引用与页面元素引用，重启后自动恢复，且只负责暂存与恢复编辑，绝不触发自动发送。

import { create } from 'zustand'
import { ATTACHMENT_LIMIT } from '@shared/attachments'
import {
  browserAnnotationKey,
  isBrowserElementAnnotation,
  MAX_BROWSER_ANNOTATIONS,
  type BrowserElementAnnotation,
} from '@shared/browser'
import { PLUGIN_REF_LIMITS, type PluginMentionRef } from '@shared/plugin-refs'
import {
  MAX_STASH_BYTES,
  MAX_STASHED_PROMPTS,
  PROMPT_STASH_PANEL_SHORTCUT,
  PROMPT_STASH_SHORTCUT,
  PROMPT_STASH_STORAGE_KEY,
  selectActivePromptStashTarget,
  type RegisteredPromptStashTarget,
} from '@shared/prompt-stash'
import { readJson, removeKey, writeRaw } from '@renderer/lib/storage'
import {
  hasMessage,
  isAttachedArtifact,
  isDraftQuote,
  isPluginMentionRef,
  isSavedAttachment,
  type AttachedArtifact,
  type DraftQuote,
  type SavedAttachment,
} from '@renderer/features/session/composer/drafts'
import {
  findQuoteTokens,
  referencedDraftQuotes,
} from '@renderer/features/session/composer/draft-quotes'
import { normalizeLineBreaks } from '@renderer/features/session/composer/editor-selection'

export {
  MAX_STASH_BYTES,
  MAX_STASHED_PROMPTS,
  PROMPT_STASH_PANEL_SHORTCUT,
  PROMPT_STASH_SHORTCUT,
  PROMPT_STASH_STORAGE_KEY,
}

/** 单条已暂存提示词的完整快照。 */
export interface StashedPrompt {
  id: string
  createdAt: number
  text: string
  attachments: SavedAttachment[]
  mentions: PluginMentionRef[]
  quotes: DraftQuote[]
  artifacts: AttachedArtifact[]
  browserAnnotations: BrowserElementAnnotation[]
}

/** 写入暂存草稿箱的输入载荷。 */
export interface StashedPromptInput {
  text: string
  attachments: readonly SavedAttachment[]
  mentions: readonly PluginMentionRef[]
  quotes: readonly DraftQuote[]
  artifacts: readonly AttachedArtifact[]
  browserAnnotations: readonly BrowserElementAnnotation[]
}

interface PersistedPromptStash {
  version: 1
  items: StashedPrompt[]
}

/** 当前聚焦输入框暴露给右侧悬浮抽屉的实时操作句柄。 */
export interface ActivePromptStashTarget {
  key: string
  canStash: boolean
  disabled: boolean
  stashCurrent: () => boolean
  restoreEntry: (id: string) => void
}

interface PromptStashStore {
  /** 按暂存时间倒序排列（最新在最前）。 */
  items: readonly StashedPrompt[]
  /** 右侧悬浮 Prompt Stash 抽屉展开状态。 */
  drawerOpen: boolean
  /** 当前聚焦输入框的桥接控制句柄；无活跃可编辑输入框时为 null。 */
  activeTarget: ActivePromptStashTarget | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// 匹配文本中独立的 `@` 提及词（排除邮箱等紧跟字母数字后的 `@`）。
const INLINE_MENTION_RE = /(?:^|[\s([{"'“‘，。、：；！？])[@\uFF20]([^\s@]+)/g

function nextStashId(used: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 8; attempt++) {
    const random =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
        : Math.random().toString(36).slice(2, 14)
    const id = `stash_${random}`
    if (!used.has(id)) return id
  }
  let index = 1
  while (used.has(`stash_${index}`)) index++
  return `stash_${index}`
}

function dedupeAttachments(items: readonly SavedAttachment[]): SavedAttachment[] {
  const seen = new Set<string>()
  const out: SavedAttachment[] = []
  for (const item of items) {
    if (seen.has(item.attachment.id)) continue
    seen.add(item.attachment.id)
    out.push(item)
    if (out.length >= ATTACHMENT_LIMIT) break
  }
  return out
}

function dedupeMentions(items: readonly PluginMentionRef[], text: string): PluginMentionRef[] {
  const seen = new Set<string>()
  const out: PluginMentionRef[] = []
  for (const item of items) {
    if (!text.includes(`@${item.word}`) && !text.includes(`\uFF20${item.word}`)) continue
    if (seen.has(item.word)) continue
    seen.add(item.word)
    out.push(item)
    if (out.length >= PLUGIN_REF_LIMITS.perMessage) break
  }
  return out
}

function dedupeArtifacts(items: readonly AttachedArtifact[]): AttachedArtifact[] {
  const seen = new Set<string>()
  const out: AttachedArtifact[] = []
  for (const item of items) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    out.push(item)
  }
  return out
}

function dedupeBrowserAnnotations(
  items: readonly BrowserElementAnnotation[],
): BrowserElementAnnotation[] {
  const seen = new Set<string>()
  const out: BrowserElementAnnotation[] = []
  for (const item of items) {
    const key = browserAnnotationKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
    if (out.length >= MAX_BROWSER_ANNOTATIONS) break
  }
  return out
}

function normalizeInput(input: StashedPromptInput): Omit<StashedPrompt, 'id' | 'createdAt'> {
  const text = normalizeLineBreaks(input.text)
  const attachments = dedupeAttachments(input.attachments)
  const mentions = dedupeMentions(input.mentions, text)
  const quotes = referencedDraftQuotes(text, input.quotes)
  const artifacts = dedupeArtifacts(input.artifacts)
  const browserAnnotations = dedupeBrowserAnnotations(input.browserAnnotations)
  return {
    text,
    attachments,
    mentions,
    quotes,
    artifacts,
    browserAnnotations,
  }
}

/** 判断输入载荷是否包含可暂存的有效内容（非空文本、附件、产物或页面元素引用）。 */
export function hasStashableContent(
  input: Pick<StashedPromptInput, 'text' | 'attachments' | 'artifacts' | 'browserAnnotations'>,
): boolean {
  return hasMessage(input.text, input.attachments, input.artifacts, input.browserAnnotations)
}

function parseEntry(value: unknown): StashedPrompt | null {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    value.id.trim().length === 0 ||
    typeof value.createdAt !== 'number' ||
    !Number.isFinite(value.createdAt) ||
    typeof value.text !== 'string'
  ) {
    return null
  }
  const text = normalizeLineBreaks(value.text)
  const attachments = Array.isArray(value.attachments)
    ? dedupeAttachments(value.attachments.filter(isSavedAttachment))
    : []
  const mentions = Array.isArray(value.mentions)
    ? dedupeMentions(value.mentions.filter(isPluginMentionRef), text)
    : []
  const seenQuotes = new Set<string>()
  const rawQuotes = Array.isArray(value.quotes)
    ? value.quotes.filter((item): item is DraftQuote => {
        if (!isDraftQuote(item) || seenQuotes.has(item.id)) return false
        seenQuotes.add(item.id)
        return true
      })
    : []
  const quotes = referencedDraftQuotes(text, rawQuotes)
  const artifacts = Array.isArray(value.artifacts)
    ? dedupeArtifacts(value.artifacts.filter(isAttachedArtifact))
    : []
  const browserAnnotations = Array.isArray(value.browserAnnotations)
    ? dedupeBrowserAnnotations(value.browserAnnotations.filter(isBrowserElementAnnotation))
    : []

  if (!hasMessage(text, attachments, artifacts, browserAnnotations)) return null

  return {
    id: value.id,
    createdAt: value.createdAt,
    text,
    attachments,
    mentions,
    quotes,
    artifacts,
    browserAnnotations,
  }
}

/** 从持久化 JSON 中容错解析暂存列表：单条损坏仅忽略自身，自动去重并按上限截断。 */
export function parseStashedPrompts(raw: unknown): StashedPrompt[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.items)
      ? raw.items
      : null
  if (!list) return []
  const seen = new Set<string>()
  const out: StashedPrompt[] = []
  for (const item of list) {
    const parsed = parseEntry(item)
    if (!parsed || seen.has(parsed.id)) continue
    seen.add(parsed.id)
    out.push(parsed)
    if (out.length >= MAX_STASHED_PROMPTS) break
  }
  return out
}

/** 序列化暂存列表，超过体积上限时从最旧条目开始裁剪（至少保留最新 1 条）。 */
export function serializeStashedPrompts(
  items: readonly StashedPrompt[],
  maxBytes = MAX_STASH_BYTES,
): { raw: string; kept: StashedPrompt[]; evicted: StashedPrompt[] } {
  const kept = [...items]
  const evicted: StashedPrompt[] = []
  let raw = JSON.stringify({ version: 1, items: kept } satisfies PersistedPromptStash)
  while (raw.length * 2 > maxBytes && kept.length > 1) {
    const oldest = kept.pop()
    if (oldest) evicted.push(oldest)
    raw = JSON.stringify({ version: 1, items: kept } satisfies PersistedPromptStash)
  }
  return { raw, kept, evicted }
}

/** 按目标主机拆分附件：同主机附件可直接恢复，跨主机附件单独返回以便温和提示。 */
export function partitionAttachmentsForHost(
  attachments: readonly SavedAttachment[],
  targetHostId: string | null,
): { compatible: SavedAttachment[]; otherHost: SavedAttachment[] } {
  const compatible: SavedAttachment[] = []
  const otherHost: SavedAttachment[] = []
  for (const item of attachments) {
    const itemHostId = item.hostId ?? null
    if (itemHostId === targetHostId) compatible.push(item)
    else otherHost.push(item)
  }
  return { compatible, otherHost }
}

/** 生成列表项的紧凑预览文本，将内联引用 token 展开为可读摘录（单行折叠空白）。 */
export function formatStashedPromptPreview(entry: Pick<StashedPrompt, 'text' | 'quotes'>): string {
  return formatStashedPromptFullText(entry).replace(/\s+/g, ' ').trim()
}

/** 生成保留换行的完整可读预览文本，将内联引用 token 展开为可读摘录。 */
export function formatStashedPromptFullText(entry: Pick<StashedPrompt, 'text' | 'quotes'>): string {
  const raw = entry.text
  if (!raw.trim()) return ''
  const byId = new Map(entry.quotes.map((quote) => [quote.id, quote]))
  const tokens = findQuoteTokens(raw, (id) => byId.get(id) ?? null)
  if (tokens.length === 0) return raw
  const parts: string[] = []
  let cursor = 0
  for (const token of tokens) {
    parts.push(raw.slice(cursor, token.from))
    parts.push(`“${token.label}”`)
    cursor = token.to
  }
  parts.push(raw.slice(cursor))
  return parts.join('')
}

/** 统计暂存提示词中包含的 `@` 提及数量（文件/上下文/Bot 与插件引用合并去重）。 */
export function countStashedMentions(entry: Pick<StashedPrompt, 'text' | 'mentions'>): number {
  const words = new Set<string>()
  INLINE_MENTION_RE.lastIndex = 0
  for (const match of entry.text.matchAll(INLINE_MENTION_RE)) {
    const word = match[1]?.trim()
    if (word) words.add(word)
  }
  for (const mention of entry.mentions) {
    if (mention.word) words.add(mention.word)
  }
  return words.size
}

function loadFromStorage(): StashedPrompt[] {
  return parseStashedPrompts(readJson<unknown>(PROMPT_STASH_STORAGE_KEY, null))
}

function persistItems(items: readonly StashedPrompt[]): {
  kept: StashedPrompt[]
  evicted: StashedPrompt[]
  persisted: boolean
} {
  if (items.length === 0) {
    removeKey(PROMPT_STASH_STORAGE_KEY)
    return { kept: [], evicted: [], persisted: true }
  }
  const { raw, kept, evicted } = serializeStashedPrompts(items)
  if (raw.length * 2 <= MAX_STASH_BYTES && writeRaw(PROMPT_STASH_STORAGE_KEY, raw)) {
    return { kept, evicted, persisted: true }
  }
  // 写入失败（例如存储空间已满）时尝试进一步保留较新条目重试一次，最大限度保住最新暂存。
  const trimmed = [...kept]
  const extraEvicted: StashedPrompt[] = []
  while (trimmed.length > 1) {
    const oldest = trimmed.pop()
    if (oldest) extraEvicted.push(oldest)
    const retry = JSON.stringify({ version: 1, items: trimmed } satisfies PersistedPromptStash)
    if (retry.length * 2 <= MAX_STASH_BYTES && writeRaw(PROMPT_STASH_STORAGE_KEY, retry)) {
      return { kept: trimmed, evicted: [...evicted, ...extraEvicted], persisted: true }
    }
  }
  return { kept, evicted, persisted: false }
}

const registeredTargets = new Map<string, RegisteredPromptStashTarget<ActivePromptStashTarget>>()
let targetOrderSeq = 0

function syncActiveTarget(): void {
  const next = selectActivePromptStashTarget([...registeredTargets.values()])
  const prev = usePromptStashStore.getState().activeTarget
  if (
    prev === next ||
    (prev !== null &&
      next !== null &&
      prev.key === next.key &&
      prev.canStash === next.canStash &&
      prev.disabled === next.disabled &&
      prev.stashCurrent === next.stashCurrent &&
      prev.restoreEntry === next.restoreEntry)
  ) {
    return
  }
  usePromptStashStore.setState({ activeTarget: next })
}

export const usePromptStashStore = create<PromptStashStore>()(() => ({
  items: loadFromStorage(),
  drawerOpen: false,
  activeTarget: null,
}))

/** 读取右侧悬浮 Prompt Stash 抽屉当前是否展开。 */
export function isPromptStashDrawerOpen(): boolean {
  return usePromptStashStore.getState().drawerOpen
}

/** 显式展开或收起右侧悬浮 Prompt Stash 抽屉。 */
export function setPromptStashDrawerOpen(open: boolean): void {
  if (usePromptStashStore.getState().drawerOpen === open) return
  usePromptStashStore.setState({ drawerOpen: open })
}

/** 切换右侧悬浮 Prompt Stash 抽屉的展开状态。 */
export function togglePromptStashDrawer(): void {
  usePromptStashStore.setState((state) => ({ drawerOpen: !state.drawerOpen }))
}

/** 注册或更新当前挂载的 Composer 暂存桥接句柄（仅聚焦态成为活跃插入目标）。 */
export function registerPromptStashTarget(target: ActivePromptStashTarget, focused: boolean): void {
  const existing = registeredTargets.get(target.key)
  const order = !existing || (!existing.focused && focused) ? ++targetOrderSeq : existing.order
  registeredTargets.set(target.key, { target, focused, order })
  syncActiveTarget()
}

/** 注销卸载的 Composer 暂存桥接句柄。 */
export function unregisterPromptStashTarget(key: string): void {
  if (!registeredTargets.delete(key)) return
  syncActiveTarget()
}

/** 读取当前全部暂存条目（按时间倒序）。 */
export function stashedPrompts(): readonly StashedPrompt[] {
  return usePromptStashStore.getState().items
}

/** 收集所有暂存条目持有的附件 ID（按 hostId 分组），供启动时向 host 续期防清理。 */
export function stashedAttachmentIdsByHost(): Map<string | null, string[]> {
  const byHost = new Map<string | null, string[]>()
  for (const entry of stashedPrompts()) {
    for (const { attachment, hostId } of entry.attachments) {
      const target = hostId ?? null
      const ids = byHost.get(target) ?? []
      if (!ids.includes(attachment.id)) ids.push(attachment.id)
      byHost.set(target, ids)
    }
  }
  return byHost
}

/** 从 localStorage 重新加载暂存列表（用于初始化校验或跨标签页同步）。 */
export function reloadStashedPrompts(): readonly StashedPrompt[] {
  const next = loadFromStorage()
  usePromptStashStore.setState({ items: next })
  return next
}

export interface StashPromptResult {
  entry: StashedPrompt | null
  evicted: StashedPrompt[]
  persisted: boolean
}

/** 将一条提示词压入暂存草稿箱顶部并持久化；若为空内容则忽略。 */
export function stashPrompt(input: StashedPromptInput, now = Date.now()): StashPromptResult {
  const normalized = normalizeInput(input)
  if (!hasStashableContent(normalized)) {
    return { entry: null, evicted: [], persisted: true }
  }
  const current = usePromptStashStore.getState().items
  const usedIds = new Set(current.map((item) => item.id))
  const entry: StashedPrompt = {
    id: nextStashId(usedIds),
    createdAt: now,
    ...normalized,
  }
  const combined = [entry, ...current]
  const overflow = combined.slice(MAX_STASHED_PROMPTS)
  const bounded = combined.slice(0, MAX_STASHED_PROMPTS)
  const { kept, evicted, persisted } = persistItems(bounded)
  usePromptStashStore.setState({ items: kept })
  return { entry, evicted: [...overflow, ...evicted], persisted }
}

export interface TakeStashResult {
  entry: StashedPrompt | null
  persisted: boolean
}

/** 取出并移除指定 ID 的暂存条目（用于一键恢复到空输入框）。 */
export function takeStashedPrompt(id: string): TakeStashResult {
  const current = usePromptStashStore.getState().items
  const target = current.find((item) => item.id === id) ?? null
  if (!target) return { entry: null, persisted: true }
  const remaining = current.filter((item) => item.id !== id)
  const { kept, persisted } = persistItems(remaining)
  usePromptStashStore.setState({ items: kept })
  return { entry: target, persisted }
}

export interface SwapStashResult {
  restored: StashedPrompt | null
  stashed: StashedPrompt | null
  evicted: StashedPrompt[]
  persisted: boolean
}

/**
 * 原子化互换：取出指定 ID 的暂存条目用于恢复，同时把输入框当前未发送内容暂存到顶部，
 * 确保用户在非空输入框点击恢复时绝不丢失正在编写的草稿。
 */
export function swapStashedPrompt(
  id: string,
  currentInput: StashedPromptInput,
  now = Date.now(),
): SwapStashResult {
  const current = usePromptStashStore.getState().items
  const restored = current.find((item) => item.id === id) ?? null
  if (!restored) {
    return { restored: null, stashed: null, evicted: [], persisted: true }
  }
  const remaining = current.filter((item) => item.id !== id)
  const normalized = normalizeInput(currentInput)
  if (!hasStashableContent(normalized)) {
    const { kept, persisted } = persistItems(remaining)
    usePromptStashStore.setState({ items: kept })
    return { restored, stashed: null, evicted: [], persisted }
  }
  const usedIds = new Set(current.map((item) => item.id))
  const stashed: StashedPrompt = {
    id: nextStashId(usedIds),
    createdAt: now,
    ...normalized,
  }
  const combined = [stashed, ...remaining]
  const overflow = combined.slice(MAX_STASHED_PROMPTS)
  const bounded = combined.slice(0, MAX_STASHED_PROMPTS)
  const { kept, evicted, persisted } = persistItems(bounded)
  usePromptStashStore.setState({ items: kept })
  return { restored, stashed, evicted: [...overflow, ...evicted], persisted }
}

export interface RemoveStashResult {
  removed: StashedPrompt | null
  persisted: boolean
}

/** 单条删除指定暂存条目，返回被删条目以便按引用计数清理孤儿附件。 */
export function removeStashedPrompt(id: string): RemoveStashResult {
  const current = usePromptStashStore.getState().items
  const removed = current.find((item) => item.id === id) ?? null
  if (!removed) return { removed: null, persisted: true }
  const remaining = current.filter((item) => item.id !== id)
  const { kept, persisted } = persistItems(remaining)
  usePromptStashStore.setState({ items: kept })
  return { removed, persisted }
}

/** 在抽屉中直接创建一条纯文本暂存提示词并置顶持久化。 */
export function createStashedPrompt(text: string, now = Date.now()): StashPromptResult {
  return stashPrompt(
    {
      text,
      attachments: [],
      mentions: [],
      quotes: [],
      artifacts: [],
      browserAnnotations: [],
    },
    now,
  )
}

export interface UpdateStashResult {
  entry: StashedPrompt | null
  evicted: StashedPrompt[]
  persisted: boolean
}

/** 原地更新指定 ID 暂存提示词的文本内容（保留既有附件/产物/元素引用与列表顺序）。 */
export function updateStashedPrompt(id: string, nextText: string): UpdateStashResult {
  const current = usePromptStashStore.getState().items
  const index = current.findIndex((item) => item.id === id)
  if (index === -1) return { entry: null, evicted: [], persisted: true }
  const target = current[index]!
  const text = normalizeLineBreaks(nextText)
  const mentions = dedupeMentions(target.mentions, text)
  const quotes = referencedDraftQuotes(text, target.quotes)
  if (
    !hasStashableContent({
      text,
      attachments: target.attachments,
      artifacts: target.artifacts,
      browserAnnotations: target.browserAnnotations,
    })
  ) {
    return { entry: null, evicted: [], persisted: true }
  }
  const updated: StashedPrompt = {
    ...target,
    text,
    mentions,
    quotes,
  }
  const nextItems = [...current]
  nextItems[index] = updated
  const { kept, evicted, persisted } = persistItems(nextItems)
  usePromptStashStore.setState({ items: kept })
  return { entry: updated, evicted, persisted }
}

/** 清空全部暂存条目，返回被删条目列表以便清理孤儿附件。 */
export function clearStashedPrompts(): { removed: StashedPrompt[]; persisted: boolean } {
  const removed = [...usePromptStashStore.getState().items]
  if (removed.length === 0) return { removed: [], persisted: true }
  const { persisted } = persistItems([])
  usePromptStashStore.setState({ items: [] })
  return { removed, persisted }
}
