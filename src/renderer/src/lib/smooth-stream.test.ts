import { afterEach, describe, expect, it } from 'vitest'
import {
  _resetConcurrentStreamsForTests,
  alignStreamCut,
  computeSmoothStep,
  nextStreamPace,
  registerActiveStream,
  STREAM_STEP_MS,
  unregisterActiveStream,
} from '../features/session/markdown/smooth-stream'

describe('自适应 TPS 流式输出平滑器', () => {
  it('alignStreamCut 不劈断 UTF-16 Emoji 代理对、英文单词和连续 Markdown 定界符', () => {
    const emojiText = '状态正常🚀继续输出'
    // 索引 5 恰好落在 🚀 高代理字节后，应自动向后对齐到完整 Emoji
    expect(alignStreamCut(emojiText, 0, 5)).toBe(6)

    const wordText = 'hello implementation world'
    // 落在 "implementation" 中间时自动补全到词尾（空格前）
    expect(alignStreamCut(wordText, 0, 10)).toBe(20)

    const fenceText = '示例：\n```typescript\nconst a = 1\n```'
    // 落在前两个反引号处时应补全整段 ``` 标记
    expect(alignStreamCut(fenceText, 0, 5)).toBe(7)
  })

  it('低 TPS 小增量一步直出，突发 100 字大块拆为多帧匀速展开且高 TPS 滞后受控', () => {
    // 慢速吐字（3 字以内）零多余延迟
    expect(computeSmoothStep('你好世界', 1, STREAM_STEP_MS, true)).toBe(4)

    // 突发 100 汉字大块：按比例平滑展开（不会一帧硬蹦 100 字，也不会慢吞吞拖几秒）
    const burst = '这是一段用于测试高并发流式输出平滑效果的中文示例文本。'.repeat(4)
    let cursor = 0
    const steps: number[] = []
    while (cursor < burst.length && steps.length < 30) {
      const next = computeSmoothStep(burst, cursor, STREAM_STEP_MS, true)
      steps.push(next - cursor)
      cursor = next
    }
    expect(cursor).toBe(burst.length)
    expect(steps.length).toBeGreaterThanOrEqual(4)
    expect(steps.length).toBeLessThanOrEqual(20)
    expect(steps[0]!).toBeLessThan(burst.length * 0.45)

    // 输出刚结束时，剩余 80 字尾巴在 3–5 帧内快速收尾
    let endCursor = 0
    let endSteps = 0
    while (endCursor < 80 && endSteps < 20) {
      endCursor = computeSmoothStep(burst.slice(0, 80), endCursor, STREAM_STEP_MS, false)
      endSteps++
    }
    expect(endCursor).toBe(80)
    expect(endSteps).toBeLessThanOrEqual(6)
  })

  it('nextStreamPace 在高 TPS 时升入 fast 档并在本条回复内单向锁存，避免反复重建子树', () => {
    let state: { pace: 'normal' | 'fast'; emaCps: number } = { pace: 'normal', emaCps: 0 }
    // 常规 80 chars/s 保持 normal 档
    for (let i = 0; i < 4; i++) {
      state = nextStreamPace(state.pace, state.emaCps, 4, 50)
    }
    expect(state.pace).toBe('normal')

    // 持续 500 chars/s 切到 fast
    for (let i = 0; i < 4; i++) {
      state = nextStreamPace(state.pace, state.emaCps, 25, 50)
    }
    expect(state.pace).toBe('fast')

    // 同一条流式回复内短暂降速不反复回弹重建 DOM
    for (let i = 0; i < 6; i++) {
      state = nextStreamPace(state.pace, state.emaCps, 3, 50)
    }
    expect(state.pace).toBe('fast')
  })

  afterEach(() => {
    _resetConcurrentStreamsForTests()
  })

  it('并发流式实例达到 2 个及以上时自动降级关闭逐词渐显，回落到 1 个时恢复', () => {
    const first = Symbol('pane-1')
    const second = Symbol('pane-2')
    const third = Symbol('pane-3')

    expect(registerActiveStream(first)).toBe(false)
    expect(registerActiveStream(second)).toBe(true)
    expect(registerActiveStream(third)).toBe(true)

    expect(unregisterActiveStream(third)).toBe(true)
    expect(unregisterActiveStream(second)).toBe(false)
    expect(unregisterActiveStream(first)).toBe(false)
  })
})
