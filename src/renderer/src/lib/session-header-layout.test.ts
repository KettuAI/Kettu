import { describe, expect, it } from 'vitest'
import {
  COMPACT_BAR_HYSTERESIS,
  computeSessionHeaderLayout,
  computeTopBarContentWidth,
  HEADER_CHIP_PRIORITY,
  isCompactBarTier,
  MID_CONTENT_MIN,
  NARROW_CONTENT_MIN,
  resolveNonWideTier,
  WIDE_CONTENT_MIN,
  type HeaderChipDescriptor,
  type HeaderTier,
} from '@renderer/features/session/session-header-layout'
import {
  computeTopBarToolSlots,
  measureTopBarOuterMetrics,
  observeTopBarOuterContainer,
  TOP_BAR_BASE_PAD_LEFT,
  TOP_BAR_BASE_PAD_RIGHT,
  TOP_BAR_CHROME_GAP,
  TOP_BAR_TOOL_RESERVE,
  TOP_BAR_TOOL_SLOT,
  type TopBarElementLike,
  type TopBarResizeObserverLike,
} from '@renderer/features/shell/top-bar-layout'

/** 构造无 DOM 依赖的 TopBar 测量桩，可独立模拟外层容器宽、`compactBar` 内边距与右侧工具栏变化。 */
function makeBarStub({
  outerWidth,
  barWidth = outerWidth,
  hasParent = true,
  cornered = false,
  cornerSpace = 0,
  toolsWidth = 0,
}: {
  outerWidth: number
  barWidth?: number
  hasParent?: boolean
  cornered?: boolean
  cornerSpace?: number
  toolsWidth?: number
}): TopBarElementLike {
  return {
    parentElement: hasParent ? { clientWidth: outerWidth } : null,
    clientWidth: barWidth,
    querySelector(selector: string) {
      if (selector === '[data-corner-space]') {
        return cornered ? { offsetWidth: cornerSpace } : null
      }
      if (selector === '.kp-bar-tools') {
        return { offsetWidth: toolsWidth }
      }
      return null
    },
  }
}

const SAMPLE_CHIPS: HeaderChipDescriptor[] = [
  {
    id: 'family',
    priority: HEADER_CHIP_PRIORITY.familyQuiet,
    fullWidth: 112,
    compactWidth: 40,
  },
  {
    id: 'workspace',
    priority: HEADER_CHIP_PRIORITY.workspace,
    fullWidth: 165,
    compactWidth: 48,
  },
]

