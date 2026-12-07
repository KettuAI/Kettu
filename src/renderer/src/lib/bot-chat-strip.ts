/** 对话条尚未测量到容器宽度时的回退可见数量（与历史 1 + 4 = 5 一致）。 */
export const BOT_CHAT_STRIP_DEFAULT_VISIBLE = 5

/** 极窄容器下对话条至少展示的对话数量（保底展示当前活跃对话）。 */
export const BOT_CHAT_STRIP_MIN_VISIBLE = 1

/** 超宽屏下对话条最多展示的对话数量，避免渲染过多过碎的标签。 */
export const BOT_CHAT_STRIP_MAX_VISIBLE = 16

/** 单个对话标签的自然宽度下限（px），避免短标题过度紧凑。 */
export const BOT_CHAT_CHIP_MIN_WIDTH = 76

/** 单个对话标签的最大宽度（px），与 `.kbw-chat` 的 `max-width: 204px` 保持一致。 */
export const BOT_CHAT_CHIP_MAX_WIDTH = 204

/** 较长标题参与容量规划时的舒适宽度（px），允许 flex 在舒适宽度与 204px 间自然舒展。 */
export const BOT_CHAT_CHIP_COMFORT_WIDTH = 156

/** 容器宽度小于等于此值（px）时，溢出入口切换为紧凑 `+N` 展示（与 CSS `@container` 对齐）。 */
export const BOT_CHAT_STRIP_COMPACT_END_BREAKPOINT = 360

/** 对话条常规左右内边距总和（14px + 12px）。 */
const STRIP_PADDING_X = 26

/** 对话条极窄紧凑态左右内边距总和（10px + 8px）。 */
const STRIP_COMPACT_PADDING_X = 18

/** 相邻对话标签间的间距（px），与 `.kbw-chats__tabs` 的 `gap: 2px` 对齐。 */
const STRIP_CHIP_GAP = 2

/** 标签区域与右侧「全部 / +N」按钮之间的呼吸间距（px），与 `.kbw-chats` 的 `gap: 8px` 对齐。 */
const STRIP_END_GAP = 8

/**
 * 标签非文本基础占用宽度（px）：
 * 左内边距 10 + 右内边距 4 + 内部间距 2 + 关闭/归档按钮 20 + 6px 状态点/加粗稳定余量。
 * 使用稳定余量而非动态状态点宽度，避免对话在运行/未读切换时导致可见数量反复抖动。
 */
const CHIP_BASE_CHROME = 42

/** 默认对话 Home 图标或外部渠道图标的占用宽度（13px 图标 + 6px 间距）。 */
const CHIP_LEAD_ICON_WIDTH = 19

/** 窄半角字符集合（13px 字号下宽度约为 4.5px）。 */
const NARROW_ASCII = new Set([' ', 'i', 'l', 'I', '1', '.', ',', ':', ';', "'", '"', '|', '!', '·'])

/** 宽半角字符集合（13px 字号下宽度约为 10px）。 */
const WIDE_ASCII = new Set(['W', 'M', 'w', 'm', '@', '%'])

/** 对话条规划所需的最小对话描述。 */
export interface BotChatStripItem {
  id: string
  /** 对话实际展示标题（用于估算标签自然宽度）。 */
  title: string
  /** 最近活跃时间戳（毫秒），用于对非默认对话降序排序。 */
  activityAt: number
  /** 是否带有前导图标（默认对话或外部渠道对话）。 */
  hasLeadIcon?: boolean
}

export interface PlanBotChatStripInput<T extends BotChatStripItem> {
  /** 当前开放（未归档）对话列表。 */
  chats: readonly T[]
  /** 默认对话 ID；若存在于 `chats` 中，常规模式下固定排在首位。 */
  defaultChatId: string | null
  /** 当前活跃（正在查看）的对话 ID，必须保证出现在可见列表中。 */
  shownChatId: string
  /** 对话条容器当前实测宽度（px）；未测量或非正值时回退到默认可见数。 */
  containerWidth: number | null
}

export interface BotChatStripPlan<T extends BotChatStripItem> {
  /** 最终展示在对话条上的有序对话列表。 */
  visible: T[]
  /** 未在对话条上展示、收进溢出菜单的对话数量。 */
  hiddenCount: number
  /** 全部开放对话按规范顺序（默认对话置顶 + 其余按最近活跃降序）排列的列表。 */
  ordered: T[]
  /** 容器是否处于极窄紧凑尾部模式（<= 360px）。 */
  compactEnd: boolean
}

