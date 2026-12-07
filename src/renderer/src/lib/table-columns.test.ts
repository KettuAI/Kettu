import { describe, expect, it } from 'vitest'
import {
  applyTableColumnMarks,
  numericColumns,
  proseColumnKinds,
  proseColumns,
  tableColumnLayouts,
  tableSize,
} from '../features/session/markdown/table-columns'

type HastNode = NonNullable<Parameters<typeof tableColumnLayouts>[0]>

function text(value: string): HastNode {
  return { type: 'text', value }
}

function el(
  tagName: string,
  children: HastNode[] = [],
  properties?: Record<string, unknown>,
): HastNode {
  return { type: 'element', tagName, children, ...(properties ? { properties } : {}) }
}

function code(value: string): HastNode {
  return el('code', [text(value)])
}

function link(label: string, href = '#'): HastNode {
  return el('a', [text(label)], { href })
}

function makeTable(headers: HastNode[][], rows: HastNode[][][]): HastNode {
  return el('table', [
    el('thead', [
      el(
        'tr',
        headers.map((children) => el('th', children)),
      ),
    ]),
    el(
      'tbody',
      rows.map((cells) =>
        el(
          'tr',
          cells.map((children) => el('td', children)),
        ),
      ),
    ),
  ])
}

/** 构造模拟单元格对象，用于验证 applyTableColumnMarks 对属性和 CSS 变量的幂等写入与清理。 */
function mockCell(tagName: 'TH' | 'TD') {
  const attrs = new Map<string, string>()
  const styles = new Map<string, string>()
  return {
    tagName,
    attrs,
    styles,
    style: {
      getPropertyValue(name: string) {
        return styles.get(name) ?? ''
      },
      setProperty(name: string, value: string) {
        styles.set(name, value)
      },
      removeProperty(name: string) {
        const prev = styles.get(name) ?? ''
        styles.delete(name)
        return prev
      },
    },
    hasAttribute(name: string) {
      return attrs.has(name)
    },
    getAttribute(name: string) {
      return attrs.get(name) ?? null
    },
    setAttribute(name: string, value: string) {
      attrs.set(name, value)
    },
    removeAttribute(name: string) {
      attrs.delete(name)
    },
    toggleAttribute(name: string, force?: boolean) {
      const next = force ?? !attrs.has(name)
      if (next) attrs.set(name, '')
      else attrs.delete(name)
      return next
    },
  }
}