describe('TopBar 外层容器测量与内边距隔离', () => {
  it('非 cornered 下忽略 compactBar 动态内边距变化，始终基于外层容器与基准边距计算', () => {
    // 模拟 Windows 会话顶栏：外层容器宽 536px，bar 自身 paddingLeft 在 20px / 14px 间切换
    const bar = makeBarStub({ outerWidth: 536, cornered: false, toolsWidth: 58 })

    const normalMetrics = measureTopBarOuterMetrics(bar, () => 20)
    const compactMetrics = measureTopBarOuterMetrics(bar, () => 14)

    expect(normalMetrics).toEqual({
      outerWidth: 536,
      cornered: false,
      cornerSpace: 0,
      padLeft: TOP_BAR_BASE_PAD_LEFT,
      padRight: TOP_BAR_BASE_PAD_RIGHT,
      toolsWidth: 58,
    })
    // 进入 compactBar 后即便 header 真实内边距缩窄为 pl-3.5 / pr-2.5，测量结果也必须 0px 漂移
    expect(compactMetrics).toEqual(normalMetrics)

    const normalContent = computeTopBarContentWidth(normalMetrics)
    const compactContent = computeTopBarContentWidth(compactMetrics)
    expect(normalContent).toBe(
      536 - TOP_BAR_BASE_PAD_LEFT - TOP_BAR_BASE_PAD_RIGHT - 58 - TOP_BAR_CHROME_GAP,
    )
    expect(compactContent).toBe(normalContent)

    // 右侧工具按钮槽位折算同样不受 compactBar 内边距变化影响
    expect(computeTopBarToolSlots(compactMetrics, 0)).toBe(computeTopBarToolSlots(normalMetrics, 0))
  })

  it('cornered 模式下保留不受 compactBar 影响的 --corner-inset，右内边距锁定基准值', () => {
    const bar = makeBarStub({
      outerWidth: 640,
      cornered: true,
      cornerSpace: 116,
      toolsWidth: 58,
    })

    const metrics = measureTopBarOuterMetrics(bar, () => 80.5)
    expect(metrics).toEqual({
      outerWidth: 640,
      cornered: true,
      cornerSpace: 116,
      padLeft: 80.5,
      padRight: TOP_BAR_BASE_PAD_RIGHT,
      toolsWidth: 58,
    })

    const content = computeTopBarContentWidth(metrics)
    expect(content).toBe(
      Math.floor(640 - 80.5 - TOP_BAR_BASE_PAD_RIGHT - 116 - 58 - TOP_BAR_CHROME_GAP * 2),
    )
  })

  it('优先读取外层父容器宽度而非可能被子项撑开的 bar 自身宽度，无父级时安全回退', () => {
    const withParent = makeBarStub({ outerWidth: 520, barWidth: 540, hasParent: true })
    expect(measureTopBarOuterMetrics(withParent).outerWidth).toBe(520)

    const detached = makeBarStub({ outerWidth: 520, barWidth: 480, hasParent: false })
    expect(measureTopBarOuterMetrics(detached).outerWidth).toBe(480)
  })

  it('observeTopBarOuterContainer 优先观察父容器，无父级回退时使用 border-box 避开 padding 回调', () => {
    const observed: Array<{ target: unknown; options?: ResizeObserverOptions }> = []
    const observer: TopBarResizeObserverLike = {
      observe(target, options) {
        observed.push({ target, options })
      },
    }

    const parent = { tag: 'outer' }
    const barWithParent = { parentElement: parent } as unknown as HTMLElement
    observeTopBarOuterContainer(observer, barWithParent)
    expect(observed).toEqual([{ target: parent, options: undefined }])

    observed.length = 0
    const orphanBar = { parentElement: null } as unknown as HTMLElement
    observeTopBarOuterContainer(observer, orphanBar)
    expect(observed).toEqual([{ target: orphanBar, options: { box: 'border-box' } }])
  })
})

