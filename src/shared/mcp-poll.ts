// Pure state machine and poll runner for polled MCP server records (calls and logs),
// keeping request failures distinct from an explicit empty list so transient errors
// preserve previously loaded data instead of falsely showing empty states.

export interface McpPollState<T> {
  /** Host + server scope that this state belongs to. */
  scopeKey: string | null
  /** Query key (scope + filters) that `items` belongs to. */
  itemsKey: string | null
  /** Last successfully loaded items, or null before any successful load. */
  items: T[] | null
  /** Serialized snapshot of `items` used to avoid redundant updates on identical polls. */
  serialized: string | undefined
  /** Latest error message from a failed poll, or null when the latest poll succeeded. */
  error: string | null
}

export type McpPollViewState = 'loading' | 'error' | 'empty' | 'ready'

export function createMcpPollState<T>(scopeKey: string | null = null): McpPollState<T> {
  return {
    scopeKey,
    itemsKey: null,
    items: null,
    serialized: undefined,
    error: null,
  }
}

/** Resets poll state when viewing a different host or server scope. */
export function scopeMcpPollState<T>(state: McpPollState<T>, scopeKey: string): McpPollState<T> {
  return state.scopeKey === scopeKey ? state : createMcpPollState<T>(scopeKey)
}

/**
 * Applies a successful poll response. Clears any prior error even when the payload matches
 * the previously serialized snapshot so recovery always dismisses stale-data warnings.
 */
export function reduceMcpPollSuccess<T>(
  state: McpPollState<T>,
  items: T[],
  queryKey: string,
  scopeKey: string,
): McpPollState<T> {
  const base = scopeMcpPollState(state, scopeKey)
  const serialized = JSON.stringify(items)
  if (base.items !== null && base.itemsKey === queryKey && base.serialized === serialized) {
    return base.error === null ? base : { ...base, error: null }
  }
  return {
    scopeKey,
    itemsKey: queryKey,
    items,
    serialized,
    error: null,
  }
}

/**
 * Applies a failed poll response. Preserves previously loaded items when they belong to the
 * same query key so transient disconnections show stale data + an error banner rather than
 * clearing the list into a false empty state.
 */
export function reduceMcpPollError<T>(
  state: McpPollState<T>,
  error: string,
  queryKey: string,
  scopeKey: string,
): McpPollState<T> {
  const base = scopeMcpPollState(state, scopeKey)
  const message = error.trim()
  if (base.items !== null && base.itemsKey === queryKey) {
    return base.error === message ? base : { ...base, error: message }
  }
  if (
    base.items === null &&
    base.itemsKey === null &&
    base.serialized === undefined &&
    base.error === message
  ) {
    return base
  }
  return {
    scopeKey,
    itemsKey: null,
    items: null,
    serialized: undefined,
    error: message,
  }
}

/** Classifies the current poll state for rendering loading, error, empty, or data views. */
export function mcpPollViewState<T>(state: McpPollState<T>): McpPollViewState {
  if (state.items === null) {
    return state.error === null ? 'loading' : 'error'
  }
  return state.items.length === 0 ? 'empty' : 'ready'
}

export interface McpPollRunner {
  /** Starts a poll attempt and ignores stale completions if superseded or disposed. */
  poll(): Promise<void>
  /** Stops accepting completions from in-flight polls. */
  dispose(): void
}

export function createMcpPollRunner<T>(options: {
  scopeKey: string
  queryKey: string
  fetch: () => Promise<T[]>
  formatError: (error: unknown) => string
  onUpdate: (updater: (prev: McpPollState<T>) => McpPollState<T>) => void
}): McpPollRunner {
  let disposed = false
  let latestSeq = 0

  return {
    async poll() {
      if (disposed) return
      const seq = ++latestSeq
      try {
        const items = await options.fetch()
        if (disposed || seq !== latestSeq) return
        options.onUpdate((prev) =>
          reduceMcpPollSuccess(prev, items, options.queryKey, options.scopeKey),
        )
      } catch (error) {
        if (disposed || seq !== latestSeq) return
        const message = options.formatError(error)
        options.onUpdate((prev) =>
          reduceMcpPollError(prev, message, options.queryKey, options.scopeKey),
        )
      }
    },
    dispose() {
      disposed = true
    },
  }
}
