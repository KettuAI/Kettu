import { describe, expect, it } from 'vitest'
import {
  BOT_CHAT_CHIP_COMFORT_WIDTH,
  BOT_CHAT_CHIP_MAX_WIDTH,
  BOT_CHAT_CHIP_MIN_WIDTH,
  BOT_CHAT_STRIP_COMPACT_END_BREAKPOINT,
  BOT_CHAT_STRIP_DEFAULT_VISIBLE,
  BOT_CHAT_STRIP_MAX_VISIBLE,
  BOT_CHAT_STRIP_MIN_VISIBLE,
  estimateBotChatChipNaturalWidth,
  estimateBotChatChipWidth,
  estimateBotChatEndWidth,
  estimateChatTitleWidth,
  planBotChatStrip,
  resolveBotChatChipFlex,
  type BotChatStripItem,
} from './bot-chat-strip'

function makeChats(
  count: number,
  titleOf: (index: number) => string = (i) => `对话${i + 1}`,
): BotChatStripItem[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `chat-${index}`,
    title: titleOf(index),
    // index 越小越近期，但索引 0 往往作为默认对话，测试中也会刻意打乱时间验证排序
    activityAt: (count - index) * 1000,
    hasLeadIcon: index === 0,
  }))
}

describe('estimateChatTitleWidth & estimateBotChatChipWidth', () => {
  it('能区分全角中文与半角英文，并对超短与超长标题做合理上下限钳位', () => {
    expect(estimateChatTitleWidth('周报整理')).toBe(52)
    expect(estimateChatTitleWidth('CI')).toBeLessThan(estimateChatTitleWidth('周报整理'))
    expect(
      estimateChatTitleWidth('这是一段非常非常长的对话标题，应该在最大标签宽度处提前截断停止累加'),
    ).toBe(BOT_CHAT_CHIP_MAX_WIDTH)

    expect(estimateBotChatChipWidth({ title: 'Hi', hasLeadIcon: false })).toBe(
      BOT_CHAT_CHIP_MIN_WIDTH,
    )
    expect(
      estimateBotChatChipWidth({
        title: 'Extremely long conversation title exceeding the 204px chip cap',
        hasLeadIcon: true,
      }),
    ).toBe(BOT_CHAT_CHIP_MAX_WIDTH)
    expect(estimateBotChatChipWidth({ title: '默认对话', hasLeadIcon: true })).toBeGreaterThan(
      estimateBotChatChipWidth({ title: '默认对话', hasLeadIcon: false }),
    )
  })

  it('溢出态与紧凑态能合理估算右侧入口按钮宽度', () => {
    const allWidth = estimateBotChatEndWidth(9, 0, false)
    const overflowWidth = estimateBotChatEndWidth(9, 4, false)
    const compactOverflowWidth = estimateBotChatEndWidth(9, 4, true)
    expect(overflowWidth).toBeGreaterThan(allWidth)
    expect(compactOverflowWidth).toBeLessThan(allWidth)
  })
})