describe('compactBar 24px 滞回区间（Hysteresis）', () => {
  it('滞回常量为 24px 且收窄时立即按原阈值切入 narrow / xs', () => {
    expect(COMPACT_BAR_HYSTERESIS).toBe(24)

    // 首次测量或从 wide / mid 收窄时，440px 保持 mid，439px 立即进入 narrow
    expect(resolveNonWideTier(MID_CONTENT_MIN, null)).toBe('mid')
    expect(resolveNonWideTier(MID_CONTENT_MIN, 'wide')).toBe('mid')
    expect(resolveNonWideTier(MID_CONTENT_MIN, 'mid')).toBe('mid')
    expect(resolveNonWideTier(MID_CONTENT_MIN - 1, 'mid')).toBe('narrow')

    // 290px 保持 narrow，289px 立即进入 xs
    expect(resolveNonWideTier(NARROW_CONTENT_MIN, 'narrow')).toBe('narrow')
    expect(resolveNonWideTier(NARROW_CONTENT_MIN - 1, 'narrow')).toBe('xs')
  })

  it('处于 narrow 后展宽必须跨过 24px 滞回带（>= 464px）才退出 compactBar', () => {
    const exitThreshold = MID_CONTENT_MIN + COMPACT_BAR_HYSTERESIS

    for (let width = MID_CONTENT_MIN; width < exitThreshold; width++) {
      const tier = resolveNonWideTier(width, 'narrow')
      expect(tier).toBe('narrow')
      expect(isCompactBarTier(tier)).toBe(true)
    }

    expect(resolveNonWideTier(exitThreshold, 'narrow')).toBe('mid')
    expect(isCompactBarTier(resolveNonWideTier(exitThreshold, 'narrow'))).toBe(false)
  })

  it('处于 xs 后展宽需 >= 314px 才升回 narrow、>= 464px 才退出 compactBar', () => {
    const xsExit = NARROW_CONTENT_MIN + COMPACT_BAR_HYSTERESIS
    const compactExit = MID_CONTENT_MIN + COMPACT_BAR_HYSTERESIS

    for (let width = NARROW_CONTENT_MIN; width < xsExit; width++) {
      expect(resolveNonWideTier(width, 'xs')).toBe('xs')
    }
    expect(resolveNonWideTier(xsExit, 'xs')).toBe('narrow')
    expect(resolveNonWideTier(compactExit - 1, 'xs')).toBe('narrow')
    expect(resolveNonWideTier(compactExit, 'xs')).toBe('mid')
  })

  it('空芯片会话与多芯片会话在 computeSessionHeaderLayout 中均严格遵守 24px 滞回', () => {
    const compactExit = MID_CONTENT_MIN + COMPACT_BAR_HYSTERESIS

    for (const chips of [[], SAMPLE_CHIPS] as const) {
      // 从 mid 缩至 436px 进入 narrow
      const entered = computeSessionHeaderLayout({
        contentWidth: 436,
        hasCrumb: false,
        hasRoundBadge: false,
        chips,
        previousTier: 'mid',
      })
      expect(entered.tier).toBe('narrow')

      // 回升至滞回区内（440px ~ 463px）稳定保持 narrow，不弹回 mid
      for (const width of [MID_CONTENT_MIN, 444, 452, compactExit - 1]) {
        const held = computeSessionHeaderLayout({
          contentWidth: width,
          hasCrumb: false,
          hasRoundBadge: false,
          chips,
          previousTier: entered.tier,
        })
        expect(held.tier).toBe('narrow')
      }

      // 展宽至 464px 退出 compactBar 回到 mid
      const exited = computeSessionHeaderLayout({
        contentWidth: compactExit,
        hasCrumb: false,
        hasRoundBadge: false,
        chips,
        previousTier: entered.tier,
      })
      expect(exited.tier).toBe('mid')

      // 大幅展宽（例如关闭右侧侧边栏至 >= 660px）直接恢复 wide
      const restoredWide = computeSessionHeaderLayout({
        contentWidth: WIDE_CONTENT_MIN + 200,
        hasCrumb: false,
        hasRoundBadge: false,
        chips,
        previousTier: 'xs',
      })
      expect(restoredWide.tier).toBe('wide')
    }
  })

  it('resolveNonWideTier 对所有宽度与前置档位满足幂等性，保障 hook 复用无状态漂移', () => {
    const prevTiers: Array<HeaderTier | null> = [null, 'wide', 'mid', 'narrow', 'xs']
    for (const prev of prevTiers) {
      for (let width = 100; width <= 700; width += 3) {
        const first = resolveNonWideTier(width, prev)
        const second = resolveNonWideTier(width, first)
        expect(second).toBe(first)
      }
    }
  })
})

