// Ultra-thin leaf hook registry for renderer performance spans so app stores, markdown
// highlighters, and standalone artifact viewers never pull perf aggregation or app stores into
// startup or viewer bundles. The full implementation registers itself lazily via `perf-monitor.ts`.

export interface PerfSpanBridge {
  noteSnapshotTiming(sessionId: string, rpcMs: number, applyMs: number): void
  recordPatchFlush(
    batchList: readonly { patches: readonly unknown[] }[],
    applyMs: number,
    refetchCount: number,
  ): void
  recordWorkerTask(
    kind: 'diff' | 'highlight',
    queueMs: number,
    execMs: number,
    cacheHit?: boolean,
  ): void
}

let bridge: PerfSpanBridge | null = null

/** Connects or disconnects the lazily loaded renderer span aggregator bridge. */
export function setPerfSpanBridge(next: PerfSpanBridge | null): void {
  bridge = next
}

/** Runs `apply` while recording both host snapshot RPC wait and store apply time when active. */
export function measureSnapshotApply(
  sessionId: string,
  rpcStarted: number,
  apply: () => void,
): void {
  if (!bridge) {
    apply()
    return
  }
  const applyStart = performance.now()
  apply()
  bridge.noteSnapshotTiming(sessionId, applyStart - rpcStarted, performance.now() - applyStart)
}

/** Forwards a streaming patch-flush tick from `stores/threads.ts` to the active span bridge. */
export function recordPatchFlush(
  batchList: readonly { patches: readonly unknown[] }[],
  applyMs: number,
  refetchCount: number,
): void {
  bridge?.recordPatchFlush(batchList, applyMs, refetchCount)
}

/** Forwards a code-highlight or diff worker timing sample to the active span bridge. */
export function recordWorkerTask(
  kind: 'diff' | 'highlight',
  queueMs: number,
  execMs: number,
  cacheHit = false,
): void {
  bridge?.recordWorkerTask(kind, queueMs, execMs, cacheHit)
}
