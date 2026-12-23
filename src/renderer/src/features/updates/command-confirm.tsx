import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { fleetHarnessHostKey } from '@shared/fleet-harness-updates'
import { CopyAction } from '@renderer/components/copy-action'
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
import { DialogLedger } from '@renderer/components/ui/dialog-parts'
import {
  useCommandQuestion,
  type CommandQuestion,
  type ProgramCommand,
} from './command-confirm-model'
import { UpdateMark } from './update-parts'

/** A command in the dialog's well, all of it shown, with a button that copies it. */
function Command({ command }: { command: string }) {
  const { t } = useTranslation('common')
  return (
    <span className="flex min-w-0 items-start gap-2">
      <code
        className="min-w-0 flex-1 font-mono text-code leading-5 break-all whitespace-pre-wrap text-(--shell-ink)"
        data-selectable=""
      >
        {command}
      </code>
      {/* The button is taller than the line, and must not space the rows apart. */}
      <span className="-my-0.5 -mr-1.5 flex shrink-0">
        <CopyAction text={command} label={t('actions.copyCommand')} />
      </span>
    </span>
  )
}

/** One of several programs to update: its versions, the computer it is on, its command and place. */
function ProgramEntry({ entry, host }: { entry: ProgramCommand; host: string | null }) {
  return (
    <li className="flex min-w-0 flex-col gap-0.5 border-t border-subtle py-2.5 first:border-t-0">
      <span className="flex min-w-0 items-center gap-2 text-hint leading-5 text-(--shell-muted)">
        <UpdateMark agentId={entry.agentId} size={16} />
        <span className="truncate text-ui font-medium text-(--shell-ink)">{entry.name}</span>
        {host && <span className="truncate">{host}</span>}
        {entry.versions && (
          <span className="ml-auto shrink-0 pl-2 tabular-nums">{entry.versions}</span>
        )}
      </span>
      <Command command={entry.command} />
      {entry.path && (
        <span className="text-hint leading-4.5 break-all text-(--shell-muted)" data-selectable="">
          {entry.path}
        </span>
      )}
    </li>
  )
}

/**
 * The commands `confirmCommands` asks to run, mounted once for the window: each program's
 * versions, update command, which can be copied, and place, with Run and Cancel.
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
        {one ? (
          <DialogLedger
            rows={[
              {
                label: t('command.version'),
                items: one.versions ? [<span className="tabular-nums">{one.versions}</span>] : [],
              },
              { label: t('command.command'), items: [<Command command={one.command} />] },
              {
                label: t('command.program'),
                items: one.path ? [<span data-selectable="">{one.path}</span>] : [],
              },
            ]}
          />
        ) : (
          <ul className="m-0 flex max-h-72 list-none flex-col overflow-y-auto rounded-[10px] bg-(--dialog-well) px-3.5 py-0.5">
            {commands.map((entry) => (
              <ProgramEntry
                key={`${fleetHarnessHostKey(entry.hostId ?? null)}:${entry.command}`}
                entry={entry}
                host={
                  showPerEntryHost
                    ? entry.hostId == null
                      ? t('fleet.thisComputer')
                      : (entry.hostName ?? null)
                    : null
                }
              />
            ))}
          </ul>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel ref={cancel}>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction onClick={() => answer(true)}>{t('command.run')}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
