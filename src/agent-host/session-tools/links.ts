// Linking an issue or pull request to the caller's own session, which the session's row and board
// then show, and unlinking it.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { sessionLinkReferenceOf } from '@shared/session-links'
import type { Caller } from '../artifacts/tools'
import { args } from './args'
import { invalid, mapHostError, notAllowed } from './errors'
import { LINK_TOOL_NAMES, type LinkToolName } from './schema'
import { result } from './text'
import type { SessionToolsDeps } from './types'

export function isLinkTool(name: string): name is LinkToolName {
  return (LINK_TOOL_NAMES as readonly string[]).includes(name)
}

/**
 * Serves a link tool. Only a session's own agent links: a connection from outside Kettu has no
 * session of its own, and a subagent's work is reported to the agent that links it. A side chat
 * links to the session it is beside.
 */
export function callLinkTool(
  deps: Pick<SessionToolsDeps, 'info' | 'link'>,
  caller: Caller,
  name: LinkToolName,
  input: unknown,
): CallToolResult {
  const o = args(input, ['url'])
  if (caller.external) throw notAllowed(`${name} works only in a session, on that session.`)
  if (caller.subagent) {
    throw notAllowed(`A subagent cannot call ${name}; report the link to your session's agent.`)
  }
  const pull = name.endsWith('pull_request')
  const what = pull ? 'pull request' : 'issue'
  const raw = typeof o.url === 'string' ? o.url : ''
  if (raw.trim() === '' || raw.length > 500) {
    throw invalid(`url must be a GitHub ${what} URL or owner/repo#number.`)
  }
  const ref = sessionLinkReferenceOf(raw, pull ? 'pull' : 'issue')
  if (!ref) throw invalid(`url must be a GitHub ${what} URL or owner/repo#number.`)
  if (ref.kind !== (pull ? 'pull' : 'issue')) {
    const other = pull ? 'link_issue' : 'link_pull_request'
    throw invalid(`${ref.url} is not a ${what}; use ${name.startsWith('un') ? 'un' : ''}${other}.`)
  }
  const session = deps.info(caller.sessionId)
  if (!session || !deps.link) throw notAllowed(`${name} works only in a session Kettu lists.`)
  const target = session.sideOf ?? session.id
  const linking = !name.startsWith('un')
  let was: boolean
  try {
    was = deps.link(target, ref.url, linking)
  } catch (error) {
    mapHostError(error)
  }
  const label = `${ref.owner}/${ref.repo}#${ref.number}`
  if (linking) {
    return result(
      was ? `${label} was already linked to this session.` : `Linked ${label} to this session.`,
      { url: ref.url, already_linked: was },
    )
  }
  return result(
    was ? `Unlinked ${label} from this session.` : `${label} was not linked to this session.`,
    { url: ref.url, was_linked: was },
  )
}
