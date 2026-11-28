import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Streamdown, type ExtraProps } from 'streamdown'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}))

vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => children ?? null,
  TooltipTrigger: ({ render, children }: { render?: ReactNode; children?: ReactNode }) =>
    render ?? children ?? null,
  TooltipContent: () => null,
}))

import { cjkPlugin } from './cjk-plugin'
import { MarkdownTable } from './markdown-table'
import { remarkPlugins } from './remark'
import {
  applyTableColumnMarks,
  numericColumns,
  proseColumnKinds,
  proseColumns,
  tableSize,
} from './table-columns'

const RENDERER_SRC = path.resolve(import.meta.dirname, '../../..')
const readRendererFile = (rel: string): string => readFileSync(path.join(RENDERER_SRC, rel), 'utf8')

type TableHast = Parameters<typeof proseColumnKinds>[0]

function parseTableNode(markdown: string): { html: string; node: TableHast } {
  let captured: TableHast
  const html = renderToStaticMarkup(
    createElement(
      Streamdown,
      {
        mode: 'streaming',
        parseIncompleteMarkdown: false,
        plugins: { cjk: cjkPlugin },
        remarkPlugins,
        components: {
          table: (props: React.ComponentProps<'table'> & ExtraProps) => {
            captured = props.node as TableHast
            return createElement(MarkdownTable, props)
          },
        },
        linkSafety: { enabled: false },
        controls: false,
      },
      markdown,
    ),
  )
  return { html, node: captured }
}

