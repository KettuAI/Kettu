// The command that resumes a session in its harness's own CLI, for the user to paste in a terminal.

import type { SessionSummary } from './agent-host'
import { isDefaultAgent } from './agents'

const RESUME: Partial<Record<string, string>> = {
  'claude-code': 'claude --resume',
  codex: 'codex resume',
}

/**
 * The command that resumes the session in its harness's own CLI, run from its folder as its host
 * writes it, quoted for that host's shell by the path's form; null for a harness without one, or
 * an added agent, whose CLI reads another config folder.
 */
export function resumeCommand(
  summary: Pick<SessionSummary, 'agentId' | 'acpSessionId'>,
  folder: string,
): string | null {
  const id = summary.acpSessionId
  if (!id || !isDefaultAgent(summary.agentId)) return null
  const resume = RESUME[summary.agentId]
  if (!resume) return null
  const windows = /^[a-z]:[\\/]/i.test(folder) || folder.startsWith('\\\\')
  if (!windows) return `cd ${quotePosix(folder)} && ${resume} ${quotePosix(id)}`
  // The host's shell may be cmd, PowerShell or Git Bash. Windows PowerShell has no `&&`, so these
  // are two lines. cmd's cd keeps the shell's drive and refuses a network path; pushd does neither.
  const dir = quoteWindows(folder)
  const session = /^[\w.:-]+$/.test(id) ? id : quoteWindows(id)
  return dir && session ? `pushd ${dir}\n${resume} ${session}` : null
}

function quotePosix(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`
}

/**
 * Quotes for cmd, PowerShell and Git Bash alike, which share no escape character. Double quotes
 * hold everything but what PowerShell and bash still expand in them; that goes in single quotes,
 * which cmd does not know, so nothing in them may mean something to cmd. Null when no quotes do.
 */
function quoteWindows(arg: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (/["\x00-\x1f\x7f]/.test(arg)) return null
  // A last backslash would escape the closing quote in bash.
  const text = arg.replace(/\\$/, '\\.')
  // PowerShell takes the typographic quotes for the plain ones.
  if (!/[$`\u201c-\u201e]/.test(text)) return `"${text}"`
  return /['\u2018-\u201b&|<>^%]/.test(text) ? null : `'${text}'`
}
