import { describe, expect, it } from 'vitest'
import {
  BOT_CHAT_CHIP_MAX_WIDTH,
  BOT_CHAT_CHIP_MIN_WIDTH,
  BOT_CHAT_STRIP_COMPACT_END_BREAKPOINT,
  BOT_CHAT_STRIP_DEFAULT_VISIBLE,
  BOT_CHAT_STRIP_MAX_VISIBLE,
  BOT_CHAT_STRIP_MIN_VISIBLE,
  estimateBotChatChipWidth,
  estimateBotChatEndWidth,
  estimateChatTitleWidth,
  planBotChatStrip,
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