describe('Markdown 表格列宽分类与标记（#3060 / #4357）', () => {
  it('正确识别 #4357 复现表：无空格双文件引用列可折行、多 inline-code + hash 列获得宽保底', () => {
    const table = makeTable(
      [
        [text('底图对')],
        [text('大小 / SHA-256（前 16）')],
        [text('坐标带')],
        [text('预设原生实体（_common.SP）')],
      ],
      [
        [
          [code('elec_blank_a.dwg'), text('/'), code('elec_blank_b.dwg')],
          [
            code('38224'),
            text(' B '),
            code('e3f94494cdc80bef'),
            text(' / '),
            code('38224'),
            text(' B '),
            code('7f26b40fe27d1318'),
          ],
          [code('(0,0)'), text(' / '), code('(500000,500000)')],
          [
            text('0 实体（'),
            code('pmbx'),
            text(' 默认层与大量说明文字，验证多列超宽表格的列宽分配与横向滚动效果）'),
          ],
        ],
        [
          [code('elec_indoor_a.dwg'), text('/'), code('elec_indoor_b.dwg')],
          [
            code('68630'),
            text(' B '),
            code('be9050ff1553d209'),
            text(' / '),
            code('52598'),
            text(' B '),
            code('631b62b4b6e1e712'),
          ],
          [code('(0,0)'), text(' / '), code('(+50000,+50000)')],
          [text('14 实体（11 组），含配电箱与管线标注等补充信息')],
        ],
      ],
    )

    expect(tableSize(table)).toEqual({ rows: 2, columns: 4 })
    const layouts = tableColumnLayouts(table)

    // 第 1 列：两个文件引用芯片中间仅留 `/` 无空格，应判定为 compact 且最小宽足以完整放下一枚芯片。
    expect(layouts.get(0)).toEqual({ prose: 'compact', minWidthEm: 15, wrapHeader: false })

    // 第 2 列：多组 `大小 B hash / 大小 B hash` 应升级为 wide 且最小宽足以在一行容下完整单组。
    expect(layouts.get(1)?.prose).toBe('wide')
    expect(layouts.get(1)?.minWidthEm).toBeGreaterThanOrEqual(20)

    // 第 3 列：坐标带应保持 compact 且足以容下最宽坐标片段而不劈断。
    expect(layouts.get(2)?.prose).toBe('compact')
    expect(layouts.get(2)?.minWidthEm).toBeGreaterThanOrEqual(13)

    // 第 4 列：长中文说明应为 wide。
    expect(layouts.get(3)).toEqual({ prose: 'wide', minWidthEm: 18, wrapHeader: false })
  })

  it('向表头与正文单元格同步应用 data-prose 与 --table-col-min，不再出现表头不换行错位', () => {
    const table = makeTable(
      [[text('底图对')], [text('大小 / SHA-256（前 16）')]],
      [
        [
          [code('elec_blank_a.dwg'), text('/'), code('elec_blank_b.dwg')],
          [
            code('38224'),
            text(' B '),
            code('e3f94494cdc80bef'),
            text(' / '),
            code('38224'),
            text(' B '),
            code('7f26b40fe27d1318'),
          ],
        ],
      ],
    )

    const layouts = tableColumnLayouts(table)
    const th0 = mockCell('TH')
    const th1 = mockCell('TH')
    const td0 = mockCell('TD')
    const td1 = mockCell('TD')

    applyTableColumnMarks(
      { rows: [{ cells: [th0, th1] }, { cells: [td0, td1] }] },
      numericColumns(table),
      layouts,
    )

    // 表头与正文应获得完全一致的 data-prose 与 --table-col-min。
    expect(th0.getAttribute('data-prose')).toBe('compact')
    expect(td0.getAttribute('data-prose')).toBe('compact')
    expect(th0.style.getPropertyValue('--table-col-min')).toBe(
      td0.style.getPropertyValue('--table-col-min'),
    )
    expect(th1.getAttribute('data-prose')).toBe('wide')
    expect(td1.getAttribute('data-prose')).toBe('wide')
    expect(th1.style.getPropertyValue('--table-col-min')).toBe('21em')
    expect(td1.style.getPropertyValue('--table-col-min')).toBe('21em')
    expect(th0.hasAttribute('data-header-wrap')).toBe(false)
    expect(th1.hasAttribute('data-header-wrap')).toBe(false)
  })

  it('正文为短数字但表头较长时仅标记表头换行，不强行拉宽正文数值列', () => {
    const table = makeTable(
      [[text('项目')], [text('预设原生实体总数（含默认层）')]],
      [
        [[text('alpha')], [text('0')]],
        [[text('beta')], [text('14')]],
      ],
    )

    const numeric = numericColumns(table)
    const layouts = tableColumnLayouts(table)
    expect(numeric).toEqual([1])
    expect(layouts.get(0)).toBeUndefined()
    expect(layouts.get(1)).toEqual({ prose: null, minWidthEm: null, wrapHeader: true })

    const th0 = mockCell('TH')
    const th1 = mockCell('TH')
    const td0 = mockCell('TD')
    const td1 = mockCell('TD')

    applyTableColumnMarks(
      { rows: [{ cells: [th0, th1] }, { cells: [td0, td1] }] },
      numeric,
      layouts,
    )

    expect(th1.hasAttribute('data-numeric')).toBe(true)
    expect(td1.hasAttribute('data-numeric')).toBe(true)
    expect(th1.hasAttribute('data-header-wrap')).toBe(true)
    expect(td1.hasAttribute('data-header-wrap')).toBe(false)
    expect(th1.hasAttribute('data-prose')).toBe(false)
    expect(td1.hasAttribute('data-prose')).toBe(false)
    expect(th1.style.getPropertyValue('--table-col-min')).toBe('')
  })

  it('短键值表与极短双文件引用保持紧凑不误判为 prose', () => {
    const table = makeTable(
      [[text('参数')], [text('文件对')], [text('耗时')]],
      [
        [[code('port')], [code('a.ts'), text('/'), code('b.ts')], [text('12 ms')]],
        [[code('host')], [code('c.ts'), text('/'), code('d.ts')], [text('24 ms')]],
      ],
    )

    expect(numericColumns(table)).toEqual([2])
    expect(proseColumns(table)).toEqual([])
    expect(tableColumnLayouts(table).size).toBe(0)
  })

  it('多个链接无空格拼接与超长无空格路径均可折行且最小宽正确封顶', () => {
    const table = makeTable(
      [[text('文档对')], [text('超长路径')]],
      [
        [
          [link('architecture_guide.md'), text('/'), link('deployment_notes.md')],
          [
            code(
              'src/renderer/src/features/session/markdown/very-long-component-name-implementation.tsx',
            ),
          ],
        ],
      ],
    )

    const layouts = tableColumnLayouts(table)
    expect(proseColumnKinds(table).get(0)).toBe('compact')
    expect(layouts.get(0)?.minWidthEm).toBeGreaterThanOrEqual(15)
    expect(layouts.get(1)).toEqual({ prose: 'wide', minWidthEm: 21, wrapHeader: false })
  })

  it('列状态变化后 applyTableColumnMarks 会清理旧属性与 --table-col-min', () => {
    const th = mockCell('TH')
    const td = mockCell('TD')
    const dom = { rows: [{ cells: [th] }, { cells: [td] }] }

    applyTableColumnMarks(
      dom,
      [],
      new Map([[0, { prose: 'wide', minWidthEm: 20, wrapHeader: false }]]),
    )
    expect(th.getAttribute('data-prose')).toBe('wide')
    expect(td.style.getPropertyValue('--table-col-min')).toBe('20em')

    applyTableColumnMarks(
      dom,
      [0],
      new Map([[0, { prose: null, minWidthEm: null, wrapHeader: true }]]),
    )
    expect(th.hasAttribute('data-prose')).toBe(false)
    expect(td.hasAttribute('data-prose')).toBe(false)
    expect(th.style.getPropertyValue('--table-col-min')).toBe('')
    expect(td.style.getPropertyValue('--table-col-min')).toBe('')
    expect(th.hasAttribute('data-header-wrap')).toBe(true)
    expect(td.hasAttribute('data-header-wrap')).toBe(false)
    expect(td.hasAttribute('data-numeric')).toBe(true)
  })
})
