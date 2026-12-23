import { orderBotChats, type BotChatOrder } from '@shared/bot-chat-order'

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
 * 标签在无状态点时的最小固定非文本占用宽度（px）：
 * 左内边距 10 + 右内边距 4 + 内部间距 2 + 关闭/归档按钮 20 = 36px。
 * 与 `.kbw-chat[data-dismissable]` 及 `.kbw-chat__action` 的几何尺寸一致。
 */
const CHIP_MIN_CHROME = 36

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
  /** 最近活跃时间戳（毫秒），用于溢出裁剪时挑选保留的近期对话与全部列表排序。 */
  activityAt: number
  /** 对话创建/打开时间戳（毫秒），用于可见非默认标签按创建顺序稳定排列、新标签落在末尾。 */
  createdAt?: number
  /** 调用方透传原始对话对象时，自动回退读取 `chat.createdAt`。 */
  chat?: { createdAt?: number }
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
  /** The order the user dragged the chats into in the sidebar, which the tabs then follow. */
  order?: BotChatOrder
  /** 对话条容器当前实测宽度（px）；未测量或非正值时回退到默认可见数。 */
  containerWidth: number | null
}

/**
 * 对话标签的 Flex 布局档位：
 * - `short`：自然宽 ≤ 76px，禁用收缩以精准落实 `min(自然宽, 76px)`，既不撑胖极短标题也不压扁「新对话」；
 * - `medium`：自然宽 > 76px 且估算宽 ≤ 156px，保持自然宽并以 `76px` 作为最小宽度兜底；
 * - `long`：估算宽 > 156px，以 `156px` 作为有界 `flex-basis` 对齐 `planBotChatStrip()` 预算，消除 Flexbox 冻结效应。
 */
export type BotChatChipFlexTier = 'short' | 'medium' | 'long'

