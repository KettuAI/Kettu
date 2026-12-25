// Host-scoped renderer keys for sessions, matching the `kettu-host:<hostId>:` prefix convention
// used for remote project paths, Bots, and Routines. Local sessions stay bare so single-host
// behavior is completely unchanged; remote sessions carry `kettu-host:<hostId>:<rawSessionId>`
// in renderer state and strip back to `<rawSessionId>` on the wire.

export const SESSION_HOST_PREFIX = 'kettu-host:'

/**
 * Extracts the remote host ID embedded in a host-scoped session key
 * (`kettu-host:<hostId>:<rawSessionId>`), or `null` for a bare/local or malformed key.
 */
export function hostOfSessionKey(id: string): string | null {
  if (!id.startsWith(SESSION_HOST_PREFIX)) return null
  const sep = id.indexOf(':', SESSION_HOST_PREFIX.length)
  if (sep <= SESSION_HOST_PREFIX.length || sep + 1 >= id.length) return null
  return id.slice(SESSION_HOST_PREFIX.length, sep)
}

/**
 * Strips any `kettu-host:<hostId>:` prefix(es) from a session key to recover the raw wire ID.
 * Idempotent: returns `id` unchanged when already bare.
 */
export function rawSessionId(id: string): string {
  let current = id
  while (current.startsWith(SESSION_HOST_PREFIX)) {
    const sep = current.indexOf(':', SESSION_HOST_PREFIX.length)
    if (sep <= SESSION_HOST_PREFIX.length || sep + 1 >= current.length) break
    current = current.slice(sep + 1)
  }
  return current
}

/**
 * Canonical renderer key for a session on `hostId`: bare `rawId` when `hostId === null` (this
 * computer), or `kettu-host:<hostId>:<rawId>` for a paired remote computer. Idempotent when
 * passed an already-scoped key.
 */
export function sessionKey(hostId: string | null, rawId: string): string {
  const raw = rawSessionId(rawId)
  if (!raw) return raw
  return hostId === null ? raw : `${SESSION_HOST_PREFIX}${hostId}:${raw}`
}

/** Whether `id` carries a valid `kettu-host:<hostId>:` prefix. */
export function isScopedSessionKey(id: string): boolean {
  return hostOfSessionKey(id) !== null
}

/**
 * Resolves the explicit host named by a session pane's `projectPath`:
 * - empty/missing path -> `undefined` (host is unknown; must NOT silently fall back to local)
 * - `kettu-host:<hostId>:...` -> `<hostId>` (even when the trailing raw path is empty)
 * - any non-empty unprefixed path -> `null` (explicitly this computer)
 */
export function explicitHostOfProjectPath(
  projectPath: string | null | undefined,
): string | null | undefined {
  if (!projectPath) return undefined
  if (projectPath.startsWith(SESSION_HOST_PREFIX)) {
    const sep = projectPath.indexOf(':', SESSION_HOST_PREFIX.length)
    return sep > SESSION_HOST_PREFIX.length
      ? projectPath.slice(SESSION_HOST_PREFIX.length, sep)
      : null
  }
  return null
}
