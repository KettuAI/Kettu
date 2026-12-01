// Relay RTT latency tier classification for Settings › Hosts › Relay nodes.

/** Latency tier for a measured relay RTT in milliseconds. */
export type RelayLatencyTier = 'low' | 'medium' | 'high'

/** Exclusive upper bound (in ms) for low relay latency. */
export const RELAY_LATENCY_LOW_MAX_MS = 100

/** Inclusive upper bound (in ms) for medium relay latency. */
export const RELAY_LATENCY_MEDIUM_MAX_MS = 250

/**
 * Classifies a measured relay RTT (in ms) into a display latency tier aligned with the rounded
 * millisecond value shown in the UI, or returns `null` when unmeasured or invalid.
 */
export function relayLatencyTier(ms: number | null | undefined): RelayLatencyTier | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null
  const rounded = Math.round(ms)
  if (rounded < RELAY_LATENCY_LOW_MAX_MS) return 'low'
  if (rounded <= RELAY_LATENCY_MEDIUM_MAX_MS) return 'medium'
  return 'high'
}
