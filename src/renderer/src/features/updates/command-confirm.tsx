import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { fleetHarnessHostKey } from '@shared/fleet-harness-updates'
import { CommandLine } from '@renderer/components/command-line'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { useCommandQuestion, type CommandQuestion } from './command-confirm-model'
import { UpdateMark } from './update-parts'

/**
 * The commands `confirmCommands` asks to run, mounted once for the window: each program's update
 * command, which can be copied, with Run and Cancel.
 */
export function CommandConfirmDialog() {
  const { t } = useTranslation(['updates', 'common'])
  const cancel = useRef<HTMLButtonElement>(null)
  const question = useCommandQuestion((s) => s.question)
  // The last question stays drawn while the dialog closes.
  const [shown, setShown] = useState<CommandQuestion | null>(null)
  if (question && question !== shown) setShown(question)
  const answer = (run: boolean) => {
    question?.answer(run)
    useCommandQuestion.setState({ question: null })
  }
  const commands = shown?.commands ?? []
  const one = commands.length === 1 ? commands[0] : undefined
  const hasRemote = commands.some((entry) => entry.hostId != null)
  const oneRemoteHost = one?.hostId != null ? one.hostName : null
  const sharedRemoteHost =
    !one &&
    commands.length > 1 &&
    commands[0]?.hostId != null &&
    commands.every((entry) => entry.hostId === commands[0]?.hostId)
      ? (commands[0]?.hostName ?? null)
      : null
  const showPerEntryHost = hasRemote && !sharedRemoteHost
  return (
    <AlertDialog
      protected
      surface="command-approval"
      open={!!question}
      onOpenChange={(open) => !open && answer(false)}
    >
      <AlertDialogContent initialFocus={cancel}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {one
              ? oneRemoteHost
                ? t('command.titleOneHost', { name: one.name, host: oneRemoteHost })
                : t('command.titleOne', { name: one.name })
              : sharedRemoteHost
                ? t('command.titleHost', { host: sharedRemoteHost })
                : t('command.title')}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {one
              ? oneRemoteHost
                ? t('command.bodyOneHost', { name: one.name, host: oneRemoteHost })
                : t('command.bodyOne', { name: one.name })
              : sharedRemoteHost
                ? t('command.bodyHost', { host: sharedRemoteHost })
                : hasRemote
                  ? t('command.bodyFleet')
                  : t('command.body')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ul className="flex max-h-72 flex-col gap-2.5 overflow-y-auto">
          {commands.map((entry) => {
            const hostLabel = showPerEntryHost
              ? entry.hostId == null
                ? t('fleet.thisComputer')
                : entry.hostName
              : null
            return (
              <li
                key={`${fleetHarnessHostKey(entry.hostId ?? null)}:${entry.command}`}
                className="flex min-w-0 flex-col gap-1"
              >
                {(!one || hostLabel || entry.versions) && (
                  <span className="flex items-center gap-1.5 text-small text-secondary">
                    <UpdateMark agentId={entry.agentId} size={14} />
                    <span className="truncate font-medium text-primary">{entry.name}</span>
                    {entry.versions && (
                      <span className="shrink-0 font-mono text-caption text-tertiary tabular">
                        {entry.versions}
                      </span>
                    )}
                    {hostLabel && (
                      <span className="truncate text-caption text-tertiary">· {hostLabel}</span>
                    )}
                  </span>
                )}
                <CommandLine command={entry.command} wrap />
                {entry.path && (
                  <span className="text-caption break-all text-tertiary" data-selectable="">
                    {t('command.copyInUse', { path: entry.path })}
                  </span>
                )}
              </li>
            )
          })}
        </ul>
        <AlertDialogFooter>
          <AlertDialogCancel ref={cancel}>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction onClick={() => answer(true)}>{t('command.run')}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
