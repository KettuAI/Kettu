import type { AgentConnection } from '../connection'
import type { OpenCodeFolders } from './folders'

/** Turns OpenCode's project config off, as its own flag does for every folder of a server. */
export const HELD_ENV = { OPENCODE_DISABLE_PROJECT_CONFIG: '1' } as const

// The manager can identify a running server without importing its connection class.
export const OPEN_CODE_FOLDERS = Symbol('OpenCodeFolders')

export function isOpenCodeFolders(
  connection: AgentConnection | null | undefined,
): connection is OpenCodeFolders {
  return connection != null && OPEN_CODE_FOLDERS in connection
}
