// 同一时刻最多运行一轮刷新，区分“只读加入”与“变更触发”两种合并语义。

export interface Coalescer<T> {
  /**
   * 变更触发：推进版本号。
   * 若当前无在途运行则立即启动；若已有在途运行，则安排在当前轮结束后再跑一轮跟进运行，
   * 确保调用方一定能看到变更之后的最新结果。
   */
  invalidateAndRun(): Promise<T>
  /**
   * 只读加入：不推进版本号。
   * 若当前已有在途运行且自该轮启动后没有新的失效事件，直接复用在途 Promise 且不触发跟进轮；
   * 若在途运行启动后已经发生过失效事件，则复用/安排跟进轮以避免读到过期结果。
   */
  joinOrRun(): Promise<T>
  /** 兼容既有调用方，语义等价于 `invalidateAndRun()`。 */
  request(): Promise<T>
}

export function createCoalescer<T>(run: () => Promise<T>): Coalescer<T> {
  let version = 0
  let inFlight: Promise<T> | null = null
  let inFlightVersion = 0
  let followUp: Promise<T> | null = null
  let resolveFollowUp: ((value: T) => void) | null = null
  let rejectFollowUp: ((reason: unknown) => void) | null = null

  function invokeRun(): Promise<T> {
    try {
      return run()
    } catch (error) {
      return Promise.reject(error)
    }
  }

  function onSettled(current: Promise<T>): void {
    if (inFlight !== current) return
    if (followUp !== null) {
      // 在交出当前 inFlight 之前同步衔接跟进轮，杜绝微任务间隙并发启动两轮。
      const resolve = resolveFollowUp!
      const reject = rejectFollowUp!
      followUp = null
      resolveFollowUp = null
      rejectFollowUp = null
      start().then(resolve, reject)
    } else {
      inFlight = null
    }
  }

  function start(): Promise<T> {
    inFlightVersion = version
    const current = invokeRun().then(
      (value) => {
        onSettled(current)
        return value
      },
      (error: unknown) => {
        onSettled(current)
        throw error
      },
    )
    inFlight = current
    return current
  }

  function ensureFollowUp(): Promise<T> {
    if (!followUp) {
      followUp = new Promise<T>((resolve, reject) => {
        resolveFollowUp = resolve
        rejectFollowUp = reject
      })
    }
    return followUp
  }

  function invalidateAndRun(): Promise<T> {
    version += 1
    if (!inFlight) return start()
    return ensureFollowUp()
  }

  function joinOrRun(): Promise<T> {
    if (!inFlight) return start()
    if (version === inFlightVersion) return inFlight
    return ensureFollowUp()
  }

  return {
    invalidateAndRun,
    joinOrRun,
    request: invalidateAndRun,
  }
}
