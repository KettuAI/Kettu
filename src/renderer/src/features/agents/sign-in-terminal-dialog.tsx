import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Dialog } from '@renderer/components/ui/dialog'
import { CommandLine, LoadingDots, SetButton } from '@renderer/features/settings/controls'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from '@renderer/features/settings/settings-dialog'
import { TerminalView } from '@renderer/features/terminal/terminal-view'
import { isWeb } from '@renderer/lib/platform'
import { agentName, agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { useResolvedHostLabel } from '@renderer/stores/hosts'
import {
  closeSignInTerminal,
  useSignInTerminalStore,
  type HomeSignIn,
} from '@renderer/stores/sign-in-terminal'
import { useTerminalsStore } from '@renderer/stores/terminals'

/** An agent's sign-in command in a terminal of its own, for when no project is open to hold one. */
export function SignInTerminalDialog() {
  const signIn = useSignInTerminalStore((s) => s.signIn)
  return (
    <Dialog
      open={signIn !== null}
      onOpenChange={(open, details) => {
        if (open) return
        // Esc belongs to the program in the terminal, and a stray click must not end a sign-in.
        const inTerminal =
          details.event.target instanceof Element &&
          details.event.target.closest('.kp-tscreen') !== null
        if (details.reason === 'outside-press' || (details.reason === 'escape-key' && inTerminal)) {
          details.cancel()
          return
        }
        closeSignInTerminal()
      }}
    >
      {signIn && <Body signIn={signIn} />}
    </Dialog>
  )
}

function Body({ signIn }: { signIn: HomeSignIn }) {
  const { t } = useTranslation(['settings', 'common'])
  const { agentId, hostId, terminalId, phase, failed } = signIn
  const name = agentName(agentId, hostId)
  const host = useResolvedHostLabel(hostId)
  const state = useAgentsStore((s) => agentsOn(s, hostId).byId[agentId]?.signIn ?? 'unknown')
  const terminal = useTerminalsStore((s) => (terminalId ? s.byId[terminalId] : undefined))

  // Its host closed it, as when another window did.
  const gone = terminalId !== null && terminal === undefined
  useEffect(() => {
    if (gone) closeSignInTerminal()
  }, [gone])

  const busy = terminal?.busy === true
  const ended = failed !== undefined || (!busy && phase === 'checked')
  const line = (): string | null => {
    if (failed) return null
    if (!terminal) return t('agents.signInTerminal.opening')
    if (!busy && phase === 'checking') return t('agents.signInTerminal.checking')
    if (!ended) return t('agents.signInTerminal.running')
    if (state === 'signed-in') return t('agents.signInTerminal.signedIn', { name })
    if (terminal.stale) return t('agents.signInTerminal.stopped')
    return t(
      state === 'required' ? 'agents.signInTerminal.notSignedIn' : 'agents.signInTerminal.unknown',
      { name },
    )
  }

  return (
    <SettingsDialogContent className="sm:max-w-180">
      <SettingsDialogHeader title={t('agents.signInTerminal.title', { name })}>
        {/* A device's own page: the computer it works on is not the one it is open on. */}
        {failed
          ? undefined
          : hostId === null && !isWeb
            ? t('agents.signInTerminal.here')
            : t('agents.signInTerminal.onHost', { host })}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        {failed ? (
          <>
            <p role="alert" className="ui-sg-hint k-error" data-wrap="">
              {failed.message}
            </p>
            <CommandLine command={failed.command} />
          </>
        ) : (
          <div className="kp-tsign-in">
            {terminal ? (
              <TerminalView key={terminal.id} terminal={terminal} />
            ) : (
              <span className="m-auto">
                <LoadingDots decorative className="size-4" />
              </span>
            )}
          </div>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter start={<span role="status">{line()}</span>}>
        <SetButton
          size="md"
          variant={ended && state === 'signed-in' ? 'primary' : 'secondary'}
          onClick={closeSignInTerminal}
        >
          {t(ended ? 'common:actions.close' : 'common:actions.cancel')}
        </SetButton>
      </SettingsDialogFooter>
    </SettingsDialogContent>
  )
}
