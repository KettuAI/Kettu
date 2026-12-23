// Whether a command goes past a rule that allows it always: the rule names a command that reads or
// adds, and this one has an option that forces it, writes to a file or loads code.

import { parseShellCommand } from './acp/agy-auto-policy'
import { stepWrites, type Shell } from './command-safety'

export function exceedsRule(command: string, shell: Shell = 'posix'): boolean {
  const { clauses, substitutions, unparseable } = parseShellCommand(command, shell)
  if (clauses.some((clause) => stepWrites(clause.words))) return true
  if (substitutions.some((inner) => exceedsRule(inner, shell))) return true
  // What the parser gives up on is read roughly: quotes off, split wherever a command may start.
  return (
    unparseable &&
    command
      .replace(/['"\\]/g, '')
      .split(/[\n;|&(){}`]/)
      .some((step) => stepWrites(step.trim().split(/\s+/)))
  )
}
