import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

interface IslandGeneratorModule {
  renderMarks: (root: string) => Promise<{
    marks: Record<string, string>
    tokens: Record<string, string>
  }>
}

describe('native/island/generate.mjs', () => {
  it('renders every agent mark into standalone SVG including default-imported ESM icons', async () => {
    // 动态加载生成脚本，校验所有 Agent 图标（含使用子路径默认导入的 minion 图标）都能正常生成独立 SVG
    const mod = (await import(
      pathToFileURL(join(REPO_ROOT, 'native/island/generate.mjs')).href
    )) as IslandGeneratorModule
    const { marks, tokens } = await mod.renderMarks(REPO_ROOT)

    expect(Object.keys(marks).length).toBeGreaterThan(20)
    expect(tokens['--attention']).toMatch(/^#[0-9a-f]{6}$/i)

    for (const [harness, svg] of Object.entries(marks)) {
      expect(svg, `mark ${harness} 应为完整 SVG`).toMatch(/^<svg\b[^>]*>.*<\/svg>$/s)
      expect(svg, `mark ${harness} 不应残留未解析的 CSS 变量`).not.toContain('var(--')
      expect(svg, `mark ${harness} 不应残留 currentColor`).not.toContain('currentColor')
    }

    // 显式回归检查：minion 通过默认导入 @hugeicons/core-free-icons/AiProgrammingIcon 渲染图形路径
    expect(marks.minion).toContain('<path')
  })
})