describe('planBotChatStrip', () => {
  it('空列表与单对话返回稳定结果', () => {
    expect(
      planBotChatStrip({
        chats: [],
        defaultChatId: null,
        shownChatId: '',
        containerWidth: 1000,
      }),
    ).toEqual({
      visible: [],
      hiddenCount: 0,
      ordered: [],
      compactEnd: false,
    })

    const single = makeChats(1)
    const plan = planBotChatStrip({
      chats: single,
      defaultChatId: 'chat-0',
      shownChatId: 'chat-0',
      containerWidth: 180,
    })
    expect(plan.visible.map((c) => c.id)).toEqual(['chat-0'])
    expect(plan.hiddenCount).toBe(0)
  })

  it('尚未测得有效容器宽度时回退到默认 5 个并保底展示当前活跃对话', () => {
    const chats = makeChats(9)
    for (const invalidWidth of [null, 0, -100, Number.NaN]) {
      const plan = planBotChatStrip({
        chats,
        defaultChatId: 'chat-0',
        shownChatId: 'chat-7',
        containerWidth: invalidWidth,
      })
      expect(plan.visible).toHaveLength(BOT_CHAT_STRIP_DEFAULT_VISIBLE)
      expect(plan.visible[0]?.id).toBe('chat-0')
      expect(plan.visible.at(-1)?.id).toBe('chat-7')
      expect(plan.hiddenCount).toBe(4)
      expect(plan.compactEnd).toBe(false)
    }
  })

  it('宽屏下不再硬截断 5 个，而是按可用宽度自适应铺满更多会话', () => {
    const shortChats = makeChats(9, (i) =>
      i === 0
        ? '默认对话'
        : [
            '周报整理',
            '发布排查',
            'CI 告警',
            '性能分析',
            '需求拆解',
            '代码评审',
            '接口联调',
            '线上复盘',
          ][i - 1]!,
    )

    // 1200px 宽屏下 9 个 4 字对话应全部直接展示，无宽屏留白且无溢出
    const wideAll = planBotChatStrip({
      chats: shortChats,
      defaultChatId: 'chat-0',
      shownChatId: 'chat-0',
      containerWidth: 1200,
    })
    expect(wideAll.visible).toHaveLength(9)
    expect(wideAll.hiddenCount).toBe(0)

    // 较长标题在 1500px 宽屏下也应显著超过旧上限 5 个，并准确上报隐藏数
    const longChats = makeChats(12, (i) => `排查线上接口性能瓶颈与慢查询优化方案 #${i + 1}`)
    const wideLong = planBotChatStrip({
      chats: longChats,
      defaultChatId: 'chat-0',
      shownChatId: 'chat-0',
      containerWidth: 1500,
    })
    expect(wideLong.visible.length).toBeGreaterThan(BOT_CHAT_STRIP_DEFAULT_VISIBLE)
    expect(wideLong.visible.length + wideLong.hiddenCount).toBe(12)
    expect(wideLong.hiddenCount).toBeGreaterThan(0)
  })

  it('超宽屏受最大可见上限约束，避免渲染过多零碎标签', () => {
    const manyChats = makeChats(25, (i) => `T${i + 1}`)
    const plan = planBotChatStrip({
      chats: manyChats,
      defaultChatId: 'chat-0',
      shownChatId: 'chat-0',
      containerWidth: 3840,
    })
    expect(plan.visible).toHaveLength(BOT_CHAT_STRIP_MAX_VISIBLE)
    expect(plan.hiddenCount).toBe(25 - BOT_CHAT_STRIP_MAX_VISIBLE)
  })

  it('窄屏下自动收缩可见数，极窄屏保底展示当前活跃对话且启用紧凑尾部模式', () => {
    const chats = makeChats(8, (i) => (i === 0 ? '默认对话' : `长标题讨论主题记录第 ${i} 条`))

    // 极窄 220px：连 2 个标签也放不下，必须保底展示当前正在查看的旧对话 chat-6
    const tiny = planBotChatStrip({
      chats,
      defaultChatId: 'chat-0',
      shownChatId: 'chat-6',
      containerWidth: 220,
    })
    expect(tiny.visible).toHaveLength(BOT_CHAT_STRIP_MIN_VISIBLE)
    expect(tiny.visible[0]?.id).toBe('chat-6')
    expect(tiny.hiddenCount).toBe(7)
    expect(tiny.compactEnd).toBe(true)

    // 恰好跨过紧凑阈值时 compactEnd 正确切换
    const atBreakpoint = planBotChatStrip({
      chats,
      defaultChatId: 'chat-0',
      shownChatId: 'chat-0',
      containerWidth: BOT_CHAT_STRIP_COMPACT_END_BREAKPOINT,
    })
    const aboveBreakpoint = planBotChatStrip({
      chats,
      defaultChatId: 'chat-0',
      shownChatId: 'chat-0',
      containerWidth: BOT_CHAT_STRIP_COMPACT_END_BREAKPOINT + 1,
    })
    expect(atBreakpoint.compactEnd).toBe(true)
    expect(aboveBreakpoint.compactEnd).toBe(false)
  })

  it('默认对话固定置顶、其余按活跃时间降序，在前排内切换活跃对话不改变标签顺序', () => {
    const chats: BotChatStripItem[] = [
      { id: 'old-default', title: '默认对话', activityAt: 100, hasLeadIcon: true },
      { id: 'c-mid', title: '周报整理', activityAt: 300 },
      { id: 'c-newest', title: '发布排查', activityAt: 500 },
      { id: 'c-older', title: 'CI 告警', activityAt: 200 },
      { id: 'c-oldest', title: '历史复盘', activityAt: 50 },
    ]

    // 宽度只够展示 3 个对话（默认 + 2 个最近）
    const p1 = planBotChatStrip({
      chats,
      defaultChatId: 'old-default',
      shownChatId: 'c-newest',
      containerWidth: 460,
    })
    const p2 = planBotChatStrip({
      chats,
      defaultChatId: 'old-default',
      shownChatId: 'c-mid',
      containerWidth: 460,
    })
    expect(p1.ordered.map((c) => c.id)).toEqual([
      'old-default',
      'c-newest',
      'c-mid',
      'c-older',
      'c-oldest',
    ])
    expect(p1.visible.map((c) => c.id)).toEqual(['old-default', 'c-newest', 'c-mid'])
    // 在已展示的前排对话之间切换时，标签顺序完全不变，避免视觉跳动
    expect(p2.visible.map((c) => c.id)).toEqual(['old-default', 'c-newest', 'c-mid'])
    expect(p2.hiddenCount).toBe(2)

    // 从溢出菜单切到较旧对话 c-oldest 时，保留默认与前排，将活跃旧对话置于末尾
    const p3 = planBotChatStrip({
      chats,
      defaultChatId: 'old-default',
      shownChatId: 'c-oldest',
      containerWidth: 460,
    })
    expect(p3.visible.map((c) => c.id)).toEqual(['old-default', 'c-newest', 'c-oldest'])
    expect(p3.hiddenCount).toBe(2)
  })

  it('在全量展示与溢出临界宽度间平滑切换，且单向增宽时不出现可见数倒退', () => {
    const chats = makeChats(7, (i) => (i === 0 ? '默认对话' : `会话标题 ${i}`))
    let prevCount = 0
    for (let width = 380; width <= 1400; width += 10) {
      const plan = planBotChatStrip({
        chats,
        defaultChatId: 'chat-0',
        shownChatId: 'chat-0',
        containerWidth: width,
      })
      expect(plan.visible.length).toBeGreaterThanOrEqual(prevCount)
      expect(plan.visible.length + plan.hiddenCount).toBe(chats.length)
      prevCount = plan.visible.length
    }
    expect(prevCount).toBe(chats.length)
  })

  it('默认对话缺失或活跃对话缺失时优雅回退，且长标题旧对话入选末尾时仍严守宽度预算', () => {
    const chats: BotChatStripItem[] = [
      { id: 'a', title: '对话A', activityAt: 100 },
      { id: 'b', title: '对话B', activityAt: 300 },
      { id: 'c', title: '对话C', activityAt: 200 },
      {
        id: 'old-long',
        title: '这是一个非常长的历史外部渠道对话标题用于验证预留宽度不会撑破容器',
        activityAt: 10,
        hasLeadIcon: true,
      },
    ]

    // defaultChatId 与 shownChatId 都不在开放列表中时回退到首位
    const fallback = planBotChatStrip({
      chats,
      defaultChatId: 'archived-default',
      shownChatId: 'missing-id',
      containerWidth: 900,
    })
    expect(fallback.visible[0]?.id).toBe('a')
    expect(fallback.ordered.map((c) => c.id)).toEqual(['a', 'b', 'c', 'old-long'])
    expect(fallback.hiddenCount).toBe(0)

    // 较窄容器 460px 下选中很长的旧对话：预留其舒适宽 156px，确保不超预算且位于末尾
    const narrowWithLongShown = planBotChatStrip({
      chats,
      defaultChatId: 'a',
      shownChatId: 'old-long',
      containerWidth: 460,
    })
    expect(narrowWithLongShown.visible.some((c) => c.id === 'old-long')).toBe(true)
    expect(narrowWithLongShown.visible.at(-1)?.id).toBe('old-long')
    expect(narrowWithLongShown.visible.length).toBeLessThan(chats.length)
    expect(narrowWithLongShown.hiddenCount).toBe(chats.length - narrowWithLongShown.visible.length)
  })
})

