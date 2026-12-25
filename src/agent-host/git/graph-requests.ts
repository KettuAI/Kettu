// Per-owner cancellable `git.graph` request tracker and cached/filtered graph read orchestration.

import type { BranchGraphPage } from '@shared/git'
import type { GitServiceApi } from './api'
import type { Exec } from './exec'
import {
  normalizeBranchGraphOptions,
  readBranchGraph,
  readBranchGraphRefs,
  type BranchGraphRefsSnapshot,
} from './graph'

export type GitGraphRequestOptions = Parameters<GitServiceApi['graph']>[1]

export interface GraphPageCacheState {
  refsEpoch: number
  refs: BranchGraphRefsSnapshot | null
  pages: Map<string, BranchGraphPage>
}

export interface GraphReadContext {
  exec: Exec
  repoRoot: string
  watcherAlive: boolean
  getRefsEpoch: () => number
  graphCache: GraphPageCacheState
  graphRefsLoads: Map<string, Promise<BranchGraphRefsSnapshot>>
  graphLoads: Map<string, Promise<BranchGraphPage>>
  cacheSize: number
  lruGet: <K, V>(map: Map<K, V>, key: K) => V | undefined
  lruSet: <K, V>(map: Map<K, V>, key: K, value: V, limit: number) => void
  dedupe: <T>(map: Map<string, Promise<T>>, key: string, load: () => Promise<T>) => Promise<T>
}

/** Tracks in-flight cancellable `git.graph` requests per port/owner and aborts them on demand. */
export class GraphRequestTracker {
  private readonly active = new Map<string, AbortController>()

  private key(ownerId: string, requestId: string): string {
    return `${ownerId}\0${requestId}`
  }

  begin(
    ownerId: string | undefined,
    requestId: string | undefined,
  ): {
    key: string | null
    controller: AbortController | null
  } {
    if (!ownerId || !requestId) return { key: null, controller: null }
    const reqKey = this.key(ownerId, requestId)
    this.active.get(reqKey)?.abort()
    const controller = new AbortController()
    this.active.set(reqKey, controller)
    return { key: reqKey, controller }
  }

  finish(key: string | null, controller: AbortController | null): void {
    if (key !== null && this.active.get(key) === controller) {
      this.active.delete(key)
    }
  }

  cancel(ownerId: string, requestId: string): boolean {
    const reqKey = this.key(ownerId, requestId)
    const controller = this.active.get(reqKey)
    if (!controller) return false
    this.active.delete(reqKey)
    controller.abort()
    return true
  }

  cancelOwner(ownerId: string): void {
    const prefix = `${ownerId}\0`
    for (const [key, controller] of [...this.active]) {
      if (!key.startsWith(prefix)) continue
      this.active.delete(key)
      controller.abort()
    }
  }

  abortAll(): void {
    for (const controller of this.active.values()) controller.abort()
    this.active.clear()
  }
}

/** Executes a cached unfiltered or cancellable filtered `git.graph` read for one repository. */
export async function executeBranchGraphRead(
  tracker: GraphRequestTracker,
  ctx: GraphReadContext,
  options?: GitGraphRequestOptions,
): Promise<BranchGraphPage> {
  const normalized = normalizeBranchGraphOptions(options)
  const { key: reqKey, controller } = tracker.begin(options?.ownerId, options?.requestId)
  const signal = controller?.signal

  try {
    const epoch = ctx.getRefsEpoch()
    const loadRefs = (): Promise<BranchGraphRefsSnapshot> => {
      const cachedRefs =
        ctx.watcherAlive && ctx.graphCache.refsEpoch === epoch ? ctx.graphCache.refs : null
      if (cachedRefs) return Promise.resolve(cachedRefs)
      return ctx.dedupe(ctx.graphRefsLoads, String(epoch), async () => {
        const snapshot = await readBranchGraphRefs(ctx.exec, ctx.repoRoot)
        if (ctx.getRefsEpoch() === epoch) {
          if (ctx.graphCache.refsEpoch !== epoch) {
            ctx.graphCache.pages.clear()
            ctx.graphCache.refsEpoch = epoch
          }
          ctx.graphCache.refs = snapshot
        }
        return snapshot
      })
    }

    if (normalized.filter !== null || signal !== undefined) {
      if (signal?.aborted) {
        return {
          commits: [],
          headOid: null,
          currentBranch: null,
          detached: false,
          hasMore: false,
          nextSkip: normalized.skip,
          remotes: [],
          cancelled: true,
        }
      }
      const refs = await loadRefs()
      return await readBranchGraph(
        ctx.exec,
        ctx.repoRoot,
        { ...normalized, ...(signal ? { signal } : {}) },
        refs,
      )
    }

    const scopeKey = normalized.ref ? `ref:${normalized.ref}` : normalized.head ? 'head' : 'all'
    const pageKey = `${normalized.limit}:${normalized.skip}:${scopeKey}:${normalized.stats ? 'stats' : 'plain'}`
    if (ctx.watcherAlive && ctx.graphCache.refsEpoch === epoch) {
      const cached = ctx.lruGet(ctx.graphCache.pages, pageKey)
      if (cached) return cached
    }
    return await ctx.dedupe(ctx.graphLoads, `${epoch}:${pageKey}`, async () => {
      const refs = await loadRefs()
      const page = await readBranchGraph(ctx.exec, ctx.repoRoot, normalized, refs)
      if (ctx.getRefsEpoch() === epoch) {
        if (ctx.graphCache.refsEpoch !== epoch) {
          ctx.graphCache.pages.clear()
          ctx.graphCache.refs = null
          ctx.graphCache.refsEpoch = epoch
        }
        if (ctx.graphCache.refs === null) ctx.graphCache.refs = refs
        ctx.lruSet(ctx.graphCache.pages, pageKey, page, ctx.cacheSize)
      }
      return page
    })
  } finally {
    tracker.finish(reqKey, controller)
  }
}