describe('Windows 打开右侧侧边栏临界宽度闭环防振荡验证（#4560）', () => {
  /**
   * 模拟一次完整顶栏布局闭环：
   * 根据当前 `compactBar` 态真实切换 header 的 `paddingLeft`（20 <-> 14）与 `paddingRight`（12 <-> 10），
   * 重算 `HeaderTools` 按钮槽位及 `.kp-bar-tools` 宽度，再运行 `session-header-layout` 计算下一帧档位。
   */
  function runFeedbackLoop({
    outerWidth,
    initialTier,
    totalTools,
    fixedSlots,
    chips,
    cornered = false,
    cornerSpace = 0,
    cornerInsetLeft = 80.5,
    rounds = 12,
  }: {
    outerWidth: number
    initialTier: HeaderTier
    totalTools: number
    fixedSlots: number
    chips: readonly HeaderChipDescriptor[]
    cornered?: boolean
    cornerSpace?: number
    cornerInsetLeft?: number
    rounds?: number
  }): {
    tiers: HeaderTier[]
    slotCounts: number[]
    finalTier: HeaderTier
  } {
    let tier: HeaderTier = initialTier
    const tiers: HeaderTier[] = []
    const slotCounts: number[] = []

    for (let i = 0; i < rounds; i++) {
      const compactBar = isCompactBarTier(tier)
      // 模拟真实 DOM 在 compactBar 切换时改变 header 内边距
      const livePadLeft = cornered ? cornerInsetLeft : compactBar ? 14 : TOP_BAR_BASE_PAD_LEFT
      const baseStub = makeBarStub({
        outerWidth,
        cornered,
        cornerSpace,
        toolsWidth: 0,
      })
      const slotMetrics = measureTopBarOuterMetrics(baseStub, () => livePadLeft)
      const slots = computeTopBarToolSlots(
        slotMetrics,
        fixedSlots,
        TOP_BAR_TOOL_SLOT,
        TOP_BAR_TOOL_RESERVE,
      )
      const renderedButtons = Math.min(totalTools, slots) + fixedSlots
      const toolsWidth = renderedButtons > 0 ? renderedButtons * 28 + (renderedButtons - 1) * 2 : 0

      const fullStub = makeBarStub({
        outerWidth,
        cornered,
        cornerSpace,
        toolsWidth,
      })
      const layoutMetrics = measureTopBarOuterMetrics(fullStub, () => livePadLeft)
      const contentWidth = computeTopBarContentWidth(layoutMetrics)
      const next = computeSessionHeaderLayout({
        contentWidth,
        hasCrumb: false,
        hasRoundBadge: false,
        chips,
        previousTier: tier,
      })

      tier = next.tier
      tiers.push(tier)
      slotCounts.push(slots)
    }

    return { tiers, slotCounts, finalTier: tier }
  }

  it('在 Windows 临界宽度（含 432~448px 致命振荡带）打开右侧侧边栏时单帧收敛零抖动', () => {
    // 遍历 Windows 典型非 cornered 场景下覆盖 xs / narrow / mid / wide 全区间的每一像素宽度
    for (let outerWidth = 300; outerWidth <= 740; outerWidth++) {
      const result = runFeedbackLoop({
        outerWidth,
        initialTier: 'wide',
        totalTools: 2,
        fixedSlots: 0, // 右侧侧边栏已打开，SidePanelButton 隐藏
        chips: SAMPLE_CHIPS,
      })
      // 第 1 帧落位后，后续 11 帧档位与按钮数必须完全锁定，绝不出现 mid <-> narrow 往复跳动
      const settledTier = result.tiers[0]!
      const settledSlots = result.slotCounts[0]!
      for (let i = 1; i < result.tiers.length; i++) {
        expect(result.tiers[i]).toBe(settledTier)
        expect(result.slotCounts[i]).toBe(settledSlots)
      }
    }
  })

  it('在 3 按钮与 cornered 场景下，右侧按钮折算与 compactBar 切换均不互相触发振荡', () => {
    for (const scenario of [
      { totalTools: 3, fixedSlots: 1, cornered: false, cornerSpace: 0 },
      { totalTools: 3, fixedSlots: 0, cornered: true, cornerSpace: 116 },
      { totalTools: 2, fixedSlots: 1, cornered: true, cornerSpace: 140 },
    ]) {
      for (let outerWidth = 320; outerWidth <= 760; outerWidth += 2) {
        const result = runFeedbackLoop({
          outerWidth,
          initialTier: 'mid',
          chips: SAMPLE_CHIPS,
          ...scenario,
        })
        const settledTier = result.tiers[0]!
        const settledSlots = result.slotCounts[0]!
        for (let i = 1; i < result.tiers.length; i++) {
          expect(result.tiers[i]).toBe(settledTier)
          expect(result.slotCounts[i]).toBe(settledSlots)
        }
      }
    }
  })

  it('右侧侧边栏打开后在临界宽度附近发生 ±10px 细微抖动时，compactBar 保持锁定不来回切换', () => {
    // 模拟右侧侧栏打开后内容宽落在 436px（进入 narrow），随后在 430~460px 间来回波动
    let tier: HeaderTier = 'wide'
    const widthSequence = [436, 444, 438, 450, 442, 463, 440, 436, 458]
    for (const width of widthSequence) {
      const next = computeSessionHeaderLayout({
        contentWidth: width,
        hasCrumb: false,
        hasRoundBadge: false,
        chips: SAMPLE_CHIPS,
        previousTier: tier,
      })
      expect(next.tier).toBe('narrow')
      tier = next.tier
    }

    // 只有真正拉宽或关闭侧栏达到 >= 464px 后才平稳退出 compactBar
    const afterClose = computeSessionHeaderLayout({
      contentWidth: 464,
      hasCrumb: false,
      hasRoundBadge: false,
      chips: SAMPLE_CHIPS,
      previousTier: tier,
    })
    expect(afterClose.tier).toBe('mid')
  })
})

