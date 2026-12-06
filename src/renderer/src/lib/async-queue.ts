export type QueuePriority = 'high' | 'normal'

/** 排队中的任务在启动前被取消时抛出的错误（未指定 fallback 时使用）。 */
export class QueueCancelledError extends Error {
  constructor() {
    super('Queued task cancelled before start')
    this.name = 'QueueCancelledError'
  }
}

export interface EnqueueOptions<T> {
  /** 高优先级任务会插队到同级之前，适用于用户主动悬停/点击触发的请求。 */
  priority?: QueuePriority
  /** 取消或清空等待队列时的静默结算值；提供该值可避免产生未捕获的 Promise rejection。 */
  hasFallback?: boolean
  fallback?: T
}

export interface QueueTask<T> {
  promise: Promise<T>
  /** 任务是否已经获得并发槽位开始执行。 */
  isStarted: () => boolean
  /** 若仍在等待队列中，将其摘除并结算，返回 true；若已开始或已结束则返回 false。 */
  cancelIfQueued: () => boolean
  /** 若仍在等待队列中，将其提升至等待队列最前端。 */
  promote: () => void
}

export interface ConcurrencyQueue {
  enqueue: <T>(run: () => Promise<T>, options?: EnqueueOptions<T>) => QueueTask<T>
  /** 取消所有尚未开始执行的排队任务（已在运行中的任务继续完成）。 */
  clearPending: () => void
  /** 当前运行中与等待中的任务计数。 */
  stats: () => { active: number; pending: number }
}

interface PendingItem {
  run: () => Promise<unknown>
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
  hasFallback: boolean
  fallback: unknown
  started: boolean
  settled: boolean
}

/**
 * 创建带并发上限的异步任务队列，支持高优先级插队与启动前取消。
 * 用于限制总览页、侧边栏等批量挂载组件瞬间并发打出过多 IPC/SQLite 查询。
 */
export function createConcurrencyQueue(maxConcurrent: number): ConcurrencyQueue {
  const limit = Math.max(1, Math.floor(maxConcurrent))
  let active = 0
  const pending: PendingItem[] = []

  const settleCancelled = (item: PendingItem): void => {
    if (item.settled) return
    item.settled = true
    if (item.hasFallback) item.resolve(item.fallback)
    else item.reject(new QueueCancelledError())
  }

  const pump = (): void => {
    while (active < limit && pending.length > 0) {
      const item = pending.shift()!
      if (item.settled) continue
      item.started = true
      active += 1
      Promise.resolve()
        .then(() => item.run())
        .then(
          (value) => {
            if (!item.settled) {
              item.settled = true
              item.resolve(value)
            }
          },
          (error: unknown) => {
            if (!item.settled) {
              item.settled = true
              item.reject(error)
            }
          },
        )
        .finally(() => {
          active -= 1
          pump()
        })
    }
  }

  return {
    enqueue<T>(run: () => Promise<T>, options?: EnqueueOptions<T>): QueueTask<T> {
      let resolve!: (value: T) => void
      let reject!: (reason: unknown) => void
      const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
      })
      const item: PendingItem = {
        run,
        resolve: resolve as (value: unknown) => void,
        reject,
        hasFallback: options?.hasFallback ?? false,
        fallback: options?.fallback,
        started: false,
        settled: false,
      }
      if (options?.priority === 'high') pending.unshift(item)
      else pending.push(item)
      pump()

      return {
        promise,
        isStarted: () => item.started,
        cancelIfQueued: () => {
          if (item.started || item.settled) return false
          const index = pending.indexOf(item)
          if (index === -1) return false
          pending.splice(index, 1)
          settleCancelled(item)
          return true
        },
        promote: () => {
          if (item.started || item.settled) return
          const index = pending.indexOf(item)
          if (index > 0) {
            pending.splice(index, 1)
            pending.unshift(item)
          }
        },
      }
    },

    clearPending(): void {
      if (pending.length === 0) return
      const dropped = pending.splice(0, pending.length)
      for (const item of dropped) settleCancelled(item)
    },

    stats() {
      return { active, pending: pending.length }
    },
  }
}
