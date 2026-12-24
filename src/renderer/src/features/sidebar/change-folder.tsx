import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { ProjectMoveCounts } from '@shared/project-move'
import { Trans } from '@renderer/components/trans'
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
import { Button } from '@renderer/components/ui/button'
import {
  DialogCode,
  DialogLedger,
  DialogList,
  DialogListItem,
  DialogNote,
} from '@renderer/components/ui/dialog-parts'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { bytes } from '@renderer/lib/format'
import { hostPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import {
  cancelFolderChange,
  changeProjectFolder,
  closeFolderDialog,
  confirmFolderChange,
  openFolderAsNew,
  retryStuckFolder,
  useProjectFolderStore,
  type ProjectFolderDialog,
} from '@renderer/stores/project-folder'
import { useHomeHost } from '@renderer/stores/hosts'
import { useHostLabel } from './host-label'

/** The worktrees named in the dialog, which stays readable for a project with many. */
const WORKTREES_SHOWN = 3

const COUNTED = [
  'routines',
  'bots',
  'scripts',
  'memories',
  'artifacts',
  'tasks',
  'autofix',
  'projectsInside',
] as const

type Of<Step extends ProjectFolderDialog['step']> = Extract<ProjectFolderDialog, { step: Step }>

function Path({ children }: { children: string }) {
  return <span className="font-mono text-code">{hostPath(children)}</span>
}

/** Changes a project's folder: what follows it, what it waits for, and how it ended. */
export default function ChangeFolderDialog() {
  const dialog = useProjectFolderStore((s) => s.dialog)
  if (!dialog) return null
  return (
    <AlertDialog
      protected
      surface="confirm"
      open={dialog.open}
      onOpenChange={(open) => {
        if (!open) closeFolderDialog()
      }}
    >
      <AlertDialogContent>
        <Step dialog={dialog} />
      </AlertDialogContent>
    </AlertDialog>
  )
}

function Step({ dialog }: { dialog: ProjectFolderDialog }) {
  switch (dialog.step) {
    case 'checking':
      return <Checking dialog={dialog} />
    case 'confirm':
      return dialog.check.counts ? (
        <Confirm dialog={dialog} counts={dialog.check.counts} />
      ) : (
        <Refused dialog={dialog} />
      )
    case 'waiting':
      return <Waiting dialog={dialog} />
    case 'error':
      return <Failed dialog={dialog} />
    case 'stuck':
      return <Stuck dialog={dialog} />
    case 'ended':
      return <Ended dialog={dialog} />
  }
}

function Header({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <AlertDialogHeader>
      <AlertDialogTitle>{title}</AlertDialogTitle>
      {children && <AlertDialogDescription>{children}</AlertDialogDescription>}
    </AlertDialogHeader>
  )
}

function Checking({ dialog }: { dialog: Of<'checking'> }) {
  const { t } = useTranslation(['sidebar', 'common'])
  return (
    <>
      <Header title={t('project.folder.title', { name: dialog.name })}>
        {t('project.folder.checking')}
      </Header>
      <Skeleton className="h-32 w-full rounded-[10px]" />
      <AlertDialogFooter>
        <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
      </AlertDialogFooter>
    </>
  )
}

function Refused({ dialog }: { dialog: Of<'confirm'> }) {
  const { t } = useTranslation(['sidebar', 'common'])
  const refusal = dialog.check.refusal ?? { reason: 'missing' as const }
  const why = t(`project.folder.refused.${refusal.reason}`, {
    name: 'name' in refusal ? refusal.name : '',
    size: refusal.reason === 'space' ? bytes(refusal.missing) : '',
  })
  if (dialog.opening) {
    return (
      <>
        <Header title={t('project.folder.open.title', { name: dialog.name })}>
          {t('project.folder.open.refused')}
        </Header>
        <DialogCode>{hostPath(dialog.check.to)}</DialogCode>
        <DialogNote tone="warn">{why}</DialogNote>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction onClick={openFolderAsNew}>
            {t('project.folder.open.asNew')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </>
    )
  }
  return (
    <>
      <Header title={t('project.folder.refusedTitle')}>{why}</Header>
      <DialogCode>{hostPath(dialog.check.to)}</DialogCode>
      <AlertDialogFooter>
        <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
        <AlertDialogAction onClick={() => void changeProjectFolder(dialog)}>
          {t('project.folder.chooseOther')}
        </AlertDialogAction>
      </AlertDialogFooter>
    </>
  )
}

function Confirm({ dialog, counts }: { dialog: Of<'confirm'>; counts: ProjectMoveCounts }) {
  const { t, i18n } = useTranslation(['sidebar', 'common'])
  const label = useHostLabel(dialog.hostId)
  const home = useHomeHost()
  const host = dialog.hostId === null && !home ? t('project.folder.thisComputer') : label
  const follows: ReactNode[] = [
    ...(counts.sessions > 0
      ? [
          <Trans
            key="sessions"
            t={t}
            i18nKey={
              counts.archivedSessions > 0
                ? 'project.folder.sessionsArchived'
                : 'project.folder.sessions'
            }
            count={counts.sessions}
            values={{ archived: counts.archivedSessions }}
            components={{ b: <b /> }}
          />,
        ]
      : []),
    ...COUNTED.filter((key) => counts[key] > 0).map((key) => (
      <Trans
        key={key}
        t={t}
        i18nKey={`project.folder.${key}`}
        count={counts[key]}
        components={{ b: <b /> }}
      />
    )),
    t('project.folder.settings'),
  ]
  const { worktrees, agentsUnsure } = counts
  const { opening } = dialog
  const names = new Intl.ListFormat(i18n.language)
  const more = worktrees.length - WORKTREES_SHOWN
  return (
    <>
      <Header
        title={t(opening ? 'project.folder.open.title' : 'project.folder.title', {
          name: dialog.name,
        })}
      >
        {t(opening ? 'project.folder.open.body' : 'project.folder.body')}
      </Header>
      {opening && <DialogNote tone="warn">{t('project.folder.open.away')}</DialogNote>}
      <div
        className={cn(
          'flex flex-col gap-2.5 overflow-y-auto',
          opening ? 'max-h-[32vh]' : 'max-h-[45vh]',
        )}
      >
        <DialogLedger
          rows={[
            { label: t('project.folder.from'), items: [<Path key="from">{dialog.path}</Path>] },
            { label: t('project.folder.to'), items: [<Path key="to">{dialog.check.to}</Path>] },
          ]}
        />
        <DialogLedger
          rows={[
            { label: t('project.folder.follows'), items: follows },
            {
              label: t('project.folder.stays'),
              items: [
                t('project.folder.files'),
                t('project.folder.messages'),
                t('project.folder.paired'),
                t('project.folder.trust'),
              ],
            },
          ]}
        />
        {opening && opening.others.length > 0 && (
          <DialogNote tone="info">
            {t('project.folder.open.others', { names: names.format(opening.others) })}
          </DialogNote>
        )}
        {worktrees.length > 0 && (
          <DialogNote tone="warn">
            <Trans
              t={t}
              i18nKey="project.folder.worktrees"
              count={worktrees.length}
              components={{ code: <code /> }}
            />
            {worktrees.slice(0, WORKTREES_SHOWN).map(({ sessionId, path }) => (
              <span key={sessionId} className="mt-1 block font-mono">
                {path}
              </span>
            ))}
            {more > 0 && (
              <span className="mt-1 block">
                {t('project.folder.worktreesMore', { count: more })}
              </span>
            )}
          </DialogNote>
        )}
        {agentsUnsure.length > 0 && (
          <DialogNote tone="info">
            {t('project.folder.agents', {
              agents: names.format(agentsUnsure),
            })}
          </DialogNote>
        )}
      </div>
      <DialogNote tone="info">{t('project.folder.restart', { host })}</DialogNote>
      <AlertDialogFooter>
        <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
        {/* No action of the dialog's, as the first of those has the focus. */}
        {opening && (
          <Button size="md" variant="outline" disabled={dialog.starting} onClick={openFolderAsNew}>
            {t('project.folder.open.asNew')}
          </Button>
        )}
        <AlertDialogAction disabled={dialog.starting} onClick={() => void confirmFolderChange()}>
          {t(
            dialog.starting
              ? 'project.folder.starting'
              : opening
                ? 'project.folder.open.move'
                : 'project.folder.confirm',
          )}
        </AlertDialogAction>
      </AlertDialogFooter>
    </>
  )
}

function Waiting({ dialog }: { dialog: Of<'waiting'> }) {
  const { t } = useTranslation(['sidebar', 'common'])
  const current = useProjectFolderStore((s) => s.changes[dialog.hostId ?? '']?.current ?? null)
  const waitingFor = current?.phase === 'waiting' ? current.waitingFor : []
  if (waitingFor.length === 0) {
    return (
      <>
        <Header title={t('project.folder.movingTitle')}>{t('project.folder.movingBody')}</Header>
        <Spinner className="mx-auto my-3 size-5 text-(--shell-muted)" />
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.close')}</AlertDialogCancel>
        </AlertDialogFooter>
      </>
    )
  }
  return (
    <>
      <Header title={t('project.folder.waitingTitle')}>
        {t('project.folder.waitingBody', { name: dialog.name })}
      </Header>
      <DialogList>
        {waitingFor.map((item) => (
          <DialogListItem
            key={`${item.kind}:${item.id}`}
            meta={t(`project.folder.waitingKind.${item.kind}`)}
          >
            {item.title || t('common:untitledSession')}
          </DialogListItem>
        ))}
      </DialogList>
      {dialog.cancelFailed && (
        <DialogNote tone="warn">{t('project.folder.cancelFailed')}</DialogNote>
      )}
      <AlertDialogFooter>
        <AlertDialogAction variant="outline" onClick={() => void cancelFolderChange()}>
          {t('project.folder.cancelChange')}
        </AlertDialogAction>
        <AlertDialogCancel>{t('project.folder.keepWaiting')}</AlertDialogCancel>
      </AlertDialogFooter>
    </>
  )
}

function Failed({ dialog }: { dialog: Of<'error'> }) {
  const { t } = useTranslation(['sidebar', 'common'])
  return (
    <>
      <Header title={t('project.folder.errorTitle')}>{dialog.message}</Header>
      <AlertDialogFooter>
        <AlertDialogCancel>{t('common:actions.close')}</AlertDialogCancel>
        <AlertDialogAction onClick={() => void changeProjectFolder(dialog)}>
          {t('project.folder.chooseOther')}
        </AlertDialogAction>
      </AlertDialogFooter>
    </>
  )
}

function Stuck({ dialog }: { dialog: Of<'stuck'> }) {
  const { t } = useTranslation(['sidebar', 'common'])
  return (
    <>
      <Header title={t('project.folder.stuckTitle')}>{dialog.message}</Header>
      <AlertDialogFooter>
        <AlertDialogCancel>{t('common:actions.close')}</AlertDialogCancel>
        <AlertDialogAction onClick={() => void retryStuckFolder()}>
          {t('common:actions.retry')}
        </AlertDialogAction>
      </AlertDialogFooter>
    </>
  )
}

function Ended({ dialog }: { dialog: Of<'ended'> }) {
  const { t } = useTranslation(['sidebar', 'common'])
  const { ok, to, error } = dialog.result
  return (
    <>
      <Header title={t(ok ? 'project.folder.doneTitle' : 'project.folder.failedTitle')}>
        {ok ? t('project.folder.doneBody', { name: dialog.name }) : t('project.folder.failedBody')}
      </Header>
      <DialogCode>{ok ? hostPath(to) : (error ?? hostPath(to))}</DialogCode>
      <AlertDialogFooter>
        <AlertDialogCancel>{t('common:actions.close')}</AlertDialogCancel>
      </AlertDialogFooter>
    </>
  )
}
