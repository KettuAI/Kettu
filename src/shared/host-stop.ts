/**
 * How long the app and the daemon wait for a host to exit once they asked it to stop, before they
 * kill it. What a host does to stop has limits of its own that add up to less.
 */
export const STOP_TIMEOUT_MS = 6_000