describe('markdown table column sizing and horizontal scroll layout', () => {
  it('classifies a 4-column PR summary table with long Chinese prose and inline code as wide', () => {
    const markdown = [
      '| PR | 改动内容 | 涉及文件 | 验证结果 |',
      '| --- | --- | --- | --- |',
      '| `#3103` | 修复关闭云服务或登录态尚未就绪时 Community 页面闪现错误状态的问题，补齐降级提示和重试入口 | `src/renderer/src/features/marketplace/community.tsx`、`src/renderer/src/stores/account.ts` | `pnpm typecheck` 通过；`vitest run src/renderer/src/features/marketplace/community.test.ts` 12/12 通过 |',
      '| `#3101` | 为 xterm WebGL 渲染器补丁字体简写属性解析，避免包含连字符或引号的字体族在初始化阶段抛错 | `patches/@xterm__addon-webgl@0.19.0.patch`、`src/renderer/src/features/terminal/xterm-registry.ts` | `pnpm typecheck` 通过；手动验证浅色与深色主题下终端字体渲染正常 |',
    ].join('\n')

    const { html, node } = parseTableNode(markdown)

    expect(tableSize(node)).toEqual({ rows: 2, columns: 4 })
    expect(numericColumns(node)).toEqual([])
    expect(proseColumnKinds(node)).toEqual(
      new Map([
        [1, 'wide'],
        [2, 'wide'],
        [3, 'wide'],
      ]),
    )
    expect(proseColumns(node)).toEqual([1, 2, 3])
    expect(html).toContain('data-table-frame=""')
    expect(html).toContain('data-table-scroll=""')
    expect(html).toContain('data-streamdown="table"')
    expect(html).toContain('data-table-footer=""')
  })

  it('wraps long unbroken file paths while keeping short labels and branch names on one line', () => {
    const markdown = [
      '| ID | Branch | File | Note |',
      '| --- | --- | --- | --- |',
      '| #42 | `fix/markdown-table-narrow-layout` | `src/renderer/src/features/session/markdown/markdown-table.tsx` | Re-run tests when source files change |',
    ].join('\n')

    const { node } = parseTableNode(markdown)

    expect(proseColumnKinds(node)).toEqual(
      new Map([
        [2, 'wide'],
        [3, 'compact'],
      ]),
    )
  })

  it('handles multi-line <br> cells by separating long verification output from short tags', () => {
    const markdown = [
      '| Version | Verification |',
      '| --- | --- |',
      '| v1<br>v2 | `pnpm typecheck` passed<br>`pnpm lint` passed<br>`pnpm test` 18/18 passed |',
    ].join('\n')

    const { node } = parseTableNode(markdown)

    expect(proseColumnKinds(node)).toEqual(new Map([[1, 'wide']]))
  })

  it('keeps short label and numeric tables compact with right-aligned numeric columns', () => {
    const markdown = [
      '| Metric | Value | Delta |',
      '| --- | --- | --- |',
      '| Latency | 42 ms | -12% |',
      '| Throughput | 1,280 | +8.5% |',
    ].join('\n')

    const { node } = parseTableNode(markdown)

    expect(tableSize(node)).toEqual({ rows: 2, columns: 3 })
    expect(numericColumns(node)).toEqual([1, 2])
    expect(proseColumnKinds(node)).toEqual(new Map())
  })

  it('applies and updates data-prose and data-numeric attributes across header and body cells', () => {
    const makeCell = () => {
      const attrs = new Map<string, string>()
      return {
        attrs,
        hasAttribute: (name: string) => attrs.has(name),
        getAttribute: (name: string) => attrs.get(name) ?? null,
        setAttribute: (name: string, value: string) => {
          attrs.set(name, value)
        },
        removeAttribute: (name: string) => {
          attrs.delete(name)
        },
        toggleAttribute: (name: string, force?: boolean) => {
          const next = force ?? !attrs.has(name)
          if (next) attrs.set(name, '')
          else attrs.delete(name)
          return next
        },
      }
    }

    const headCells = [makeCell(), makeCell(), makeCell(), makeCell()]
    const bodyCells = [makeCell(), makeCell(), makeCell(), makeCell()]
    const table = { rows: [{ cells: headCells }, { cells: bodyCells }] }

    applyTableColumnMarks(
      table,
      [0],
      new Map([
        [1, 'compact'],
        [2, 'wide'],
      ]),
    )
    expect(bodyCells[0]!.hasAttribute('data-numeric')).toBe(true)
    expect(bodyCells[1]!.getAttribute('data-prose')).toBe('compact')
    expect(bodyCells[2]!.getAttribute('data-prose')).toBe('wide')
    expect(bodyCells[3]!.hasAttribute('data-prose')).toBe(false)
    expect(headCells[2]!.getAttribute('data-prose')).toBe('wide')

    // Streaming updates can upgrade a compact column to wide and clear attributes when needed.
    applyTableColumnMarks(table, [], new Map([[1, 'wide']]))
    expect(bodyCells[0]!.hasAttribute('data-numeric')).toBe(false)
    expect(bodyCells[1]!.getAttribute('data-prose')).toBe('wide')
    expect(bodyCells[2]!.hasAttribute('data-prose')).toBe(false)
  })

  it('keeps horizontal scroll containment, readable cell floors, inline-code wrapping, and bottom clearance', () => {
    const globals = readRendererFile('styles/globals.css')
    const sessionCss = readRendererFile('styles/session.css')
    const thread = readRendererFile('features/session/thread.tsx')
    const jump = readRendererFile('features/session/jump-to-latest.tsx')

    // Ancestors and scroll container keep min-width: 0 / max-width: 100% so wide tables scroll
    // instead of overflowing or clipping the rightmost column.
    expect(globals).toMatch(/\.markdown\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/s)
    expect(globals).toMatch(/&\s*>\s*\.markdown-chunk\s*\{[^}]*min-width:\s*0;/s)
    expect(globals).toMatch(/&\s*\[data-table-frame\]\s*\{[^}]*max-width:\s*100%;/s)
    expect(globals).toMatch(
      /&\s*\[data-table-scroll\]\s*\{[^}]*max-width:\s*100%;[^}]*overflow-x:\s*auto;/s,
    )
    expect(sessionCss).toMatch(
      /\.ks-answer\s*:is\(\.ui-ansc__card,\s*\.ui-ansc__body,\s*\.ui-ansc__inner,\s*\.ui-ansc__answer\)\s*\{[^}]*min-width:\s*0;/s,
    )

    // Prose cells keep readable floors and allow inline code/file refs to wrap cleanly.
    expect(globals).toMatch(
      /&\s*\[data-streamdown='table-cell'\]\[data-prose\]\s*\{[^}]*min-width:\s*12em;[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/s,
    )
    expect(globals).toMatch(
      /&\s*\[data-streamdown='table-cell'\]\[data-prose='wide'\]\s*\{[^}]*min-width:\s*17em;/s,
    )
    expect(globals).toMatch(
      /&\s*\[data-streamdown='table-cell'\]\[data-prose\]\s*:is\(\[data-streamdown='inline-code'\],\s*\[data-file-ref\]\)\s*\{[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/s,
    )

    // Thread bottom padding (pb-14 = 56px) clears the floating JumpToLatest button
    // (bottom-3 = 12px + size-[34px] = 46px) so scrolled-to-bottom tables are not obscured.
    const contentMatch = thread.match(/ks-thread__column[^"]*pb-(\d+)/)
    expect(contentMatch).not.toBeNull()
    const bottomPaddingPx = Number(contentMatch![1]) * 4
    expect(jump).toContain('size-[34px]')
    expect(jump).toContain('data-[direction=end]:bottom-3')
    const jumpClearancePx = 34 + 12
    expect(bottomPaddingPx).toBeGreaterThan(jumpClearancePx)
  })
})
