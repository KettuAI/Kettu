import { describe, expect, it } from 'vitest'
import {
  applyTableColumnMarks,
  computeWeightedTableLayout,
  pickSubrowColumns,
  SUBROW_HYSTERESIS_PX,
  type HastNode,
} from './markdown-table-columns'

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

const br = (): HastNode => el('br')
const code = (value: string): HastNode => el('code', [text(value)])
const strong = (value: string): HastNode => el('strong', [text(value)])

function makeTable(
  headers: (string | HastNode[])[],
  rows: (string | HastNode[])[][],
  cellProps?: (rowIndex: number, colIndex: number) => Record<string, unknown> | undefined,
): HastNode {
  const toChildren = (cell: string | HastNode[]) => (typeof cell === 'string' ? [text(cell)] : cell)
  return el('table', [
    el('thead', [
      el(
        'tr',
        headers.map((header) => el('th', toChildren(header))),
      ),
    ]),
    el(
      'tbody',
      rows.map((row, rowIndex) =>
        el(
          'tr',
          row.map((cell, colIndex) => el('td', toChildren(cell), cellProps?.(rowIndex, colIndex))),
        ),
      ),
    ),
  ])
}

// Minimal repro table from #6720: 4 columns with inline code and explicit <br/> line breaks.
function makeIssue6720ReproTable(): HastNode {
  return makeTable(
    ['阶段', '服务接口', '创建 / 变更的资源', 'CLI 查看命令'],
    [
      [
        [strong('前置 A'), br(), text('基础网络')],
        [code('POST /api/v1/clusters/{clusterId}/networks')],
        [
          text('集群全局静态网段（如 '),
          code('10.244.0.0/16'),
          text('）；后续给节点自动绑定路由时会读取此列表'),
        ],
        [code('ctl network summary'), br(), code('ctl network inspect 234')],
      ],
      [
        [strong('步骤 2'), br(), text('建限速策略')],
        [code('POST /api/v1/clusters/{clusterId}/rate-templates/{templateId}/quotas')],
        [
          text('模板内配额条目（'),
          code('quota <id> name <quotaName> profile <limitName>'),
          text('）；若模板已被引用则自动 '),
          code('commit'),
        ],
        [code('ctl get running-config mesh | grep -E "profile|quota|route|service"')],
      ],
      [
        [
          strong('步骤 4'),
          br(),
          text('下发/绑定节点'),
          br(),
          text('（自动建 '),
          code('endpoint'),
          text(' + '),
          code('route'),
          text('）'),
        ],
        [
          text('任一入口：'),
          br(),
          text('- 新建：'),
          code('POST /api/v1/nodes/create'),
          br(),
          text('- 转正：'),
          code('POST /api/v1/nodes/activate'),
          br(),
          text('- 修改模板：'),
          code('POST /api/v1/nodes/template'),
          text('（传 '),
          code('templateName'),
          text('）'),
        ],
        [
          text('1. 绑定关系：'),
          code('bind-node <nodeId> profile line <name>'),
          br(),
          text('2. '),
          strong('系统自动创建'),
          text('：'),
          code('endpoint-zone-a.<nodeId>:<portId>'),
          text('（1:1 对应通道）'),
          br(),
          text('3. '),
          strong('平台自动创建'),
          text('：在首个 '),
          code('endpoint'),
          text(' 下按集群当前已创建的全部静态网段增量同步 '),
          code('route'),
        ],
        [
          text('查绑定关系：'),
          br(),
          code('ctl describe interface mesh-zone-a'),
          br(),
          text('查 '),
          code('route'),
          text('：'),
          br(),
          code('ctl describe interface endpoint-zone-a.<nodeId>:1'),
        ],
      ],
    ],
  )
}

