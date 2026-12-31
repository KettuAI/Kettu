/** What fills a session's context, as the agent's own report breaks it down. */
export interface ContextBreakdown {
  model: string | null
  used: number
  size: number
  /** Auto-compact threshold in tokens when configured strictly below `size`. */
  autoCompactWindow?: number
  /** In the report's order, free space and the autocompact buffer included. */
  categories: { name: string; tokens: number; share: number | null }[]
  lists: ContextList[]
  observedAt: number
}

export interface ContextList {
  name: string
  items: { name: string; detail: string | null; tokens: string }[]
}

export interface ContextDefinitionEstimate {
  name: string
  tokens: number | null
}

export interface ContextEstimates {
  skills: ContextDefinitionEstimate[] | null
  mcpServers: ContextDefinitionEstimate[] | null
}

/** The last successful snapshot and the state of its refresh, shared with every viewer. */
export interface ContextReport {
  /**
   * The count the breakdown gave, or, when the agent had none, the usage it was asked for. Empty
   * until a first answer: see contextKey.
   */
  key: string
  breakdown: ContextBreakdown | null
  loading: boolean
  error: string | null
}

/** What a report's count is compared by, the same in the host and in every viewer. */
export const contextKey = (count: { used: number; size: number } | null | undefined): string =>
  `${count?.used ?? 0}/${count?.size ?? 0}`

/**
 * The effective context window used for display and usage share: the configured auto-compact
 * threshold when strictly narrower than the model's full `size`, otherwise `size`.
 */
export function effectiveContextWindow(
  usage: { size: number; autoCompactWindow?: number | null } | null | undefined,
): number {
  if (!usage) return 0
  const size = Number.isFinite(usage.size) ? Math.max(0, usage.size) : 0
  const compact = usage.autoCompactWindow
  if (
    typeof compact === 'number' &&
    Number.isFinite(compact) &&
    compact > 0 &&
    (size === 0 || compact < size)
  ) {
    return compact
  }
  return size
}

/**
 * The model's full context window when an auto-compact limit narrows the displayed window below it;
 * null when no narrower auto-compact limit applies.
 */
export function modelContextWindow(
  usage: { size: number; autoCompactWindow?: number | null } | null | undefined,
): number | null {
  if (!usage) return null
  const size = Number.isFinite(usage.size) ? Math.max(0, usage.size) : 0
  const compact = usage.autoCompactWindow
  return size > 0 &&
    typeof compact === 'number' &&
    Number.isFinite(compact) &&
    compact > 0 &&
    compact < size
    ? size
    : null
}

/** The least time between two reads of a session's context that nobody asked for by hand. */
export const CONTEXT_REFRESH_MS = 2_000
