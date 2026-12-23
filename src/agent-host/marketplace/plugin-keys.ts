// The values of the plugins' `secret` settings their MCP servers name, held beside the servers'
// own inputs: so they go where those go, into a process's environment or a request's headers, are
// masked as those are, and a changed one restarts the server.

import type { MarketServer } from '@shared/marketplace'
import { pluginSecretRef, serverSecretKeys } from '@shared/plugin-secret-refs'
import { pluginItem } from '@shared/plugins'
import type { MarketKeys } from './servers'

// `Headers` refuses these with an error that quotes the whole value.
const NOT_IN_HEADER = /[^\t\x20-\x7e\x80-\xff]/

/** A value as a header carries it, or null when none can. */
function headerValue(value: string): string | null {
  const trimmed = value.trim()
  return trimmed === '' || NOT_IN_HEADER.test(trimmed) ? null : trimmed
}

/**
 * `keys` with the secrets the plugins' servers name. `secret` gives a plugin's own secret, null
 * when it is not set or not the plugin's to use; the plugin is the one the server's id names, so
 * a server never gets another's. The same map when no server names any.
 */
export function withPluginSecrets(
  keys: MarketKeys,
  servers: readonly MarketServer[],
  secret: (pluginId: string, key: string) => string | null,
): MarketKeys {
  let out: Map<string, ReadonlyMap<string, string>> | null = null
  for (const server of servers) {
    const named = serverSecretKeys(server)
    if (named.length === 0) continue
    const owner = pluginItem(server.id)
    const values = new Map<string, string>()
    for (const key of named) {
      const held = owner ? secret(owner.pluginId, key) : null
      const value = held !== null && server.spec.type === 'http' ? headerValue(held) : held
      if (value) values.set(pluginSecretRef(key), value)
    }
    out ??= new Map(keys)
    out.set(server.id, values)
  }
  return out ?? keys
}

/** The secrets a server names that have no value it can use. */
export function missingSecrets(
  server: MarketServer,
  values: ReadonlyMap<string, string> | undefined,
): string[] {
  return serverSecretKeys(server).filter((key) => !values?.has(pluginSecretRef(key)))
}

/** Why a server does not start or connect while a secret it names is not set. */
export function waitingText(server: MarketServer, missing: readonly string[]): string {
  return `${server.name} is waiting for a secret the user has not filled in, in its plugin's settings: ${missing.join(', ')}`
}