describe('pickSubrowColumns & computeWeightedTableLayout', () => {
  it('keeps the #6720 4-column table flat on wide desktop widths and demotes the heaviest prose column at default width', () => {
    const table = makeIssue6720ReproTable()

    for (const wideWidth of [900, 1016, 1200]) {
      const split = pickSubrowColumns(table, wideWidth)
      expect(split).toEqual({ mainIndices: [0, 1, 2, 3], demotedIndices: [] })

      const layout = computeWeightedTableLayout(table, wideWidth)
      expect(layout.mode).toBe('balanced-fit')
      expect(layout.tableWidthPx).toBe(wideWidth)
      expect(layout.cols).toHaveLength(4)
    }

    // Default column preset (~680px-720px) stays compact via sub-row demotion and demotes the
    // heaviest prose description column (col 2), not the trailing CLI command column (col 3).
    for (const defaultWidth of [680, 720]) {
      const split = pickSubrowColumns(table, defaultWidth)
      expect(split).toEqual({ mainIndices: [0, 1, 3], demotedIndices: [2] })

      const layout = computeWeightedTableLayout(table, defaultWidth, {
        columnIndices: split.mainIndices,
        stretchToContainer: true,
      })
      expect(layout.mode).toBe('balanced-fit')
      expect(layout.tableWidthPx).toBe(defaultWidth)
    }
  })

  it('progresses cleanly across all four layout tiers as width narrows', () => {
    const table = makeIssue6720ReproTable()

    // Tier 1: fit-natural (no wrapping needed).
    expect(pickSubrowColumns(table, 2200).demotedIndices).toEqual([])
    expect(computeWeightedTableLayout(table, 2200).mode).toBe('fit-natural')

    // Tier 2: balanced-fit (all columns stay flat at >= 16em comfortable width).
    expect(pickSubrowColumns(table, 1016).demotedIndices).toEqual([])
    const tier2 = computeWeightedTableLayout(table, 1016)
    expect(tier2.mode).toBe('balanced-fit')
    expect(tier2.tableWidthPx).toBe(1016)

    // Tier 3: sub-row demotion (main columns fit cleanly without horizontal scroll).
    const tier3Split = pickSubrowColumns(table, 680)
    expect(tier3Split.demotedIndices).toEqual([2])
    const tier3 = computeWeightedTableLayout(table, 680, {
      columnIndices: tier3Split.mainIndices,
      stretchToContainer: true,
    })
    expect(tier3.mode).toBe('balanced-fit')
    expect(tier3.tableWidthPx).toBe(680)

    // Tier 4: horizontal scroll when even remaining primary columns cannot fit a very narrow pane.
    const tier4Split = pickSubrowColumns(table, 320)
    expect(tier4Split.demotedIndices.length).toBeGreaterThan(0)
    const tier4 = computeWeightedTableLayout(table, 320, {
      columnIndices: tier4Split.mainIndices,
      stretchToContainer: true,
    })
    expect(tier4.mode).toBe('comfortable-scroll')
    expect(tier4.tableWidthPx).toBeGreaterThan(320)
  })

  it('applies a +/-24px hysteresis band around the comfortable-fit threshold to prevent resize flicker', () => {
    const table = makeIssue6720ReproTable()

    // Find the exact midpoint threshold where unprimed pickSubrowColumns flips from demoted to flat.
    let threshold = 0
    for (let w = 600; w <= 1200; w++) {
      if (pickSubrowColumns(table, w).demotedIndices.length === 0) {
        threshold = w
        break
      }
    }
    expect(threshold).toBeGreaterThan(720)
    expect(threshold).toBeLessThan(900)

    // Fresh evaluation flips cleanly at threshold.
    expect(pickSubrowColumns(table, threshold - 1).demotedIndices).toEqual([2])
    expect(pickSubrowColumns(table, threshold).demotedIndices).toEqual([])

    // Coming from flat: resists demotion down to threshold - 24, then flips at threshold - 25.
    expect(
      pickSubrowColumns(table, threshold - 1, 12.5, { previouslyDemoted: false }).demotedIndices,
    ).toEqual([])
    expect(
      pickSubrowColumns(table, threshold - SUBROW_HYSTERESIS_PX, 12.5, {
        previouslyDemoted: false,
      }).demotedIndices,
    ).toEqual([])
    expect(
      pickSubrowColumns(table, threshold - SUBROW_HYSTERESIS_PX - 1, 12.5, {
        previouslyDemoted: false,
      }).demotedIndices,
    ).toEqual([2])

    // Coming from demoted: stays demoted up to threshold + 23, then flips flat at threshold + 24.
    expect(
      pickSubrowColumns(table, threshold, 12.5, { previouslyDemoted: true }).demotedIndices,
    ).toEqual([2])
    expect(
      pickSubrowColumns(table, threshold + SUBROW_HYSTERESIS_PX - 1, 12.5, {
        previouslyDemoted: true,
      }).demotedIndices,
    ).toEqual([2])
    expect(
      pickSubrowColumns(table, threshold + SUBROW_HYSTERESIS_PX, 12.5, {
        previouslyDemoted: true,
      }).demotedIndices,
    ).toEqual([])

    // Natural-fit always returns flat regardless of previous state.
    expect(
      pickSubrowColumns(table, 2200, 12.5, { previouslyDemoted: true }).demotedIndices,
    ).toEqual([])
  })

  it('does not penalize short <br/> command columns in the trailing position', () => {
    // Trailing column has 3 short <br/> commands whose combined totalPx exceeds 175px,
    // while each individual line fits comfortably within 16em (200px).
    const table = makeTable(
      ['Stage', 'Endpoint', 'Resources', 'CLI'],
      [
        [
          'Init',
          'Long service endpoint description that wraps across multiple lines in narrow panes',
          'Detailed cluster network allocation policy and incremental route reconciliation notes',
          [code('ctl net list'), br(), code('ctl net show 1'), br(), code('ctl net stat')],
        ],
        [
          'Bind',
          'Another service endpoint description with enough text to wrap cleanly past 16em',
          'Template quota profile binding with automatic commit when referenced by any node',
          [code('ctl pod list'), br(), code('ctl pod logs a'), br(), code('ctl pod stat')],
        ],
        [
          'Sync',
          'Incremental synchronization endpoint for updating routing state across cluster zones',
          'Platform managed endpoint channel paired one-to-one with active static CIDR ranges',
          [code('ctl svc list'), br(), code('ctl svc show 2'), br(), code('ctl svc ping')],
        ],
      ],
    )

    // At 550px (below sumComfortable), col 1 or col 2 is demoted, NEVER the short <br/> CLI column (col 3).
    const split = pickSubrowColumns(table, 550)
    expect(split.demotedIndices).toHaveLength(1)
    expect(split.demotedIndices).not.toContain(3)
    expect(split.mainIndices).toContain(3)
  })

  it('drops the legacy trailing 1.15x weight so a heavier middle column beats a lighter last column', () => {
    const heavyProse =
      'Comprehensive technical explanation covering lifecycle hooks, retry backoff intervals, and graceful drain semantics across worker restarts.'
    const moderateProse =
      'Short operational summary noting that updates apply on the next rolling restart.'

    const table = makeTable(
      ['Name', 'Owner', 'Architecture Details', 'Notes'],
      [
        ['auth', 'Platform', heavyProse, moderateProse],
        ['edge', 'Network', heavyProse, moderateProse],
        ['sync', 'Storage', heavyProse, moderateProse],
      ],
    )

    // At 500px (below sumComfortable), col 2 (heavier prose) must be demoted instead of col 3 (lighter trailing prose).
    const split = pickSubrowColumns(table, 500)
    expect(split).toEqual({ mainIndices: [0, 1, 3], demotedIndices: [2] })
  })

  it('uses P75 so a single outlier row does not demote an otherwise concise column', () => {
    const table = makeTable(
      ['Key', 'Type', 'Owner', 'Notes'],
      [
        ['k1', 'Service', 'Core', 'Short note'],
        ['k2', 'Service', 'Core', 'Brief item'],
        ['k3', 'Service', 'Core', 'Tiny label'],
        ['k4', 'Service', 'Core', 'Small memo'],
        [
          'k5',
          'Service',
          'Core',
          'Single unusually verbose explanation row that should not demote the whole column',
        ],
      ],
    )

    // Even in a narrow pane where sumComfortable exceeds width, P75 wrapped lines of col 3 is 1 (< 1.5).
    const split = pickSubrowColumns(table, 380)
    expect(split.demotedIndices).toEqual([])
  })

  it('demotes a second heavy prose column on strongly crowded 5+ column tables while keeping >= 3 main columns', () => {
    const proseA =
      'Detailed architectural description explaining multi-region failover behavior, quorum elections, and snapshot compaction.'
    const proseB =
      'Operational guidance covering alert thresholds, dashboard panels, and automated rollback triggers during canary deploys.'
    const proseC =
      'Verification checklist ensuring schema compatibility, backward migration safety, and deterministic replay metrics.'
    const proseD =
      'Observability setup covering distributed tracing headers, structured metrics tags, and error budget burn alerts.'

    const table = makeTable(
      ['ID', 'Architecture', 'Operations', 'Verification', 'Observability'],
      [
        ['1', proseA, proseB, proseC, proseD],
        ['2', proseA, proseB, proseC, proseD],
        ['3', proseA, proseB, proseC, proseD],
      ],
    )

    // Strongly crowded (560px): demotes 2 prose columns and keeps 3 main columns.
    const narrowSplit = pickSubrowColumns(table, 560)
    expect(narrowSplit.demotedIndices).toHaveLength(2)
    expect(narrowSplit.mainIndices).toHaveLength(3)

    // Moderately crowded (680px): 1 demotion brings remaining comfortable width within budget.
    const defaultSplit = pickSubrowColumns(table, 680)
    expect(defaultSplit.demotedIndices).toHaveLength(1)
    expect(defaultSplit.mainIndices).toHaveLength(4)

    // Wide (1050px): all 5 columns fit at comfortable 16em width and stay flat.
    const wideSplit = pickSubrowColumns(table, 1050)
    expect(wideSplit.demotedIndices).toEqual([])
    expect(wideSplit.mainIndices).toEqual([0, 1, 2, 3, 4])
  })

  it('scales the 16em comfortable threshold proportionally with cell fontSizePx', () => {
    const table = makeIssue6720ReproTable()

    // At 900px: fits flat at default 12.5px font size, but exceeds comfortable budget at 16px text size.
    expect(pickSubrowColumns(table, 900, 12.5).demotedIndices).toEqual([])
    expect(pickSubrowColumns(table, 900, 16).demotedIndices).toEqual([2])
  })

  it('never demotes <4 column tables or tables containing colSpan/rowSpan', () => {
    const prose =
      'A long prose description that comfortably wraps into several lines when constrained inside a narrow column.'
    const threeCol = makeTable(
      ['Name', 'Summary', 'Details'],
      [
        ['a', prose, prose],
        ['b', prose, prose],
      ],
    )
    expect(pickSubrowColumns(threeCol, 420).demotedIndices).toEqual([])

    const spanned = makeTable(
      ['A', 'B', 'C', 'D'],
      [
        ['row-1', prose, prose, prose],
        ['row-2', prose, prose, prose],
      ],
      (r, c) => (r === 0 && c === 1 ? { colSpan: 2 } : undefined),
    )
    expect(pickSubrowColumns(spanned, 500).demotedIndices).toEqual([])
  })

  it('reserves the drawn width of emoji stars without treating text symbols or digits as emoji', () => {
    const note = '能读懂整个仓库并直接修改代码，复杂重构时建议先给出方案再动手。'.repeat(2)
    const naturalPx = (value: string) =>
      computeWeightedTableLayout(makeTable(['A', 'B', 'C'], [['x', value, note]]), 680, {
        fontSizePx: 12.5,
      }).cols[1]!.naturalPx
    const stars = naturalPx('⭐'.repeat(5))

    // Five stars draw 80px wide at 12.5px, next to an 18px column gap.
    expect(stars).toBeGreaterThanOrEqual(80 + 18)

    // An emoji counts once, however many code points spell it: VS16, skin tone, ZWJ, flag, keycap.
    for (const emoji of [
      '\u2b50\ufe0f',
      '\u2764\ufe0f',
      '\u{1f44d}\u{1f3fd}',
      '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}',
      '\u{1f1e8}\u{1f1f3}',
      '1\ufe0f\u20e3',
    ]) {
      expect(naturalPx(emoji.repeat(5)), emoji).toBe(stars)
    }

    // Text stars are as wide as a Han character; digits, # and * keep their Latin widths.
    expect(naturalPx('★★★☆☆')).toBe(naturalPx('五个字的词'))
    expect(naturalPx('v12345')).toBe(naturalPx('vAAAAA'))
    expect(naturalPx('##**#')).toBe(naturalPx('eeeee'))

    // So are pictographs drawn as text: heart, warning, check mark, and an emoji asked for as text.
    for (const symbol of ['\u2764', '\u26a0', '\u2714', '\u2764\ufe0e', '\u2b50\ufe0e']) {
      expect(naturalPx(symbol.repeat(5)), symbol).toBe(naturalPx('\u2605'.repeat(5)))
    }
    // Narrow signs keep theirs: copyright, registered, trademark.
    expect(naturalPx('\u00a9\u00ae\u2122\u00a9\u00ae')).toBe(naturalPx('eeeee'))
  })

  it('skips data-subrow-detail rows when applying column marks', () => {
    const makeCell = (tagName: string) => {
      const attrs = new Map<string, string>()
      return {
        tagName,
        attrs,
        hasAttribute: (name: string) => attrs.has(name),
        getAttribute: (name: string) => attrs.get(name) ?? null,
        setAttribute: (name: string, value: string) => attrs.set(name, value),
        removeAttribute: (name: string) => attrs.delete(name),
        toggleAttribute: (name: string, force?: boolean) => {
          const next = force ?? !attrs.has(name)
          if (next) attrs.set(name, '')
          else attrs.delete(name)
          return next
        },
      }
    }

    const detailCell = makeCell('TD')
    const mainCells = [makeCell('TD'), makeCell('TD')]
    const tableLike = {
      rows: [
        { hasAttribute: () => false, cells: [makeCell('TH'), makeCell('TH')] },
        { hasAttribute: () => false, cells: mainCells },
        { hasAttribute: (name: string) => name === 'data-subrow-detail', cells: [detailCell] },
      ],
    }

    const layout = computeWeightedTableLayout(
      makeTable(
        ['Item', 'Count'],
        [
          ['Alpha', '42'],
          ['Beta', '108'],
        ],
      ),
      600,
    )
    applyTableColumnMarks(tableLike, layout.cols)

    expect(mainCells[1]!.hasAttribute('data-numeric')).toBe(true)
    expect(detailCell.attrs.size).toBe(0)
  })
})