export interface BotChatChipFlexSpec {
  /** 标签 Flex 布局档位。 */
  tier: BotChatChipFlexTier
  /** 与 `planBotChatStrip()` 对齐的 CSS `flex-basis`（短/中标题为 `'auto'`，长标题为 `156`）。 */
  flexBasis: 'auto' | number
  /** 仅长标题在容器存在余量时于 `[156, maxWidth]` 间自然舒展。 */
  flexGrow: 0 | 1
  /** 自然宽 ≤ 76px 的短标题禁用收缩，防止被长标题挤成「新.」或 `0px`。 */
  flexShrink: 0 | 1
  /** CSS `min-width` 下限（px）；`short` 档由 `flexShrink: 0` 维持真实自然宽，不强制撑宽至 76px。 */
  minWidth: number
  /** CSS `max-width` 上限（px）；长标题按估算自然宽钳位在 `[156, 204]`，避免宽屏右侧留白。 */
  maxWidth: number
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
 * 估算单个对话标签在无状态点时的自然宽度（px，不做 76px 下限钳位），
 * 用于准确判断短标题（如 3 字「新对话」≈ 75px）是否小于等于 `BOT_CHAT_CHIP_MIN_WIDTH`。
 */
export function estimateBotChatChipNaturalWidth(
  item: Pick<BotChatStripItem, 'title' | 'hasLeadIcon'>,
): number {
  const chrome = CHIP_MIN_CHROME + (item.hasLeadIcon ? CHIP_LEAD_ICON_WIDTH : 0)
  return chrome + estimateChatTitleWidth(item.title)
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
 * 为单个可见对话标签计算与 `planBotChatStrip()` 宽度预算一致的 Flexbox 参数：
 * 1. 自然宽 ≤ 76px 的短标题：保持自然宽并禁用收缩，落实 `min(自然宽, 76px)` 保护；
 * 2. 估算宽 ≤ 156px 的中短标题：保持自然宽并设置 `min-width: 76px` 保护，避免 `.kbw-chat__t` 归零；
 * 3. 估算宽 > 156px 的长标题：以 `156px`（`BOT_CHAT_CHIP_COMFORT_WIDTH`）作为有界 `flex-basis`，
 *    消除 W3C Flexbox §9.7 下因 `flex-basis: auto`（未截断文本宽）导致的 204px 冻结挤压效应。
 */
export function resolveBotChatChipFlex(
  item: Pick<BotChatStripItem, 'title' | 'hasLeadIcon'>,
): BotChatChipFlexSpec {
  const naturalWidth = estimateBotChatChipNaturalWidth(item)
  if (naturalWidth <= BOT_CHAT_CHIP_MIN_WIDTH) {
    return {
      tier: 'short',
      flexBasis: 'auto',
      flexGrow: 0,
      flexShrink: 0,
      minWidth: 0,
      maxWidth: BOT_CHAT_CHIP_MAX_WIDTH,
    }
  }

  const estimatedWidth = estimateBotChatChipWidth(item)
  if (estimatedWidth <= BOT_CHAT_CHIP_COMFORT_WIDTH) {
    return {
      tier: 'medium',
      flexBasis: 'auto',
      flexGrow: 0,
      flexShrink: 1,
      minWidth: BOT_CHAT_CHIP_MIN_WIDTH,
      maxWidth: BOT_CHAT_CHIP_MAX_WIDTH,
    }
  }

  return {
    tier: 'long',
    flexBasis: BOT_CHAT_CHIP_COMFORT_WIDTH,
    flexGrow: 1,
    flexShrink: 1,
    minWidth: BOT_CHAT_CHIP_MIN_WIDTH,
    maxWidth: Math.min(BOT_CHAT_CHIP_MAX_WIDTH, estimatedWidth),
  }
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

function createdAtOf(item: BotChatStripItem): number | null {
  const value = item.createdAt ?? item.chat?.createdAt
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * 非默认可见标签的稳定排列规则：按创建/打开时间升序排列（新对话自然追加到末尾），
 * 缺失创建时间时回退按活跃时间升序，最后按 ID 兜底，避免发消息或切换标签时来回跳动。
 */
function compareTabOrder(a: BotChatStripItem, b: BotChatStripItem): number {
  const ca = createdAtOf(a)
  const cb = createdAtOf(b)
  if (ca !== null && cb !== null && ca !== cb) return ca - cb
  if (ca !== null && cb === null) return -1
  if (ca === null && cb !== null) return 1
  if (a.activityAt !== b.activityAt) return a.activityAt - b.activityAt
  return a.id.localeCompare(b.id)
}

/** 默认对话固定置首，其余可见非默认标签按 `compare` 排列。 */
function orderVisibleTabs<T extends BotChatStripItem>(
  lead: T,
  rest: readonly T[],
  compare: (a: T, b: T) => number,
): T[] {
  if (rest.length <= 1) return [lead, ...rest]
  return [lead, ...[...rest].sort(compare)]
}

/** 按指定槽位数上限截取可见对话，按最近活跃挑选子集并保持非默认标签的稳定创建顺序。 */
function pickBySlotLimit<T extends BotChatStripItem>(
  ordered: readonly T[],
  shown: T,
  limit: number,
  compare: (a: T, b: T) => number,
): T[] {
  const cap = Math.max(BOT_CHAT_STRIP_MIN_VISIBLE, Math.min(limit, ordered.length))
  if (cap === 1) {
    return [shown]
  }
  const lead = ordered[0]!
  const recent = ordered.slice(1)
  const maxRecent = cap - 1
  const strip = recent.slice(0, maxRecent)
  const picked =
    shown.id !== lead.id && !strip.some((chat) => chat.id === shown.id)
      ? [...strip.slice(0, maxRecent - 1), shown]
      : strip
  return orderVisibleTabs(lead, picked, compare)
}

/**
 * 根据对话条容器可用宽度与对话列表，动态规划可见对话标签与溢出计数：
 * 1. 无有效容器宽度时回退到默认 5 个；
 * 2. 优先检验全量能否在无 `+N` 模式下放下，从根源消除临界宽度处的溢出态来回振荡；
 * 3. 存在溢出时先为默认对话与当前活跃对话预留空间，再按最近活跃度挑选保留子集；
 * 4. 最终可见标签始终保持默认对话置首、非默认标签按创建顺序升序排列（新标签落在末尾），
 *    同时保持极窄屏至少展示当前活跃对话、超宽屏不超过上限 `BOT_CHAT_STRIP_MAX_VISIBLE`。
 */
export function planBotChatStrip<T extends BotChatStripItem>({
  chats,
  defaultChatId,
  shownChatId,
  order,
  containerWidth,
}: PlanBotChatStripInput<T>): BotChatStripPlan<T> {
  if (chats.length === 0) {
    return { visible: [], hiddenCount: 0, ordered: [], compactEnd: false }
  }

  const lead = (defaultChatId ? chats.find((chat) => chat.id === defaultChatId) : null) ?? chats[0]!
  const others = chats.filter((chat) => chat.id !== lead.id)
  const ordered = orderBotChats(
    chats.map((chat) => ({ id: chat.id, chat, createdAt: createdAtOf(chat) ?? 0 })),
    lead.id,
    order,
    ({ chat }) => chat.activityAt,
  ).map(({ chat }) => chat)
  const recent = ordered.slice(1)
  const compareTabs = order
    ? (a: T, b: T) => ordered.indexOf(a) - ordered.indexOf(b)
    : compareTabOrder
  const shown = ordered.find((chat) => chat.id === shownChatId) ?? lead

  if (containerWidth === null || !Number.isFinite(containerWidth) || containerWidth <= 0) {
    const visible = pickBySlotLimit(ordered, shown, BOT_CHAT_STRIP_DEFAULT_VISIBLE, compareTabs)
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
        visible: orderVisibleTabs(lead, others, compareTabs),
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
    const picked: T[] = []
    let usedWidth = fitWidthOf(lead)
    for (const candidate of recent) {
      if (picked.length + 1 >= maxVisibleCap) break
      const nextWidth = usedWidth + STRIP_CHIP_GAP + fitWidthOf(candidate)
      if (nextWidth > availableOverflow) break
      picked.push(candidate)
      usedWidth = nextWidth
    }
    const visible = orderVisibleTabs(lead, picked, compareTabs)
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

  const visible = orderVisibleTabs(lead, [...extras, shown], compareTabs)

  return {
    visible,
    hiddenCount: ordered.length - visible.length,
    ordered,
    compactEnd,
  }
}
