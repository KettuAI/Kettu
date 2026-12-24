// Why a bridge started outside a session's own token gets no tools from the server it names, in
// one line for its stderr and the log. It names servers and nothing else of them: no key, address
// or argument.

import type { MarketServer } from '@shared/marketplace'

/** The bridge that asks, as its own request tells. */
export interface BridgeAsker {
  /** The agent or app it names: every entry Kettu writes does, a command run by hand need not. */
  agent: string | null
  /** Whether it was started inside one of Kettu's own sessions. */
  session: boolean
  /** Whether Kettu's own server can be reached by name too. */
  kettu: boolean
}

export interface Absence {
  text: string
  /** The refusal a command run by hand gets, or null when it is answered with no tools as well. */
  refuse: 403 | 404 | null
}

const NAMES_SHOWN = 40
const NAME_CHARS = 64
const WHERE = 'in Kettu (Marketplace -> Installed)'

/** Text from the request, on one line whatever is in it. */
function quoted(text: string): string {
  return JSON.stringify(text.length > NAME_CHARS ? `${text.slice(0, NAME_CHARS)}...` : text)
}

function available(servers: readonly MarketServer[], kettu: boolean): string {
  const names = servers.filter((server) => server.on).map((server) => server.name)
  if (kettu) names.unshift('kettu')
  if (names.length === 0) return `No server is turned on; add one ${WHERE}.`
  const more = names.length - NAMES_SHOWN
  return `Available: ${names.slice(0, NAMES_SHOWN).join(', ')}${more > 0 ? ` and ${more} more` : ''}.`
}

/** Null when the server is there and the session has it through its own token already. */
export function absenceOf(
  name: string,
  servers: readonly MarketServer[],
  asker: BridgeAsker,
  version: string,
): Absence | null {
  const named = servers.filter((server) => server.name === name)
  if (named.length === 0) {
    const missing =
      name.trim() === ''
        ? 'No MCP server was named.'
        : `Kettu ${version} has no MCP server named ${quoted(name)}.`
    return { text: `${missing} ${available(servers, asker.kettu)}`, refuse: 404 }
  }
  if (!named.some((server) => server.on)) {
    return { text: `${quoted(name)} is turned off. Turn it on ${WHERE}.`, refuse: 403 }
  }
  if (asker.session) return null
  const text = asker.agent
    ? `Kettu does not give ${quoted(name)} to ${quoted(asker.agent)} here, so it has no tools. Choose who gets it ${WHERE}.`
    : `${quoted(name)} is given to agents only, so it has no tools here. Name the agent with --agent.`
  return { text, refuse: null }
}
