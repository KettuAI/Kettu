import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HighlightResult } from '@streamdown/code'
import {
  shouldOffloadToWorker,
  WORKER_MIN_CHARS,
  WORKER_MIN_LINES,
  type CodeHighlightJob,
  type CodeHighlightJobResult,
} from '../features/session/markdown/code-highlight-shared'
import {
  _codePluginCacheForTests,
  createCodePlugin,
} from '../features/session/markdown/code-plugin'

class FakeWorker {
  onmessage: ((event: MessageEvent<CodeHighlightJobResult>) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  readonly posted: CodeHighlightJob[] = []
  terminated = false
  private onPostWaiters: (() => void)[] = []

  postMessage(data: CodeHighlightJob): void {
    this.posted.push(data)
    for (const resolve of this.onPostWaiters.splice(0)) resolve()
  }

  waitForPost(count: number): Promise<void> {
    if (this.posted.length >= count) return Promise.resolve()
    return new Promise((resolve) => {
      const check = () => {
        if (this.posted.length >= count) resolve()
        else this.onPostWaiters.push(check)
      }
      this.onPostWaiters.push(check)
    })
  }

  reply(payload: CodeHighlightJobResult): void {
    this.onmessage?.({ data: payload } as MessageEvent<CodeHighlightJobResult>)
  }

  crash(): void {
    this.onerror?.(new Event('error'))
  }

  terminate(): void {
    this.terminated = true
  }
}

afterEach(() => {
  _codePluginCacheForTests.clear()
})

describe('Shiki 代码高亮插件与轻核 Web Worker 卸载', () => {
  it('shouldOffloadToWorker 精准区分小代码块与需要卸载的大代码块', () => {
    const small = 'const x = 1\n'.repeat(20)
    expect(shouldOffloadToWorker(small)).toBe(false)

    const manyLines = 'const x = 1\n'.repeat(WORKER_MIN_LINES)
    expect(shouldOffloadToWorker(manyLines)).toBe(true)

    const longSingleLine = 'a'.repeat(WORKER_MIN_CHARS)
    expect(shouldOffloadToWorker(longSingleLine)).toBe(true)
  })

  it('未命中缓存的静态大代码块按需附带语言/主题 JSON 卸载至 Worker，同语言二次派发不重复传输', async () => {
    const worker = new FakeWorker()
    _codePluginCacheForTests.setWorkerFactory(() => worker as unknown as Worker)

    const plugin = createCodePlugin()
    const bigCode1 = Array.from(
      { length: WORKER_MIN_LINES + 5 },
      (_, i) => `const v${i} = ${i}`,
    ).join('\n')
    const cb1 = vi.fn()
    const cb2 = vi.fn()

    // 同一大块连续两次请求合并成 1 条 Worker 任务
    expect(
      plugin.highlight(
        { code: bigCode1, language: 'ts', themes: ['github-light', 'github-dark'] },
        cb1,
      ),
    ).toBeNull()
    expect(
      plugin.highlight(
        { code: bigCode1, language: 'ts', themes: ['github-light', 'github-dark'] },
        cb2,
      ),
    ).toBeNull()

    await worker.waitForPost(1)
    expect(worker.posted).toHaveLength(1)
    expect(worker.posted[0]!.lang).toBe('typescript')
    expect(worker.posted[0]!.langRegs?.length).toBeGreaterThan(0)
    expect(worker.posted[0]!.themeRegs?.length).toBe(2)

    const fakeResult: HighlightResult = {
      tokens: [[{ content: 'const', offset: 0 }]],
      fg: '#000',
      bg: '#fff',
    }
    worker.reply({ id: worker.posted[0]!.id, result: fakeResult })

    expect(cb1).toHaveBeenCalledWith(fakeResult)
    expect(cb2).toHaveBeenCalledWith(fakeResult)

    // 结果已回写主线程缓存，再次请求直接同步命中且不再发往 Worker
    expect(
      plugin.highlight({
        code: bigCode1,
        language: 'ts',
        themes: ['github-light', 'github-dark'],
      }),
    ).toBe(fakeResult)
    expect(worker.posted).toHaveLength(1)

    // 第二个同语言同主题大块同步直接派发且不再重复附带 langRegs/themeRegs
    const bigCode2 = `${bigCode1}\nconst extra = true`
    const cb3 = vi.fn()
    expect(
      plugin.highlight(
        { code: bigCode2, language: 'ts', themes: ['github-light', 'github-dark'] },
        cb3,
      ),
    ).toBeNull()
    expect(worker.posted).toHaveLength(2)
    expect(worker.posted[1]!.langRegs).toBeUndefined()
    expect(worker.posted[1]!.themeRegs).toBeUndefined()
  })

  it('小代码块与流式增量块保留在主线程执行，不发往 Worker', async () => {
    const worker = new FakeWorker()
    _codePluginCacheForTests.setWorkerFactory(() => worker as unknown as Worker)

    const plugin = createCodePlugin()
    const smallCode = 'const a = 1\nconst b = 2'
    const smallDone = new Promise<HighlightResult>((resolve) => {
      const immediate = plugin.highlight(
        { code: smallCode, language: 'ts', themes: ['github-light', 'github-dark'] },
        resolve,
      )
      if (immediate) resolve(immediate)
    })
    const smallResult = await smallDone
    expect(smallResult.tokens.length).toBe(2)
    expect(worker.posted).toHaveLength(0)

    // 流式输出的大代码块同样保留主线程走 streamPrefixes 增量缓存
    const streamingBig = Array.from(
      { length: WORKER_MIN_LINES + 2 },
      (_, i) => `const line${i} = ${i}`,
    ).join('\n')
    const streamRes = plugin.highlight({
      code: streamingBig,
      language: 'ts',
      themes: ['github-light', 'github-dark'],
      isIncomplete: true,
    })
    expect(streamRes).not.toBeNull()
    expect(worker.posted).toHaveLength(0)

    // 流式刚刚收尾（命中 streamPrefixes）时直接主线程同步复用前缀，绝不回退 Worker 闪烁
    const finished = plugin.highlight(
      {
        code: `${streamingBig}\n// done`,
        language: 'ts',
        themes: ['github-light', 'github-dark'],
        isIncomplete: false,
      },
      vi.fn(),
    )
    expect(finished).not.toBeNull()
    expect(worker.posted).toHaveLength(0)
  })

  it('Worker 异常崩溃时自动销毁并回退至主线程完成高亮回调', async () => {
    const worker = new FakeWorker()
    _codePluginCacheForTests.setWorkerFactory(() => worker as unknown as Worker)

    const plugin = createCodePlugin()
    const bigCode = Array.from({ length: WORKER_MIN_LINES + 2 }, (_, i) => `let n${i} = ${i}`).join(
      '\n',
    )
    const fallbackResult = await new Promise<HighlightResult>((resolve) => {
      const immediate = plugin.highlight(
        { code: bigCode, language: 'js', themes: ['github-light', 'github-dark'] },
        resolve,
      )
      expect(immediate).toBeNull()
      void worker.waitForPost(1).then(() => {
        worker.crash()
      })
    })

    expect(worker.terminated).toBe(true)
    expect(fallbackResult.tokens.length).toBe(WORKER_MIN_LINES + 2)
  })
})
