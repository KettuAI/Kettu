import { create } from 'zustand'
import type { AgentId } from '@shared/thread'
import { onAppEvent } from '@renderer/app/events'
import { copyText } from '@renderer/lib/copy-text'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { createSignInTerminal, forgetTerminal, killTerminal } from '@renderer/stores/terminals'

/** A sign-in command running in the dialog's terminal, in the home folder of the agent's host. */
export interface HomeSignIn {
  agentId: AgentId
  /** The computer the agent is on, null for this one. */
  hostId: string | null
  /** Null while the host opens the terminal. */
  terminalId: string | null
  /** After the command ended, `checking` until the account was read again. */
  phase: 'running' | 'checking' | 'checked'
  /** No terminal opened: the command to run by hand, and why. */
  failed?: { command: string; message: string }
}

export const useSignInTerminalStore = create<{ signIn: HomeSignIn | null }>()(() => ({
  signIn: null,
}))

onAppEvent((event) => {
  if (event.kind !== 'sign-in-finished' && event.kind !== 'sign-in-checked') return
  useSignInTerminalStore.setState(({ signIn }) =>
    signIn && signIn.agentId === event.agentId && signIn.hostId === event.hostId
      ? { signIn: { ...signIn, phase: event.kind === 'sign-in-finished' ? 'checking' : 'checked' } }
      : {},
  )
})

/**
 * Puts the command on the clipboard for when no terminal opens, and says so with the reason why
 * none did.
 */
export async function copySignInCommand(command: string, reason: string): Promise<string> {
  return (await copyText(command))
    ? i18n.t('settings:agents.signInTerminal.copied', { reason })
    : i18n.t('settings:agents.signInTerminal.copyFailed', { reason })
}

/**
 * Runs an agent's sign-in command without a project: in a dialog's terminal, in the home folder of
 * the computer the agent is on. When that computer opens no terminal, the dialog says why and the
 * command is copied.
 */
export async function signInAtHome(
  hostId: string | null,
  agentId: AgentId,
  command: string,
): Promise<void> {
  closeSignInTerminal()
  const opening: HomeSignIn = { agentId, hostId, terminalId: null, phase: 'running' }
  useSignInTerminalStore.setState({ signIn: opening })
  const current = () => useSignInTerminalStore.getState().signIn === opening
  try {
    const { id } = await createSignInTerminal(hostId, agentId, command)
    if (current()) useSignInTerminalStore.setState({ signIn: { ...opening, terminalId: id } })
    else endTerminal(id)
  } catch (error) {
    if (!current()) return
    const message = await copySignInCommand(
      command,
      // A host from before this request.
      errorCode(error) === 'unknown_method'
        ? i18n.t('settings:agents.signInTerminal.hostTooOld')
        : errorMessage(error),
    )
    if (current()) {
      useSignInTerminalStore.setState({ signIn: { ...opening, failed: { command, message } } })
    }
  }
}

function endTerminal(id: string): void {
  void killTerminal(id)
  forgetTerminal(id)
}

/** Closes the dialog and ends its terminal, whose account is then read again if it has not been. */
export function closeSignInTerminal(): void {
  const { signIn } = useSignInTerminalStore.getState()
  if (!signIn) return
  useSignInTerminalStore.setState({ signIn: null })
  if (signIn.terminalId) endTerminal(signIn.terminalId)
}