interface FlexSimItem {
  /** 未截断时的真实自然宽（px），对应 `flex-basis: auto` 下的 `max-content`。 */
  naturalWidth: number
  flexBasis: 'auto' | number
  flexGrow: number
  flexShrink: number
  minWidth: number
  maxWidth: number
}

/**
 * 按 W3C CSS Flexible Box Layout §9.7（Resolve Flexible Lengths）精确模拟单行 Flex 主轴分配，
 * 用于在无 DOM 环境下验证冻结效应消除与短标题最小宽度保护。
 */
function resolveFlexRowWidths(
  items: readonly FlexSimItem[],
  containerWidth: number,
  gap = 2,
): number[] {
  if (items.length === 0) return []
  const available = Math.max(0, containerWidth - gap * Math.max(0, items.length - 1))
  const baseSizes = items.map((item) =>
    item.flexBasis === 'auto' ? item.naturalWidth : item.flexBasis,
  )
  const clamp = (value: number, item: FlexSimItem) =>
    Math.min(item.maxWidth, Math.max(item.minWidth, value))
  const hypotheticalSizes = items.map((item, i) => clamp(baseSizes[i]!, item))
  const hypotheticalSum = hypotheticalSizes.reduce((sum, w) => sum + w, 0)
  const grow = hypotheticalSum < available

  const frozen = items.map((item, i) => {
    const factor = grow ? item.flexGrow : item.flexShrink
    if (factor === 0) return true
    if (grow && baseSizes[i]! > hypotheticalSizes[i]!) return true
    if (!grow && baseSizes[i]! < hypotheticalSizes[i]!) return true
    return false
  })
  const targets = items.map((_, i) => (frozen[i] ? hypotheticalSizes[i]! : baseSizes[i]!))

  for (let round = 0; round < items.length + 2; round++) {
    if (frozen.every(Boolean)) break
    const used = items.reduce((sum, _, i) => sum + (frozen[i] ? targets[i]! : baseSizes[i]!), 0)
    const freeSpace = available - used

    if (freeSpace !== 0) {
      if (grow) {
        const growSum = items.reduce((sum, item, i) => sum + (frozen[i] ? 0 : item.flexGrow), 0)
        if (growSum > 0) {
          for (let i = 0; i < items.length; i++) {
            if (!frozen[i]) {
              targets[i] = baseSizes[i]! + (freeSpace * items[i]!.flexGrow) / growSum
            }
          }
        }
      } else {
        const scaledShrinkSum = items.reduce(
          (sum, item, i) => sum + (frozen[i] ? 0 : item.flexShrink * baseSizes[i]!),
          0,
        )
        if (scaledShrinkSum > 0) {
          for (let i = 0; i < items.length; i++) {
            if (!frozen[i]) {
              const scaled = items[i]!.flexShrink * baseSizes[i]!
              targets[i] = baseSizes[i]! + (freeSpace * scaled) / scaledShrinkSum
            }
          }
        }
      }
    }

    let totalViolation = 0
    const violations = items.map((item, i) => {
      if (frozen[i]) return 0
      const clamped = clamp(targets[i]!, item)
      const diff = clamped - targets[i]!
      targets[i] = clamped
      totalViolation += diff
      return diff
    })

    if (totalViolation === 0) {
      for (let i = 0; i < items.length; i++) frozen[i] = true
    } else if (totalViolation > 0) {
      for (let i = 0; i < items.length; i++) {
        if (violations[i]! > 0) frozen[i] = true
      }
    } else {
      for (let i = 0; i < items.length; i++) {
        if (violations[i]! < 0) frozen[i] = true
      }
    }
  }

  return targets
}

