import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { Project } from '@shared/agent-host'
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
import { DialogLedger, type DialogLedgerRow } from '@renderer/components/ui/dialog-parts'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import {
  archivedHostKey,
  refreshArchivedStats,
  useArchivedStatsStore,
} from '@renderer/stores/archived-sessions'
import { findProjectForSession, useProjectsStore } from '@renderer/stores/projects'
import { projectGroupSummaries, sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { useHostLabel } from './host-label'
import { isRunning } from './session-menu-model'

/**
 * Asks before the host removes a project: its sessions, archived ones included, leave Kettu and
 * running ones stop first, while its folder stays.
 */
export function RemoveProjectDialog({
  project,
  open,
  onOpenChange,
}: {
  project: Project
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation(['sidebar', 'common'])
  const hostId = hostOfPath(project.path)
  const hostName = useHostLabel(hostId)
  const projects = useProjectsStore((s) => s.projects)
  const archivedStats = useArchivedStatsStore((s) => s.byHost[archivedHostKey(hostId)] ?? null)
  useEffect(() => {
    if (open) void refreshArchivedStats(hostId)
  }, [open, hostId])
  // A sub-agent is part of its session, so it is not counted on its own.
  const [activeSessions, running] = useSessionsStore(
    useShallow((s) => {
      const own = projectGroupSummaries(s.byId, project, hostId, projects).filter(
        (x) =>
          !x.scratch &&
          x.origin !== 'subagent' &&
          findProjectForSession(projects, x)?.path === project.path &&
          (archivedStats === null || !sessionArchived(s.byId, x.id)),
      )
      return [own.length, own.filter(isRunning).length]
    }),
  )
  const sessions = activeSessions + (archivedStats?.byProject[project.path] ?? 0)
  const remove = async () => {
    onOpenChange(false)
    try {
      await useProjectsStore.getState().remove(project.path)
    } catch (error) {
      toast(errorMessage(error))
    }
  }
  const goneItems = [
    ...(sessions > 0
      ? [
          <Trans
            key="sessions"
            t={t}
            i18nKey="project.remove.sessions"
            count={sessions}
            components={{ b: <b /> }}
          />,
        ]
      : []),
    ...(running > 0
      ? [
          <Trans
            key="running"
            t={t}
            i18nKey="project.remove.running"
            count={running}
            components={{ b: <b /> }}
          />,
        ]
      : []),
  ]
  const stayItems = !project.missing
    ? [
        hostId === null
          ? t('project.remove.folderStays')
          : t('project.remove.folderStaysOn', { host: hostName }),
      ]
    : []
  const ledgerRows: DialogLedgerRow[] = [
    ...(goneItems.length > 0
      ? [{ label: t('common:dialog.goes'), tone: 'gone' as const, items: goneItems }]
      : []),
    ...(stayItems.length > 0 ? [{ label: t('common:dialog.stays'), items: stayItems }] : []),
  ]
  return (
    <AlertDialog protected surface="confirm" open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('project.remove.title', { name: project.name })}</AlertDialogTitle>
          <AlertDialogDescription>
            {sessions > 0 ? t('project.remove.body') : t('project.remove.bodyNoSessions')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {ledgerRows.length > 0 && <DialogLedger rows={ledgerRows} />}
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => void remove()}>
            {t('project.remove.confirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
