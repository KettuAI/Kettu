// What a Bot that left this computer keeps here about where it went.

/**
 * Recorded on the former Home Host when another computer explicitly took over a single-host Bot.
 * The old local copy is paused and excluded from sync exports so it never splits or overwrites
 * the new Home Host, while keeping local history intact until the user deletes it.
 */
export interface BotRelocationInfo {
  hostId: string | null
  hostName: string | null
  at: number
  /** The other computer has the Bot, and this copy is still to be cleared away. */
  leaving?: true
  /** Keep the original Bot folder on disk when clearing away after a verification mismatch. */
  keepFiles?: true
}

/** Normalizes persisted relocation metadata from untrusted JSON. */
export function normalizeBotRelocation(raw: unknown): BotRelocationInfo | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const at = typeof o.at === 'number' && Number.isFinite(o.at) && o.at > 0 ? o.at : 0
  if (!at) return undefined
  const hostId = typeof o.hostId === 'string' && o.hostId.trim().length > 0 ? o.hostId.trim() : null
  const hostName =
    typeof o.hostName === 'string' && o.hostName.trim().length > 0 ? o.hostName.trim() : null
  if (!hostId && !hostName) return undefined
  return {
    hostId,
    hostName,
    at,
    ...(o.leaving === true ? { leaving: true as const } : {}),
    ...(o.keepFiles === true ? { keepFiles: true as const } : {}),
  }
}
