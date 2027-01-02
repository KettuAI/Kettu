import type { SessionActivity, SessionSummary } from '@shared/agent-host'
import { isMcpToolDisplay } from '@shared/mcp-call'
import { basename } from '@renderer/lib/format'
import { i18n } from '@renderer/lib/i18n'
import { sessionFolder } from '@renderer/lib/session-folder'
import { labelText, toolLabel } from './entries/helpers'

const t = i18n.getFixedT(null, ['overview', 'session'])

const FILE_KINDS: ReadonlySet<string> = new Set(['read', 'edit', 'delete', 'move'])
const ADDRESS = /^[a-z][a-z\d+.-]*:\/\//i

type RunningSession = Pick<
  SessionSummary,
  'plan' | 'activity' | 'status' | 'projectPath' | 'worktree' | 'scratch'
>

export interface Doing {
  text: string
  /** The same with the file's whole path, for a text that names the file alone. */
  whole?: string
}

/** A running call as its row in the thread names it, with a file by its name alone. */
function callDoing({ toolKind, title, detail }: SessionActivity, folder: string): Doing {
  const rawInput = toolKind === 'execute' && detail ? detail : undefined
  const locations = detail && FILE_KINDS.has(toolKind) ? [{ path: detail }] : []
  const label = toolLabel({ toolKind, title, locations, rawInput }, folder)
  if (label.kind === 'path' && label.target) {
    const whole = labelText(label)
    const text = labelText({ ...label, target: basename(label.target) })
    return text === whole ? { text } : { text, whole }
  }
  const named = labelText(label) || title
  if (!detail || toolKind === 'execute') return { text: named }
  if (isMcpToolDisplay({ title })) {
    const target = FILE_KINDS.has(toolKind) ? basename(detail) : detail
    return {
      text: named.includes(target) ? named : labelText({ verb: named, target, kind: 'tool' }),
    }
  }
  if (toolKind !== 'search' && toolKind !== 'fetch') return { text: named }
  // Some agents look the web up with a fetch, whose argument is then words and no address.
  const verb = toolKind === 'fetch' && ADDRESS.test(detail) ? 'fetch' : 'search'
  return {
    text: labelText({ verb: t(`session:tool.verb.${verb}`), target: detail, kind: 'title' }),
  }
}

/**
 * What a running session is on, in the words the activity list and a workflow's card share: the
 * step of its plan, else the call it makes.
 */
export function doingOf(session: RunningSession | undefined): Doing {
  if (session?.plan?.current?.text) return { text: session.plan.current.text }
  if (session?.activity) return callDoing(session.activity, sessionFolder(session))
  const starting = session?.status === 'starting'
  return { text: t(starting ? 'overview.status.starting' : 'overview.status.running') }
}
