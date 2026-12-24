// `kettu terminal`: says that paired devices may use this computer's terminal.

import type { Command } from './args'
import { callControl, ControlError, TERMINAL_STAYS_ON } from './control'
import { terminalReport } from './report'

/** What the command prints. `off` is refused here too: an older daemon answers it as if it worked. */
export async function terminalCommand(
  socket: string,
  command: Extract<Command, { kind: 'terminal' | 'terminal-set' }>,
): Promise<string> {
  if (command.kind === 'terminal') {
    return terminalReport((await callControl(socket, 'terminal.get', undefined)).allowed)
  }
  if (!command.allowed) throw new ControlError('invalid_params', TERMINAL_STAYS_ON)
  return terminalReport((await callControl(socket, 'terminal.set', { allowed: true })).allowed)
}
