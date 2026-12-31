import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { resolveSmoothStreamSync } from '@shared/stream-prefix'
import { HALF_BEAT_MS, untilHalfBeat } from '@renderer/lib/beat'
import { isPageHidden } from '@renderer/lib/page-visibility'
import { usePrefersReducedMotion } from '@renderer/stores/settings'
import { handOver, type Handover } from './reveal-marks'

/**
 * How long prose is left alone before more goes to the Markdown renderer, longest first. Each time
 * the block being written is parsed, laid out and painted again, so text goes over in small batches
 * and the reveal plays each one out until the next is there (`reveal-motion.ts`). Every step is a
 * whole number of half beats, so that all that moves is drawn in the same frames.
 */
const PROSE_STEPS_MS = [3 * HALF_BEAT_MS, 2 * HALF_BEAT_MS]
/** The step for what grows without a reveal, such as code, and for a very fast reply. */
const STREAM_STEP_MS = HALF_BEAT_MS
/** At most about a line of text at once, or a fast reply would move the thread on in jerks. */
const STEP_CHARS = 48
/** A step may come this much early, as timers do not fire to the millisecond. */
const EARLY_MS = 4
/**
 * The step while the user types. Each one parses, lays out and paints the end of the reply, which
 * on a busy computer leaves too little of the main thread for the keys.
 */
const TYPING_STEP_MS = 4 * HALF_BEAT_MS
/** How long after the last key the reply goes back to its usual step. */
const TYPING_HOLD_MS = 400
/**
 * What takes long to draw, such as a long table on a slow computer, is drawn less often, so that it
 * leaves the window at least three quarters of its time for everything else.
 */
const REST_PER_DRAW = 4
const LONGEST_STEP_MS = 16 * HALF_BEAT_MS

let lastInputAt = -Infinity
if (typeof document !== 'undefined') {
  // Fired for every key that changes text, in any field, an input method's pre-edit included.
  document.addEventListener('beforeinput', () => (lastInputAt = performance.now()), {
    capture: true,
    passive: true,
  })
}

/** 流式进行时的目标追赶时间常数：突发大块在 ~115ms 内平滑展开，高 TPS 下最大视觉滞后锁死在 ~120ms 左右。 */
const TARGET_LAG_MS = 115
/** 输出刚刚结束时的快速收尾时间常数，确保 2–3 帧内柔和播完剩余尾巴不拖沓。 */
const FINISH_LAG_MS = 55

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
  const clampedDt = Math.min(TARGET_LAG_MS, Math.max(12, dtMs))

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

/** Where the text shown ends: the start of its last line, and the fence it is in, if any. */
interface Tail {
  line: number
  fence: string | null
}

