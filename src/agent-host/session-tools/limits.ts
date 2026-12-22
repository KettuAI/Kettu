// How much the session tools take and give.

export const TITLE_CHARS = 120

export const TEXT_CHARS = 100_000

export const LIST_LIMIT = 200

export const LIST_DEFAULT = 50

export const QUERY_CHARS = 200

export const ID_CHARS = 200

export const OPTION_CHARS = 200

export const HOST_CHARS = 200

export const PROJECT_CHARS = 1024

export const LAST_REPLY_BYTES = 8 * 1024

export const MAX_REPLY_LIMIT = 32 * 1024

export const HISTORY_LIMIT = 20

export const HISTORY_DEFAULT = 5

/** One turn, and one page, of the history tool at most. */
export const HISTORY_TURN_BYTES = 24 * 1024

export const HISTORY_PAGE_BYTES = 64 * 1024

/** Caps idle child summaries returned when hitting the unarchived child limit. */
export const MAX_IDLE_CHILD_SUMMARIES = 20

export const CROSS_PROJECT_ARTIFACT_HINT =
  ' Note: artifacts are scoped to their project, so the new session cannot see artifacts from your current project; pass any needed paths or content directly.'

export const CROSS_HOST_ARTIFACT_HINT =
  ' Note: artifacts are scoped to their project and host, so the new session cannot see artifacts from your current project; pass any needed paths or content directly.'

export const MAX_START_REPOSITORIES = 64

export const MAX_BATCH_IDS = 50

// Guards against runaway agent retry loops that repeatedly cold-start a harness after startup
// failures and trigger upstream auth/connection bursts.
export const START_FAILURE_WINDOW_MS = 2 * 60 * 1000

export const START_FAILURE_THRESHOLD = 3

export const START_FAILURE_COOLDOWN_MS = 60 * 1000

export const MAX_START_FAILURE_ENTRIES = 256
