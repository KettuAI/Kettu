// How long the agent manager waits.

export const OPENCODE_WATCH_DEBOUNCE_MS = 400

/** How many agents that do not run start at once to read their stale options again. */
export const MAX_CONCURRENT_STALE_OPTIONS_READS = 2

// A stop waits this long at most for a hidden session's removal, well under the 6 s main gives
// the host to stop on quit; removing takes milliseconds unless the agent hangs.
export const REMOVAL_WAIT_MS = 1_000

/** How long signing agy in again with the Google sign-in it holds may take. */
export const SIGN_IN_CHECK_MS = 30_000

/** How long a message waits for the running agy to say which account it is on. */
export const SHARED_ACCOUNT_READ_MS = 2_000

/** The reset credits are not asked for twice within this, however a read was started. */
export const RESETS_GAP_MS = 5_000

/** How soon a read that fell short of the credits' expiries is tried again. */
export const RESETS_RETRY_MS = 20_000

/** How long `claude auth status` may take; it answers from the stored sign-in, without a request. */
export const CLAUDE_AUTH_STATUS_MS = 10_000

/** 存在已过期窗口时的短防抖间隔（10 秒），避免重置时间已过却仍被 60 秒常规冷却拦截。 */
export const EXPIRED_LIMITS_DEBOUNCE_MS = 10_000

/** 瞬时读取失败时的指数退避起步上限（1 分钟），避免单次超时直接锁死 5 分钟。 */
export const LIMITS_BACKOFF_BASE_CAP_MS = 60_000

/** 瞬时读取失败时的指数退避最大上限（15 分钟），防止偶发波动长期卡在旧缓存上。 */
export const LIMITS_BACKOFF_MAX_MS = 15 * 60_000

/** 空闲 Antigravity 账号已有配额缓存时的最大陈旧阈值（15 分钟），超时后由后台定时自动补刷。 */
export const IDLE_ANTIGRAVITY_STALE_MS = 15 * 60_000

/** Rate limit for repeated diagnostic events while Antigravity plan limit reads remain deferred. */
export const DEFERRED_LIMITS_LOG_INTERVAL_MS = 15 * 60_000

/** Retry cooldown after a busy-period ACP `/usage` attempt yields no usable limits (#7227). */
export const AGY_ACP_DEFER_COOLDOWN_MS = 5 * 60_000

/** Waits for `promise`, which never rejects, for at most `ms`. */
export function settledWithin(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null
  return Promise.race([
    promise,
    new Promise<void>((resolve) => (timer = setTimeout(resolve, ms))),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}
