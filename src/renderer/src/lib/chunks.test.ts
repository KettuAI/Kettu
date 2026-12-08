import { describe, expect, it } from 'vitest'
import {
  CHUNK_SIZE,
  hasFootnoteDefinition,
  parseMarkdownBlocks,
  splitIntoChunks,
} from '../features/session/markdown/chunks'

function makeLongParagraphs(prefix: string, count = 55): string {
  const parts = [prefix]
  for (let i = 0; i < count; i++) {
    parts.push(`第 ${i + 1} 段说明：这是一段用于验证长回复流式分块稳定性的常规文本内容。`.repeat(4))
  }
  return parts.join('\n\n')
}

describe('Markdown 分块与安全块切分', () => {
  it('代码与正则字符组 [^a-z0-9-]、r"[^0-9]"、`[^_]` 不再导致分块与块级缓存失效', () => {
    const samples = [
      '匹配规则：`[^a-z0-9-]` 用于过滤非法字符。',
      '```python\npattern = r"[^0-9]"\n```',
      '行内代码示例 `[^_]` 表示非下划线字符。',
    ]

    for (const sample of samples) {
      const text = makeLongParagraphs(sample)
      expect(text.length).toBeGreaterThan(CHUNK_SIZE * 2)
      expect(hasFootnoteDefinition(text)).toBe(false)

      // Streamdown 块切分应正常拆分为多个块且拼接后与原文完全一致
      const blocks = parseMarkdownBlocks(text)
      expect(blocks.length).toBeGreaterThan(10)
      expect(blocks.join('')).toBe(text)

      // 顶层分块应切出已稳定块 + 活跃尾部，不再退化成单块
      const result = splitIntoChunks(text)
      expect(result.chunks.length).toBeGreaterThan(1)
      expect(result.chunks.join('')).toBe(text)
    }
  })

  it('流式增量追加包含正则字符组时持续复用已稳定块，且兼容 CRLF 与私用区字符', () => {
    const full = makeLongParagraphs(
      '保留特殊字符 [\uE000 和正则 `[^a-z0-9-]` 混排。\r\n\r\n第二行也带 `[^_]`。',
      45,
    )
    let state = splitIntoChunks(full.slice(0, 1_200))
    expect(state.chunks).toHaveLength(1)

    let settledSnapshot: string[] | null = null
    for (let cursor = 2_400; cursor <= full.length; cursor += 1_500) {
      const partial = full.slice(0, Math.min(cursor, full.length))
      state = splitIntoChunks(partial, state)
      expect(state.chunks.join('')).toBe(partial)
      if (state.chunks.length > 1) {
        if (!settledSnapshot) {
          settledSnapshot = state.chunks.slice(0, -1)
        } else {
          // 已稳定前缀块保持原样复用，不被重切
          expect(state.chunks.slice(0, settledSnapshot.length)).toEqual(settledSnapshot)
        }
      }
    }
    state = splitIntoChunks(full, state)
    expect(state.chunks.length).toBeGreaterThan(2)
    expect(state.chunks.join('')).toBe(full)
  })

  it('围栏代码块外的真实脚注定义与链接定义保持整块合并，围栏内示例不误触发', () => {
    // 围栏代码块内演示脚注与链接定义语法，不应破坏分块
    const insideFence = makeLongParagraphs(
      '```markdown\n[^1]: 这是代码块里的脚注示例\n[ref]: https://example.com\n```',
    )
    expect(hasFootnoteDefinition(insideFence)).toBe(false)
    expect(splitIntoChunks(insideFence).chunks.length).toBeGreaterThan(1)

    // 围栏外存在真实脚注定义行时，应整体合并确保跨块脚注引用解析正确
    const realFootnote = `${makeLongParagraphs('正文引用了脚注[^note-1]。')}\n\n[^note-1]: 底部真实脚注定义`
    expect(hasFootnoteDefinition(realFootnote)).toBe(true)
    expect(parseMarkdownBlocks(realFootnote)).toEqual([realFootnote])
    expect(splitIntoChunks(realFootnote)).toEqual({ chunks: [realFootnote], retryAt: 0 })

    // 流式输出前期先分块，末尾出现真实脚注定义行时自动合回整块
    const beforeDef = makeLongParagraphs('正文引用了脚注[^1]。')
    const streamingChunks = splitIntoChunks(beforeDef)
    expect(streamingChunks.chunks.length).toBeGreaterThan(1)
    const afterDef = `${beforeDef}\n\n[^1]: 后来到达的脚注定义`
    expect(splitIntoChunks(afterDef, streamingChunks)).toEqual({ chunks: [afterDef], retryAt: 0 })

    // 围栏外存在真实链接定义行时保持整块合并
    const realLinkDef = `${makeLongParagraphs('参考 [文档][doc]。')}\n\n[doc]: https://kettu.sh`
    expect(splitIntoChunks(realLinkDef)).toEqual({ chunks: [realLinkDef], retryAt: 0 })
  })
})
