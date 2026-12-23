// What "always allow" makes OpenCode save. It keeps the patterns and applies them itself, so a
// command they cover later never reaches Kettu.

import { unsafeCommand, unsafeKeptPrefix } from '../command-safety'

/** Whether saving `pattern`, such as `git status *`, would allow a command never to allow always. */
export function unsafeSavedPattern(action: string, pattern: string): boolean {
  if (action !== 'shell' && action !== 'bash') return false
  const command = pattern.replace(/\s+\*$/, '')
  // OpenCode reads a `*` anywhere in a pattern as a wildcard.
  if (command.includes('*')) return true
  return command === pattern ? unsafeCommand(command) : unsafeKeptPrefix(command)
}
