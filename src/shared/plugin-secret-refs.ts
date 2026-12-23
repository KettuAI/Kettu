// How a value of a plugin's MCP server names one of the plugin's own `secret` settings:
// `{{secret:apiKey}}`, alone or within a text such as `Bearer {{secret:apiKey}}`. Kettu keeps the
// text as it is written; the host puts the value in only when it starts or connects to the server.
// It has no `$`, so nothing that fills in `${VARIABLE}` reads it, nor is a variable read as one.

import type { MarketServer } from './marketplace'

const KEY = '[a-z][a-zA-Z0-9_]{0,63}'
const REFERENCE = new RegExp(`\\{\\{secret:(${KEY})\\}\\}`, 'g')
const VARIABLE = '\\$\\{([a-zA-Z_][a-zA-Z_0-9]*)\\}'
const EITHER = new RegExp(`\\{\\{secret:(${KEY})\\}\\}|${VARIABLE}`, 'g')
const LIKE_ONE = /\{\{\s*secrets?\b/i

/** The reference to a setting, as it is written and as the host keeps its value by. */
export function pluginSecretRef(key: string): string {
  return `{{secret:${key}}}`
}

/** The settings a text names, each once. */
export function pluginSecretKeys(text: string): string[] {
  return [...new Set([...text.matchAll(REFERENCE)].map((match) => match[1]!))]
}

/** Whether a text names a secret, or tries to, in any spelling. */
export function mentionsPluginSecret(text: string): boolean {
  return LIKE_ONE.test(text)
}

/** Whether a text holds what looks like a reference and is not written as one. */
export function malformedPluginSecret(text: string): boolean {
  return LIKE_ONE.test(text.replace(REFERENCE, ''))
}

/** Fills in both forms in one pass, so nothing a value holds is read as either. */
export function fillPluginSecrets(
  text: string,
  secret: (key: string) => string,
  variable: (name: string, whole: string) => string,
): string {
  return text.replace(EITHER, (whole, key: string | undefined, name: string | undefined) =>
    key !== undefined ? secret(key) : variable(name!, whole),
  )
}

/**
 * The plugin's secrets a kept server needs. Only a plugin's server can name any: the same text in
 * a server from elsewhere is only text.
 */
export function serverSecretKeys(server: Pick<MarketServer, 'source' | 'spec'>): string[] {
  if (server.source !== 'plugin') return []
  const values = server.spec.type === 'http' ? server.spec.headers : server.spec.env
  return [
    ...new Set(values.flatMap((item) => ('input' in item ? [] : pluginSecretKeys(item.value)))),
  ]
}