/** 判断 Unicode 码点是否为全角 / CJK / 假名 / 韩文 / Emoji 等宽字符。 */
function isWideCodePoint(codePoint: number): boolean {
  return (
    codePoint >= 0x2e80 ||
    (codePoint >= 0x1100 && codePoint <= 0x11ff) ||
    (codePoint >= 0x2329 && codePoint <= 0x232a)
  )
}

/**
 * 在 13px UI 字号下轻量估算对话标题文本宽度（px），无 DOM 测量开销；
 * 超过标签最大宽度后提前截断，保持 O(1) 常数级开销。
 */
export function estimateChatTitleWidth(title: string): number {
  let width = 0
  for (const ch of title) {
    const codePoint = ch.codePointAt(0) ?? 0
    if (isWideCodePoint(codePoint)) {
      width += 13
    } else if (NARROW_ASCII.has(ch)) {
      width += 4.5
    } else if (WIDE_ASCII.has(ch)) {
      width += 10
    } else {
      width += 7.5
    }
    if (width >= BOT_CHAT_CHIP_MAX_WIDTH) {
      return BOT_CHAT_CHIP_MAX_WIDTH
    }
  }
  return Math.ceil(width)
}

/**
 * 估算单个对话标签的自然宽度（px），钳位在 `[BOT_CHAT_CHIP_MIN_WIDTH, BOT_CHAT_CHIP_MAX_WIDTH]`。
 */
export function estimateBotChatChipWidth(
  item: Pick<BotChatStripItem, 'title' | 'hasLeadIcon'>,
): number {
  const chrome = CHIP_BASE_CHROME + (item.hasLeadIcon ? CHIP_LEAD_ICON_WIDTH : 0)
  const raw = chrome + estimateChatTitleWidth(item.title)
  return Math.min(BOT_CHAT_CHIP_MAX_WIDTH, Math.max(BOT_CHAT_CHIP_MIN_WIDTH, raw))
}

/**
 * 估算右侧「全部 N」或「+M · 全部 N」触发按钮所需宽度（px）。
 */
export function estimateBotChatEndWidth(
  totalCount: number,
  hiddenCount: number,
  compactEnd: boolean,
): number {
  const totalDigits = String(Math.max(0, Math.floor(totalCount))).length
  if (hiddenCount <= 0) {
    return 92 + totalDigits * 7
  }
  const hiddenDigits = String(Math.max(1, Math.floor(hiddenCount))).length
  if (compactEnd) {
    return 44 + hiddenDigits * 7
  }
  return 100 + hiddenDigits * 7 + totalDigits * 7
}

/** 按指定槽位数上限截取可见对话，确保当前活跃对话始终可见且不破坏前排顺序。 */
function pickBySlotLimit<T extends BotChatStripItem>(
  ordered: readonly T[],
  shown: T,
  limit: number,
): T[] {
  const cap = Math.max(BOT_CHAT_STRIP_MIN_VISIBLE, Math.min(limit, ordered.length))
  if (cap === 1) {
    return [shown]
  }
  const lead = ordered[0]!
  const recent = ordered.slice(1)
  const maxRecent = cap - 1
  const strip = recent.slice(0, maxRecent)
  if (shown.id !== lead.id && !strip.some((chat) => chat.id === shown.id)) {
    return [lead, ...strip.slice(0, maxRecent - 1), shown]
  }
  return [lead, ...strip]
}

/**
 * 根据对话条容器可用宽度与对话列表，动态规划可见对话标签与溢出计数：
 * 1. 无有效容器宽度时回退到默认 5 个；
 * 2. 优先检验全量能否在无 `+N` 模式下放下，从根源消除临界宽度处的溢出态来回振荡；
 * 3. 存在溢出时先为默认对话与当前活跃对话预留空间，再按最近活跃度顺次铺满，
 *    同时保持极窄屏至少展示当前活跃对话、超宽屏不超过上限 `BOT_CHAT_STRIP_MAX_VISIBLE`。
 */
