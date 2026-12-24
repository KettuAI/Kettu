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

/** The least time between two reads of a session's context that nobody asked for by hand. */
export const CONTEXT_REFRESH_MS = 2_000
