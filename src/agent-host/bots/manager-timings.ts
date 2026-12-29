// How long the Bot manager waits and how much it keeps.

/** How long a grant card waits for the owner's own work, and for work from someone else. */
export const OWNER_ACCESS_WAIT_MS = 10 * 60_000

/** How far back a Bot's view lists hand-offs that ended. */
export const BOT_HANDOFF_VIEW_DAYS = 7

/** The most hand-offs a Bot's view lists. */
export const BOT_HANDOFF_VIEW_MAX = 100

export const EXTERNAL_ACCESS_WAIT_MS = 24 * 60 * 60_000

/** Debounce window (ms) for coalescing concurrent work reports into one main wakeup. */
export const REPORT_DEBOUNCE_MS = 1_500

/** How long state changes gather before the runtime file is written once. */
export const RUNTIME_SAVE_MS = 200

/** How often delivered work is checked for a merged change whose worktree can go. */
export const DELIVERY_SWEEP_EVERY_MS = 15 * 60_000

/** How often a cleanup something held up is checked for the end of that. */
export const HELD_CLEANUP_CHECK_MS = 5_000

/** The longest wait between two tries that had to look at the worktree. */
export const HELD_CLEANUP_MAX_MS = 15 * 60_000

/** How long after it ended work is still checked for a merge, or for a cleanup held up. */
export const DELIVERY_WATCH_MS = 7 * 24 * 60 * 60_000

/** Default inactivity window (ms) after a final reply or report_delivery before sending a non-destructive stall notice. */
export const DEFAULT_WORK_STALL_NOTICE_MS = 5 * 60_000

/** The most characters of what someone outside asked that a notice keeps. */
export const ASKED_CHARS = 280

/** How long work waits for its computer to come online before it expires. */
export const WAIT_HOST_MS = 24 * 60 * 60_000

/** The first and the longest wait before work whose session could not be looked at is again. */
export const WAITING_LOOK_MS = 15_000
export const WAITING_LOOK_MAX_MS = 15 * 60_000

/** How long the end of the app waits for a message that is just being handed over. */
export const HANDOVER_END_MS = 300

/** How often the Bots' temporary folders are swept. */
export const TEMP_SWEEP_EVERY_MS = 6 * 60 * 60_000

/** A turn failing this soon after its computer came back failed because of the cut. */
export const CUT_GRACE_MS = 2 * 60_000

/** A webhook call is answered by then, before the connector's 10 seconds run out. */
export const WEBHOOK_ANSWER_MS = 7_000

/** How long a timestamped webhook signature (Kettu/Gitee) is remembered for replay dedup. */
export const WEBHOOK_SEEN_MS = 10 * 60_000

/** How long an untimestamped GitHub webhook signature is remembered to prevent replay. */
export const GITHUB_WEBHOOK_SEEN_MS = 30 * 24 * 60 * 60_000

/** Waits before each further try of a callback; there are as many tries as waits plus one. */
export const WEBHOOK_CALLBACK_RETRY_MS = [2_000, 10_000]

/** The most of a final reply a callback carries. */
export const WEBHOOK_RESULT_CHARS = 100_000

/** How long remote host target discovery results stay warm for Bot main-session preambles. */
export const REMOTE_TARGETS_TTL_MS = 30_000

/** Interval (ms) to reconcile persisted `waiting_host` work against already-online remote hosts. */
export const WAITING_HOST_RECONCILE_MS = 15_000

/** Cap on remote host discovery during Bot main-session startup so slow peers cannot stall the first turn. */
export const PREAMBLE_REMOTE_TARGETS_TIMEOUT_MS = 3_000
