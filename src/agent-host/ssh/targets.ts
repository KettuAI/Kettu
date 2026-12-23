// Servers named in an SSH tool's call that could be more than one.

import { sshServersCalled, type ManagedSshServer } from '@shared/ssh-vault'

/**
 * Why a call that names a server in `server` or `servers` cannot go on: several servers have that
 * name, and only the user knows which one is meant. Null when every name is clear.
 */
export function ambiguousSshTargets(
  servers: readonly ManagedSshServer[],
  args: Record<string, unknown>,
): string | null {
  const named = [args.server, ...(Array.isArray(args.servers) ? args.servers : [])]
  for (const selector of named) {
    if (typeof selector !== 'string' || /^\s*group:/i.test(selector)) continue
    const called = sshServersCalled(servers, selector)
    if (called.length < 2) continue
    const list = called.map((s) => `alias ${s.alias}, user ${s.username}, id ${s.id}`).join('; ')
    return (
      `${JSON.stringify(selector.trim())} is ambiguous: ${called.length} managed SSH servers have ` +
      `that name (${list}). Nothing was done. Ask the user which one they mean, then call again ` +
      'with its id.'
    )
  }
  return null
}