/** 与 `.kbw-chat[data-dismissable]` 及 `.kbw-chat__action` 对齐的固定非文本占用宽（px）。 */
const DISMISSABLE_FIXED_CHROME = 36

describe('estimateBotChatChipNaturalWidth & resolveBotChatChipFlex', () => {
  it('能区分短、中、长三档标题并精准对齐 76px 最小保护与 156px 预算基准', () => {
    // 极短标题与 3 字「新对话」自然宽 <= 76px：走 short 档禁缩，既不撑胖也不压扁
    expect(estimateBotChatChipNaturalWidth({ title: 'Hi', hasLeadIcon: false })).toBe(48)
    expect(estimateBotChatChipNaturalWidth({ title: '周报', hasLeadIcon: false })).toBe(62)
    expect(estimateBotChatChipNaturalWidth({ title: '新对话', hasLeadIcon: false })).toBe(75)
    for (const title of ['Hi', '周报', '新对话']) {
      expect(resolveBotChatChipFlex({ title, hasLeadIcon: false })).toEqual({
        tier: 'short',
        flexBasis: 'auto',
        flexGrow: 0,
        flexShrink: 0,
        minWidth: 0,
        maxWidth: BOT_CHAT_CHIP_MAX_WIDTH,
      })
    }

    // 自然宽 > 76px 且预算 <= 156px 的中短标题：走 medium 档，保持自然宽并受 76px 保底
    for (const item of [
      { title: '周报整理', hasLeadIcon: false },
      { title: 'New chat', hasLeadIcon: false },
      { title: '默认对话', hasLeadIcon: true },
    ]) {
      expect(resolveBotChatChipFlex(item)).toEqual({
        tier: 'medium',
        flexBasis: 'auto',
        flexGrow: 0,
        flexShrink: 1,
        minWidth: BOT_CHAT_CHIP_MIN_WIDTH,
        maxWidth: BOT_CHAT_CHIP_MAX_WIDTH,
      })
    }

    // 预算 > 156px 的中长与超长标题：走 long 档，flex-basis 锁定 156px 且上限钳位在 [156, 204]
    const midLong = resolveBotChatChipFlex({
      title: '排查线上接口性能瓶颈',
      hasLeadIcon: false,
    })
    expect(midLong).toEqual({
      tier: 'long',
      flexBasis: BOT_CHAT_CHIP_COMFORT_WIDTH,
      flexGrow: 1,
      flexShrink: 1,
      minWidth: BOT_CHAT_CHIP_MIN_WIDTH,
      maxWidth: estimateBotChatChipWidth({ title: '排查线上接口性能瓶颈', hasLeadIcon: false }),
    })
    expect(midLong.maxWidth).toBeGreaterThan(BOT_CHAT_CHIP_COMFORT_WIDTH)
    expect(midLong.maxWidth).toBeLessThan(BOT_CHAT_CHIP_MAX_WIDTH)

    const ultraLong = resolveBotChatChipFlex({
      title: '这是一个四五十字的超长历史会话标题用来验证彻底消除 Flexbox 冻结效应且不挤压短标题',
      hasLeadIcon: false,
    })
    expect(ultraLong).toEqual({
      tier: 'long',
      flexBasis: BOT_CHAT_CHIP_COMFORT_WIDTH,
      flexGrow: 1,
      flexShrink: 1,
      minWidth: BOT_CHAT_CHIP_MIN_WIDTH,
      maxWidth: BOT_CHAT_CHIP_MAX_WIDTH,
    })
  })

  it('溢出态与多条超长标题并排新建「新对话」时消除冻结效应，且短标题与关闭按钮同时可见', () => {
    const chats: BotChatStripItem[] = [
      { id: 'default', title: '默认对话', activityAt: 100, hasLeadIcon: true },
      { id: 'new-chat', title: '新对话', activityAt: 9999 },
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: `long-${idx}`,
        title: `排查线上分布式网关与长连接断线重连异常波动的根因复盘与修复记录第 ${idx + 1} 轮`,
        activityAt: 9000 - idx * 100,
      })),
    ]

    const containerWidth = 1280
    const plan = planBotChatStrip({
      chats,
      defaultChatId: 'default',
      shownChatId: 'new-chat',
      containerWidth,
    })
    expect(plan.hiddenCount).toBeGreaterThan(0)
    expect(plan.visible.some((c) => c.id === 'new-chat')).toBe(true)

    const endWidth = estimateBotChatEndWidth(chats.length, plan.hiddenCount, plan.compactEnd)
    const tabsWidth = containerWidth - 26 - endWidth - 8
    const simItems: FlexSimItem[] = plan.visible.map((chat) => {
      const flex = resolveBotChatChipFlex(chat)
      // 模拟真实 DOM 中未截断的超长标题宽度（~650px），检验不再触发 §9.7 204px 冻结效应
      const naturalWidth = chat.id.startsWith('long-') ? 650 : estimateBotChatChipNaturalWidth(chat)
      return { naturalWidth, ...flex }
    })

    // 常规溢出态：总基准对齐 156px 预算，「新对话」保持 75px 完整显示，超长标题均等舒展
    const normalWidths = resolveFlexRowWidths(simItems, tabsWidth)
    const newChatIndex = plan.visible.findIndex((c) => c.id === 'new-chat')
    expect(normalWidths[newChatIndex]!).toBe(75)
    expect(normalWidths[newChatIndex]! - DISMISSABLE_FIXED_CHROME).toBe(39)

    const longIndices = plan.visible
      .map((c, i) => (c.id.startsWith('long-') ? i : -1))
      .filter((i) => i >= 0)
    expect(longIndices.length).toBeGreaterThanOrEqual(4)
    const firstLongNormal = normalWidths[longIndices[0]!]!
    for (const idx of longIndices) {
      expect(normalWidths[idx]!).toBeCloseTo(firstLongNormal, 5)
      expect(normalWidths[idx]!).toBeGreaterThanOrEqual(BOT_CHAT_CHIP_COMFORT_WIDTH)
      expect(normalWidths[idx]!).toBeLessThanOrEqual(BOT_CHAT_CHIP_MAX_WIDTH)
    }

    // 极端溢出边界（最新评论场景）：容器大幅收紧强制触发全行收缩
    // 旧方案下超长标题冻结在 204px 会把「新对话」压成 0px 仅剩 ×；方案 A 下必须全员均等收缩并保底可见
    const squeezedTabsWidth = tabsWidth - 280
    const squeezedWidths = resolveFlexRowWidths(simItems, squeezedTabsWidth)
    expect(squeezedWidths[newChatIndex]!).toBe(75)
    // `.kbw-chat__t` 文本区完整保有 39px，绝不被压成「新.」或 0px 只剩关闭按钮 ×
    expect(squeezedWidths[newChatIndex]! - DISMISSABLE_FIXED_CHROME).toBeGreaterThanOrEqual(39)

    // 所有超长标题彻底解除 204px 冻结，同步均等承担收缩
    const firstLongSqueezed = squeezedWidths[longIndices[0]!]!
    expect(firstLongSqueezed).toBeLessThan(BOT_CHAT_CHIP_COMFORT_WIDTH)
    for (const idx of longIndices) {
      expect(squeezedWidths[idx]!).toBeCloseTo(firstLongSqueezed, 5)
      expect(squeezedWidths[idx]!).toBeGreaterThanOrEqual(BOT_CHAT_CHIP_MIN_WIDTH)
    }
  })

  it('极端挤压下英文「New chat」受 76px 下限保护不归零，极短标题（Hi/周报）也不被撑胖到 76px', () => {
    const items: Pick<BotChatStripItem, 'id' | 'title' | 'hasLeadIcon'>[] = [
      { id: 'short-en', title: 'Hi', hasLeadIcon: false },
      { id: 'short-zh', title: '周报', hasLeadIcon: false },
      { id: 'new-en', title: 'New chat', hasLeadIcon: false },
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `long-${i}`,
        title: `Very long conversation title #${i + 1} that would otherwise freeze at 204px under flex-basis auto`,
        hasLeadIcon: false,
      })),
    ]

    const simItems: FlexSimItem[] = items.map((item) => ({
      naturalWidth: item.id.startsWith('long-') ? 720 : estimateBotChatChipNaturalWidth(item),
      ...resolveBotChatChipFlex(item),
    }))

    // 宽屏充裕态：极短标题保持自然宽（48px / 62px），不被撑宽到 76px；长标题自然舒展至 204px
    const wideWidths = resolveFlexRowWidths(simItems, 1600)
    expect(wideWidths[0]).toBe(48)
    expect(wideWidths[1]).toBe(62)
    expect(wideWidths[2]).toBe(96)
    expect(wideWidths[3]).toBe(BOT_CHAT_CHIP_MAX_WIDTH)

    // 极端紧缩态（660px 强行容纳 8 个标签）：New chat 至少保留 76px（文本区 >= 40px），绝不压成 0px 只剩 ×
    const tightWidths = resolveFlexRowWidths(simItems, 660)
    expect(tightWidths[0]).toBe(48)
    expect(tightWidths[1]).toBe(62)
    expect(tightWidths[2]!).toBeGreaterThanOrEqual(BOT_CHAT_CHIP_MIN_WIDTH)
    expect(tightWidths[2]! - DISMISSABLE_FIXED_CHROME).toBeGreaterThanOrEqual(40)
    for (let i = 3; i < tightWidths.length; i++) {
      expect(tightWidths[i]!).toBeGreaterThanOrEqual(BOT_CHAT_CHIP_MIN_WIDTH)
      expect(tightWidths[i]!).toBeLessThan(BOT_CHAT_CHIP_COMFORT_WIDTH)
    }
  })
})