export function planBotChatStrip<T extends BotChatStripItem>({
  chats,
  defaultChatId,
  shownChatId,
  containerWidth,
}: PlanBotChatStripInput<T>): BotChatStripPlan<T> {
  if (chats.length === 0) {
    return { visible: [], hiddenCount: 0, ordered: [], compactEnd: false }
  }

  const lead = (defaultChatId ? chats.find((chat) => chat.id === defaultChatId) : null) ?? chats[0]!
  const others = chats.filter((chat) => chat.id !== lead.id)
  const recent = [...others].sort((a, b) => b.activityAt - a.activityAt)
  const ordered = [lead, ...recent]
  const shown = ordered.find((chat) => chat.id === shownChatId) ?? lead

  if (containerWidth === null || !Number.isFinite(containerWidth) || containerWidth <= 0) {
    const visible = pickBySlotLimit(ordered, shown, BOT_CHAT_STRIP_DEFAULT_VISIBLE)
    return {
      visible,
      hiddenCount: ordered.length - visible.length,
      ordered,
      compactEnd: false,
    }
  }

  const compactEnd = containerWidth <= BOT_CHAT_STRIP_COMPACT_END_BREAKPOINT
  const paddingX = compactEnd ? STRIP_COMPACT_PADDING_X : STRIP_PADDING_X
  const fitWidthOf = (chat: T): number =>
    Math.min(estimateBotChatChipWidth(chat), BOT_CHAT_CHIP_COMFORT_WIDTH)

  // 第一步：判断是否可以在不显示 +N 溢出标识时全部放下。
  if (ordered.length <= BOT_CHAT_STRIP_MAX_VISIBLE) {
    const endAllWidth = estimateBotChatEndWidth(ordered.length, 0, compactEnd)
    const availableAll = containerWidth - paddingX - endAllWidth - STRIP_END_GAP
    let totalFitWidth = 0
    for (let i = 0; i < ordered.length; i++) {
      totalFitWidth += fitWidthOf(ordered[i]!)
      if (i > 0) totalFitWidth += STRIP_CHIP_GAP
    }
    if (totalFitWidth <= availableAll) {
      return {
        visible: ordered,
        hiddenCount: 0,
        ordered,
        compactEnd,
      }
    }
  }

  // 只有一个对话时即使容器极窄也无需隐藏。
  if (ordered.length === 1) {
    return {
      visible: [lead],
      hiddenCount: 0,
      ordered,
      compactEnd,
    }
  }

  // 第二步：存在隐藏对话，按溢出态尾部宽度预留并贪心填充可见标签。
  const maxHiddenEstimate = Math.max(1, ordered.length - 1)
  const endOverflowWidth = estimateBotChatEndWidth(ordered.length, maxHiddenEstimate, compactEnd)
  const availableOverflow = Math.max(
    0,
    containerWidth - paddingX - endOverflowWidth - STRIP_END_GAP,
  )
  const maxVisibleCap = Math.min(BOT_CHAT_STRIP_MAX_VISIBLE, ordered.length - 1)

  if (shown.id === lead.id) {
    const visible: T[] = [lead]
    let usedWidth = fitWidthOf(lead)
    for (const candidate of recent) {
      if (visible.length >= maxVisibleCap) break
      const nextWidth = usedWidth + STRIP_CHIP_GAP + fitWidthOf(candidate)
      if (nextWidth > availableOverflow) break
      visible.push(candidate)
      usedWidth = nextWidth
    }
    return {
      visible,
      hiddenCount: ordered.length - visible.length,
      ordered,
      compactEnd,
    }
  }

  const leadFit = fitWidthOf(lead)
  const shownFit = fitWidthOf(shown)
  const minPairWidth = leadFit + STRIP_CHIP_GAP + shownFit

  // 极窄屏连默认对话 + 当前活跃对话都放不下时，保底仅展示当前活跃对话。
  if (maxVisibleCap < 2 || minPairWidth > availableOverflow) {
    return {
      visible: [shown],
      hiddenCount: ordered.length - 1,
      ordered,
      compactEnd,
    }
  }

  // 先锁定默认对话与当前活跃对话的预算，再按最近活跃顺序向剩余空间填充其他对话。
  const extras: T[] = []
  let usedWidth = minPairWidth
  for (const candidate of recent) {
    if (candidate.id === shown.id) continue
    if (extras.length + 2 >= maxVisibleCap) break
    const nextWidth = usedWidth + STRIP_CHIP_GAP + fitWidthOf(candidate)
    if (nextWidth > availableOverflow) break
    extras.push(candidate)
    usedWidth = nextWidth
  }

  // 若当前活跃对话本身位于前排活跃区间，维持其在 ordered 中的自然位置避免切页跳动；
  // 若是从溢出区选中的旧对话，则追加至末尾与前排最近对话清晰区分。
  const shownRecentIndex = recent.findIndex((chat) => chat.id === shown.id)
  const visible: T[] =
    shownRecentIndex >= 0 && shownRecentIndex <= extras.length
      ? [lead, ...extras.slice(0, shownRecentIndex), shown, ...extras.slice(shownRecentIndex)]
      : [lead, ...extras, shown]

  return {
    visible,
    hiddenCount: ordered.length - visible.length,
    ordered,
    compactEnd,
  }
}
