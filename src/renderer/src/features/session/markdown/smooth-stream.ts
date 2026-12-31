import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { resolveSmoothStreamSync } from '@shared/stream-prefix'
import { usePrefersReducedMotion } from '@renderer/stores/settings'

/** 同时活跃流式输出数达到该阈值时自动关闭逐词渐显 span 包装，避免多分屏并发叠加主线程开销。 */
export const MULTI_STREAM_DEGRADE_THRESHOLD = 2

const activeStreamTokens = new Set<symbol>()
const concurrentStreamListeners = new Set<() => void>()

function isConcurrentStreaming(): boolean {
  return activeStreamTokens.size >= MULTI_STREAM_DEGRADE_THRESHOLD
}

function subscribeConcurrentStreaming(listener: () => void): () => void {
  concurrentStreamListeners.add(listener)
  return () => {
    concurrentStreamListeners.delete(listener)
  }
}

function notifyConcurrentStreaming(): void {
  for (const listener of concurrentStreamListeners) listener()
}

/** 注册一个正在流式输出的实例，返回是否触发了多流式并发降级阈值。 */
export function registerActiveStream(token: symbol): boolean {
  const before = isConcurrentStreaming()
  activeStreamTokens.add(token)
  const after = isConcurrentStreaming()
  if (before !== after) notifyConcurrentStreaming()
  return after
}

/** 注销流式输出实例，在并发数回落到阈值以下时恢复单流式渐显动画。 */
export function unregisterActiveStream(token: symbol): boolean {
  const before = isConcurrentStreaming()
  activeStreamTokens.delete(token)
  const after = isConcurrentStreaming()
  if (before !== after) notifyConcurrentStreaming()
  return after
}

/**
 * 追踪当前并发活跃的流式 Markdown 实例数：
 * - 单流式时布尔值恒为 false，零额外重渲染；
 * - 达到 2 个及以上分屏同时输出时返回 true，通知上层自动关闭逐词 span 淡入动画。
 */
export function useConcurrentStreaming(active: boolean): boolean {
  const tokenRef = useRef<symbol | null>(null)
  useEffect(() => {
    if (!active) return
    const token = (tokenRef.current ??= Symbol('stream'))
    registerActiveStream(token)
    return () => {
      unregisterActiveStream(token)
    }
  }, [active])
  return useSyncExternalStore(subscribeConcurrentStreaming, isConcurrentStreaming, () => false)
}

/** 仅用于单测清理模块级活跃流式集合。 */
export function _resetConcurrentStreamsForTests(): void {
  const before = isConcurrentStreaming()
  activeStreamTokens.clear()
  if (before) notifyConcurrentStreaming()
}

export type StreamPace = 'normal' | 'fast'

/** 向 React/Markdown 推进一次增量文本的最小节拍（约 31fps，高刷屏下大幅减少 Markdown 解析频次）。 */
export const STREAM_STEP_MS = 32
/**
 * The step while the user types. Each one parses, lays out and paints the end of the reply, which
 * on a busy computer leaves too little of the main thread for the keys.
 */
const TYPING_STEP_MS = 120
/** How long after the last key the reply goes back to its usual step. */
const TYPING_HOLD_MS = 400

let lastInputAt = -Infinity
if (typeof document !== 'undefined') {
  // Fired for every key that changes text, in any field, an input method's pre-edit included.
  document.addEventListener('beforeinput', () => (lastInputAt = performance.now()), {
    capture: true,
    passive: true,
  })
}

const streamStepMs = (): number =>
  performance.now() - lastInputAt < TYPING_HOLD_MS ? TYPING_STEP_MS : STREAM_STEP_MS

/** 流式进行时的目标追赶时间常数：突发大块在 ~115ms 内平滑展开，高 TPS 下最大视觉滞后锁死在 ~120ms 左右。 */
const TARGET_LAG_MS = 115
/** 输出刚刚结束时的快速收尾时间常数，确保 2–3 帧内柔和播完剩余尾巴不拖沓。 */
const FINISH_LAG_MS = 55
/** 单条回复内一旦持续超过该吞吐（字符/秒），单向升入 fast 档关闭逐字 span 包装以净降开销，直到本条回复结束。 */
const FAST_PACE_ENTER_CPS = 240
const EMA_ALPHA = 0.25