describe('computeSessionHeaderLayout 芯片优先级与溢出回归保护', () => {
  it('未测得有效宽度时默认保持 wide 且全部芯片可见', () => {
    for (const invalidWidth of [null, 0, -20, Number.NaN]) {
      expect(
        computeSessionHeaderLayout({
          contentWidth: invalidWidth,
          hasCrumb: false,
          hasRoundBadge: false,
          chips: SAMPLE_CHIPS,
        }),
      ).toEqual({
        tier: 'wide',
        visibleIds: ['family', 'workspace'],
        hiddenIds: [],
      })
    }
  })

  it('多芯片极端堆叠时优先保留高优先级告警与执行中计划并保持原文档顺序', () => {
    const stacked: HeaderChipDescriptor[] = [
      {
        id: 'family',
        priority: HEADER_CHIP_PRIORITY.familyAlert,
        fullWidth: 132,
        compactWidth: 40,
      },
      {
        id: 'branch',
        priority: HEADER_CHIP_PRIORITY.branch,
        fullWidth: 96,
        compactWidth: 38,
      },
      {
        id: 'workspace',
        priority: HEADER_CHIP_PRIORITY.workspace,
        fullWidth: 165,
        compactWidth: 48,
      },
      {
        id: 'pr',
        priority: HEADER_CHIP_PRIORITY.pr,
        fullWidth: 64,
        compactWidth: 58,
      },
      {
        id: 'plan',
        priority: HEADER_CHIP_PRIORITY.planActive,
        fullWidth: 196,
        compactWidth: 50,
        iconWidth: 26,
      },
      {
        id: 'viewers',
        priority: HEADER_CHIP_PRIORITY.viewers,
        fullWidth: 120,
        compactWidth: 38,
      },
    ]

    const xs = computeSessionHeaderLayout({
      contentWidth: 265,
      hasCrumb: false,
      hasRoundBadge: false,
      chips: stacked,
    })
    expect(xs.tier).toBe('xs')
    expect(xs.visibleIds).toEqual(['family', 'plan'])
    expect(xs.hiddenIds).toEqual(['branch', 'workspace', 'pr', 'viewers'])

    const narrow = computeSessionHeaderLayout({
      contentWidth: 375,
      hasCrumb: false,
      hasRoundBadge: false,
      chips: stacked,
    })
    expect(narrow.tier).toBe('narrow')
    expect(narrow.visibleIds).toEqual(['family', 'workspace', 'plan'])
    expect(narrow.hiddenIds).toEqual(['branch', 'pr', 'viewers'])
  })

  it('worktree 在 narrow 下切换为图标宽度，且单芯片接近放下时不折为 +1', () => {
    const worktreeSet: HeaderChipDescriptor[] = [
      {
        id: 'worktree',
        priority: HEADER_CHIP_PRIORITY.worktree,
        fullWidth: 168,
        compactWidth: 96,
        iconWidth: 26,
        iconAtNarrow: true,
      },
      {
        id: 'pr',
        priority: HEADER_CHIP_PRIORITY.pr,
        fullWidth: 64,
        compactWidth: 58,
      },
    ]
    const narrow = computeSessionHeaderLayout({
      contentWidth: 330,
      hasCrumb: false,
      hasRoundBadge: false,
      chips: worktreeSet,
    })
    expect(narrow.tier).toBe('narrow')
    expect(narrow.visibleIds).toEqual(['worktree', 'pr'])
    expect(narrow.hiddenIds).toEqual([])

    const solo: HeaderChipDescriptor[] = [
      {
        id: 'workspace',
        priority: HEADER_CHIP_PRIORITY.workspace,
        fullWidth: 165,
        compactWidth: 48,
      },
    ]
    const almostFit = computeSessionHeaderLayout({
      contentWidth: 196,
      hasCrumb: false,
      hasRoundBadge: false,
      chips: solo,
    })
    expect(almostFit.visibleIds).toEqual(['workspace'])
    expect(almostFit.hiddenIds).toEqual([])
  })
})
