// What becomes of a session that Claude Code no longer has.

import { AgentRequestError, type SessionOptions } from '../connection'

/** JSON-RPC's code for a session the agent does not have, which the host reads. */
export const RESOURCE_NOT_FOUND = -32002

/**
 * Whether opening failed only because Claude Code keeps no history for a session never prompted,
 * which then starts again as new. One whose project got another folder has a history the host
 * carries over.
 */
export function startsAsNew(
  error: unknown,
  { folderMoved }: Pick<SessionOptions, 'folderMoved'>,
): boolean {
  return error instanceof AgentRequestError && error.code === RESOURCE_NOT_FOUND && !folderMoved
}
