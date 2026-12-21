// Kilo CLI's usage from its SQLite database. Kilo keeps OpenCode's tables in
// `<XDG_DATA_HOME|~/.local/share>/kilo/kilo.db` (`KILO_DB` names another file, a path or a name in
// that folder), so OpenCode's reader reads it, with the rows keyed `kilo:<session>:<message>`.
// A fork copies the source's messages, tokens included, into the new session under new ids and
// with their own times, so messages from before their session was created are left out.

import type { AgentId } from '@shared/thread'
import type { LogReader } from '../model'
import { createOpenCodeStoreReader, type OpenCodeStore } from './opencode'

const KILO: OpenCodeStore = {
  agentId: 'kilo',
  folder: 'kilo',
  variable: 'KILO_DB',
  file: 'kilo.db',
  skipCopied: true,
}

export function createKiloReader(agentId: AgentId = KILO.agentId): LogReader {
  return createOpenCodeStoreReader(KILO, agentId)
}

export const kiloReader: LogReader = createKiloReader()