const FENCE_MARK = /^\s*(?:(?:[>*+-]|\d+[.)])\s+)*(`{3,}|~{3,}|\$\$)(.*)$/

/**
 * Whether the reply is writing code or a formula, which grow without a reveal and so in small
 * steps. A wrong guess only changes the pace.
 */
function inFence(tail: Tail, text: string, shown: number): boolean {
  for (;;) {
    const stop = text.indexOf('\n', tail.line)
    if (stop === -1 || stop >= shown) return tail.fence !== null
    const mark = FENCE_MARK.exec(text.slice(tail.line, stop))
    if (tail.fence !== null) {
      if (mark?.[1]!.startsWith(tail.fence)) tail.fence = null
    } else if (mark && !mark[2]!.includes(mark[1]!)) {
      tail.fence = mark[1]!
    }
    tail.line = stop + 1
  }
}

/** How long the text shown last is left alone, given how much is waiting. */
function stepMs(tail: Tail, text: string, shown: number, drawMs: number): number {
  const least = Math.min(LONGEST_STEP_MS, drawMs * REST_PER_DRAW)
  if (performance.now() - lastInputAt < TYPING_HOLD_MS) return Math.max(least, TYPING_STEP_MS)
  if (inFence(tail, text, shown)) return Math.max(least, STREAM_STEP_MS)
  const waiting = text.length - shown
  for (const step of PROSE_STEPS_MS) {
    if ((waiting * step) / TARGET_LAG_MS <= STEP_CHARS) return Math.max(least, step)
  }
  return Math.max(least, STREAM_STEP_MS)
}

export interface SmoothStreamOptions {
  /** Upstream lineage token shared across pure append updates. */
  textLineage?: symbol
  /** Pre-subscribed reduced-motion flag to avoid duplicate store subscriptions. */
  reducedMotion?: boolean
}

/**
 * 流式文本平滑器：
 * - 历史消息或切换会话时已有的文本首帧直接完整显示，绝不重播打字机；
 * - 仅对流式过程中新到达的文本增量做比例平滑释放，消除突发大块导致的整段跳行与特效脱节；
 * - 窗口隐藏或启用“减少动态效果”时零缓冲直通，无后台 rAF 消耗。
 *
 * `handover` says when the text last released is played out, for the reveal.
 */
export function useSmoothStream(
  markdown: string,
  streaming: boolean,
  options?: SmoothStreamOptions,
): {
  text: string
  draining: boolean
  appendEpoch: number
  handover: RefObject<Handover>
} {
  const subscribedReducedMotion = usePrefersReducedMotion()
  const reducedMotion = options?.reducedMotion ?? subscribedReducedMotion
  const textLineage = options?.textLineage

  // 挂载瞬间已存在的文本直接视为已展示，避免打开历史或中途切入会话时重播。
  const [prevTarget, setPrevTarget] = useState(markdown)
  const [prevLineage, setPrevLineage] = useState(textLineage)
  const [displayedLen, setDisplayedLen] = useState(() => markdown.length)
  const [appendEpoch, setAppendEpoch] = useState(0)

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
  } else if (syncImmediately ? displayedLen !== markdown.length : displayedLen > markdown.length) {
    setDisplayedLen(markdown.length)
  }

  const targetRef = useRef(markdown)
  const streamingRef = useRef(streaming)
  const reducedMotionRef = useRef(reducedMotion)
  const displayedRef = useRef(markdown.length)
  const handover = useRef<Handover>({ pass: 0, start: 0, over: 0, chars: 0, taken: 0 })
  const tailRef = useRef<Tail & { epoch: number }>({ line: 0, fence: null, epoch: 0 })
  const handedAtRef = useRef(-Infinity)
  const drawRef = useRef({ since: 0, ms: 0 })
  const leftRef = useRef(false)
  const timerRef = useRef(0)

  useLayoutEffect(() => {
    // What was written while another session was open stands there at once.
    if (leftRef.current) setDisplayedLen(Infinity)
    return () => {
      leftRef.current = true
    }
  }, [])

  useLayoutEffect(() => {
    const draw = drawRef.current
    if (draw.since === 0) return
    // One slow draw may be chance, such as a font loading: its weight is gone after a few steps.
    draw.ms = Math.max(performance.now() - draw.since, draw.ms / 2)
    draw.since = 0
  }, [displayedLen])

  useEffect(() => {
    targetRef.current = markdown
    streamingRef.current = streaming
    reducedMotionRef.current = reducedMotion
    displayedRef.current = effectiveLen
    if (tailRef.current.epoch !== nextEpoch) {
      tailRef.current = { line: 0, fence: null, epoch: nextEpoch }
    }
    if (reducedMotion || isPageHidden() || effectiveLen >= markdown.length) return

    const plan = (): void => {
      const step = stepMs(
        tailRef.current,
        targetRef.current,
        displayedRef.current,
        drawRef.current.ms,
      )
      const now = performance.now()
      const due = Math.max(now, handedAtRef.current + step - EARLY_MS)
      clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(release, untilHalfBeat(now, due))
    }
    const release = (): void => {
      timerRef.current = 0
      const now = performance.now()
      const target = targetRef.current
      const shown = displayedRef.current
      if (reducedMotionRef.current || isPageHidden()) {
        displayedRef.current = target.length
        setDisplayedLen(target.length)
        return
      }
      if (shown >= target.length) return
      const step = stepMs(tailRef.current, target, shown, drawRef.current.ms)
      const elapsed = now - handedAtRef.current
      // More has arrived than one step takes: it waits until the next one is due.
      if (elapsed < step - EARLY_MS) {
        plan()
        return
      }
      const next = computeSmoothStep(target, shown, Math.min(elapsed, step), streamingRef.current)
      handedAtRef.current = now
      displayedRef.current = next
      drawRef.current.since = now
      handOver(handover.current, now, step, next - shown)
      // By itself React commits this in a later task, often a frame after what else moves.
      flushSync(() => setDisplayedLen(next))
      if (next < target.length) plan()
    }
    plan()
  }, [markdown, streaming, effectiveLen, reducedMotion, nextEpoch])

  useEffect(() => {
    return () => {
      clearTimeout(timerRef.current)
      timerRef.current = 0
    }
  }, [])

  const draining = effectiveLen < markdown.length
  const text = draining ? markdown.slice(0, effectiveLen) : markdown
  return { text, draining, appendEpoch: nextEpoch, handover }
}