const ASCII_WORD_CHAR = /^[A-Za-z0-9_]$/
const MD_RUN_CHAR = /^[`*_~]$/

/**
 * 将提议的截断点对齐到视觉安全边界，避免：
 * 1. 把 UTF-16 代理对（Emoji 等）从中间劈断出现乱码方块；
 * 2. 把英文单词从中间劈成两半先后淡入造成晃眼；
 * 3. 把连续的 Markdown 语法定界符（如 ``` / **）截断导致短暂解析闪烁。
 */
export function alignStreamCut(text: string, from: number, proposed: number): number {
  const len = text.length
  if (proposed >= len) return len
  let cut = Math.max(from + 1, proposed)

  // 1. 绝不截断 UTF-16 高代理码元
  const prevCode = text.charCodeAt(cut - 1)
  if (prevCode >= 0xd800 && prevCode <= 0xdbff && cut < len) {
    cut++
  }
  if (cut >= len) return len

  // 2. 避免把连续反引号/星号等 Markdown 语法标记劈开（最多多带 4 字符）
  if (MD_RUN_CHAR.test(text[cut - 1]!) && MD_RUN_CHAR.test(text[cut]!)) {
    let forward = cut
    const limit = Math.min(len, cut + 4)
    while (forward < limit && text[forward] === text[cut - 1]) forward++
    return forward
  }

  // 3. 避免把正在流出的英文单词从中间劈断（优先向前最多 12 字符补全词尾，否则略微回退到词首）
  if (ASCII_WORD_CHAR.test(text[cut - 1]!) && ASCII_WORD_CHAR.test(text[cut]!)) {
    const forwardLimit = Math.min(len, cut + 12)
    let forward = cut
    while (forward < forwardLimit && ASCII_WORD_CHAR.test(text[forward]!)) forward++
    if (forward < len && !ASCII_WORD_CHAR.test(text[forward]!)) {
      return forward
    }
    const backLimit = Math.max(from + 1, cut - 12)
    let back = cut - 1
    while (back > backLimit && ASCII_WORD_CHAR.test(text[back - 1]!)) back--
    if (back > from && !ASCII_WORD_CHAR.test(text[back - 1]!)) {
      return back
    }
  }

  return cut
}

/** 计算单步应推进到的目标字符长度（纯函数，便于单测验证高低 TPS 行为）。 */
export function computeSmoothStep(
  text: string,
  displayedLen: number,
  dtMs: number,
  streaming: boolean,
): number {
  const total = text.length
  if (displayedLen >= total) return total
  const backlog = total - displayedLen
  const clampedDt = Math.min(80, Math.max(12, dtMs))

  if (!streaming) {
    if (backlog <= 6) return total
    const step = Math.max(10, Math.ceil(backlog * Math.min(1, clampedDt / FINISH_LAG_MS)))
    return alignStreamCut(text, displayedLen, Math.min(total, displayedLen + step))
  }

  // 极小积压（慢速吐字）直接平滑跟上，无多余延迟
  if (backlog <= 3) return total
  const ratio = Math.min(1, clampedDt / TARGET_LAG_MS)
  const rawStep = Math.max(2, Math.ceil(backlog * ratio))
  return alignStreamCut(text, displayedLen, Math.min(total, displayedLen + rawStep))
}

/** 根据滑动平均吐字速率判断档位：单条流式回复内一旦升入 fast 档即锁存，避免反复开关动画重建子树。 */
export function nextStreamPace(
  prevPace: StreamPace,
  prevEmaCps: number,
  addedChars: number,
  dtMs: number,
): { pace: StreamPace; emaCps: number } {
  const instantCps = dtMs > 0 ? (addedChars * 1000) / dtMs : prevEmaCps
  const emaCps =
    prevEmaCps === 0 ? instantCps : prevEmaCps * (1 - EMA_ALPHA) + instantCps * EMA_ALPHA
  const pace: StreamPace = prevPace === 'fast' || emaCps >= FAST_PACE_ENTER_CPS ? 'fast' : 'normal'
  return { pace, emaCps }
}

function isPageHidden(): boolean {
  if (typeof document === 'undefined') return true
  return document.hidden || document.documentElement.hasAttribute('data-page-hidden')
}

export interface SmoothStreamOptions {
  /** Upstream lineage token shared across pure append updates. */
  textLineage?: symbol
  /** Pre-subscribed reduced-motion flag to avoid duplicate store subscriptions. */
  reducedMotion?: boolean
}

/**
 * 自适应 TPS 流式文本平滑器：
 * - 历史消息或切换会话时已有的文本首帧直接完整显示，绝不重播打字机；
 * - 仅对流式过程中新到达的文本增量做比例平滑释放，消除高 TPS 突发大块导致的整段跳行与特效脱节；
 * - 窗口隐藏或启用“减少动态效果”时零缓冲直通，无后台 rAF 消耗。
 */
export function useSmoothStream(
  markdown: string,
  streaming: boolean,
  options?: SmoothStreamOptions,
): { text: string; draining: boolean; pace: StreamPace; appendEpoch: number } {
  const subscribedReducedMotion = usePrefersReducedMotion()
  const reducedMotion = options?.reducedMotion ?? subscribedReducedMotion
  const textLineage = options?.textLineage

  // 挂载瞬间已存在的文本直接视为已展示，避免打开历史或中途切入会话时重播。
  const [prevTarget, setPrevTarget] = useState(markdown)
  const [prevLineage, setPrevLineage] = useState(textLineage)
  const [displayedLen, setDisplayedLen] = useState(() => markdown.length)
  const [appendEpoch, setAppendEpoch] = useState(0)
  const [pace, setPace] = useState<StreamPace>('normal')

  const bypassed = reducedMotion || isPageHidden()
  // 处于非流式且上次已追平、或非纯前缀追加（编辑/重放）、或隐藏/无动画模式时直接零延迟同步。
  const { isAppendOnly, syncImmediately, effectiveLen } = resolveSmoothStreamSync({
    prevTarget,
    nextTarget: markdown,
    displayedLen,
    streaming,
    bypassed,
    prevLineage,
    nextLineage: textLineage,
  })
  const nextEpoch = isAppendOnly ? appendEpoch : appendEpoch + 1

  if (prevTarget !== markdown || prevLineage !== textLineage) {
    setPrevTarget(markdown)
    setPrevLineage(textLineage)
    if (!isAppendOnly) setAppendEpoch(nextEpoch)
    if (syncImmediately && displayedLen !== markdown.length) {
      setDisplayedLen(markdown.length)
    }
  } else if (syncImmediately && displayedLen !== markdown.length) {
    setDisplayedLen(markdown.length)
  }

  const targetRef = useRef(markdown)
  const streamingRef = useRef(streaming)
  const reducedMotionRef = useRef(reducedMotion)
  const displayedRef = useRef(markdown.length)
  const lastMeasuredLenRef = useRef(markdown.length)
  const lastArriveAtRef = useRef(0)
  const emaCpsRef = useRef(0)
  const paceRef = useRef<StreamPace>('normal')
  const rafRef = useRef(0)
  const lastStepAtRef = useRef(0)

  useEffect(() => {
    const now = performance.now()
    const deltaChars = markdown.length - lastMeasuredLenRef.current
    if (streaming && deltaChars > 0 && lastArriveAtRef.current > 0) {
      const dt = Math.max(16, now - lastArriveAtRef.current)
      const next = nextStreamPace(paceRef.current, emaCpsRef.current, deltaChars, dt)
      emaCpsRef.current = next.emaCps
      if (next.pace !== paceRef.current) {
        paceRef.current = next.pace
        setPace(next.pace)
      }
    }
    if (deltaChars !== 0) {
      lastMeasuredLenRef.current = markdown.length
      lastArriveAtRef.current = now
    }
    targetRef.current = markdown
    streamingRef.current = streaming
    reducedMotionRef.current = reducedMotion
    displayedRef.current = effectiveLen

    if (!streaming && displayedRef.current >= markdown.length) {
      emaCpsRef.current = 0
      if (paceRef.current !== 'normal') {
        paceRef.current = 'normal'
        setPace('normal')
      }
      return
    }

    if (
      reducedMotion ||
      isPageHidden() ||
      displayedRef.current >= markdown.length ||
      rafRef.current !== 0
    ) {
      return
    }

    lastStepAtRef.current = now
    const tick = (frameNow: number): void => {
      rafRef.current = 0
      const target = targetRef.current
      if (reducedMotionRef.current || isPageHidden()) {
        displayedRef.current = target.length
        setDisplayedLen(target.length)
        return
      }
      const elapsed = frameNow - lastStepAtRef.current
      if (elapsed < streamStepMs() && displayedRef.current < target.length) {
        rafRef.current = requestAnimationFrame(tick)
        return
      }
      lastStepAtRef.current = frameNow
      const nextLen = computeSmoothStep(target, displayedRef.current, elapsed, streamingRef.current)
      if (nextLen !== displayedRef.current) {
        displayedRef.current = nextLen
        setDisplayedLen(nextLen)
      }
      if (nextLen < target.length) {
        rafRef.current = requestAnimationFrame(tick)
      } else if (!streamingRef.current) {
        emaCpsRef.current = 0
        if (paceRef.current !== 'normal') {
          paceRef.current = 'normal'
          setPace('normal')
        }
      }
    }
    rafRef.current = requestAnimationFrame(tick)
  }, [markdown, streaming, effectiveLen, reducedMotion])

  useEffect(() => {
    return () => {
      if (rafRef.current !== 0) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = 0
      }
    }
  }, [])

  const draining = effectiveLen < markdown.length
  const text = draining ? markdown.slice(0, effectiveLen) : markdown
  return { text, draining, pace, appendEpoch: nextEpoch }
}
