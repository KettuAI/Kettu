import { useEffect, useState } from 'react'
import { AlertCircleIcon, Archive01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { Project } from '@shared/agent-host'
import { archiveProject, unarchiveProject } from '@renderer/app/actions'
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
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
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
import { EMPTY_WORK_AT_STAKE, workAtStake, type WorkAtStake } from './running-work'
import { RunningWorkList } from './running-work-list'
import { isRunning } from './session-menu-model'

/**
 * Confirms before archiving a project: it hides the project from the sidebar while keeping all of
 * its sessions and history in Settings > Archived, and stops any running work in its sessions.
 */
export function ArchiveProjectDialog({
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
  const [activeSessions, running, sessionIdsKey] = useSessionsStore(
    useShallow((s) => {
      const own = projectGroupSummaries(s.byId, project, hostId, projects).filter(
        (x) =>
          !x.scratch &&
          x.origin !== 'subagent' &&
          !x.prepared &&
          findProjectForSession(projects, x)?.path === project.path &&
          (archivedStats === null || !sessionArchived(s.byId, x.id)),
      )
      // Return only primitives so useShallow's top-level comparison stays stable across renders.
      return [
        own.length,
        own.filter(isRunning).length,
        own
          .map((x) => x.id)
          .sort()
          .join('\n'),
      ] as const
    }),
  )
  const sessions = activeSessions + (archivedStats?.byProject[project.path] ?? 0)
  const [workState, setWorkState] = useState<{ key: string; stake: WorkAtStake }>({
    key: '',
    stake: EMPTY_WORK_AT_STAKE,
  })

  useEffect(() => {
    if (!open || !sessionIdsKey) return
    const ids = sessionIdsKey.split('\n')
    let cancelled = false
    void workAtStake(ids)
      .then((stake) => {
        if (!cancelled) setWorkState({ key: sessionIdsKey, stake })
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setWorkState({
            key: sessionIdsKey,
            stake: {
              items: [],
              failedHosts: [{ hostId, sessionIds: ids, error }],
              unverifiedSessionIds: ids,
              unverified: true,
            },
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [open, sessionIdsKey, hostId])

  const stake =
    open && sessionIdsKey && workState.key === sessionIdsKey ? workState.stake : EMPTY_WORK_AT_STAKE
  const work = stake.items
  const workUnverified = stake.unverified
  const stopsRunning = running > 0 || work.length > 0

  const archive = async () => {
    onOpenChange(false)
    try {
      await archiveProject(project.path)
      toast(
        t('project.archive.archived', { name: project.name }),
        {
          label: t('row.undo'),
          onClick: () => {
            void unarchiveProject(project.path).catch((error: unknown) =>
              toast(errorMessage(error)),
            )
          },
        },
        { icon: Archive01Icon },
      )
    } catch (error) {
      toast(errorMessage(error))
    }
  }

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent className="gap-3.5 px-5.5 data-[size=default]:sm:max-w-[440px]">
        <AlertDialogHeader>
          <AlertDialogTitle>{t('project.archive.title', { name: project.name })}</AlertDialogTitle>
        </AlertDialogHeader>
        <AlertDialogDescription className="text-small text-tertiary">
          {[
            sessions > 0
              ? t('project.archive.sessions', { count: sessions })
              : t('project.archive.noSessions'),
            running > 0 && work.length === 0 && t('project.archive.running', { count: running }),
            !project.missing &&
              (hostId === null
                ? t('project.archive.folderStays')
                : t('project.archive.folderStaysOn', { host: hostName })),
          ]
            .filter(Boolean)
            .join(t('project.archive.separator'))}
        </AlertDialogDescription>
        {work.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <p className="text-small text-secondary">{t('project.archive.runningWork')}</p>
            <RunningWorkList items={work} />
          </div>
        )}
        {workUnverified && (
          <p className="flex gap-1.75 text-hint text-pretty text-(--shell-muted)">
            <Glyph icon={AlertCircleIcon} size={14} className="mt-0.5 shrink-0 text-warning" />
            {work.length > 0
              ? t('project.archive.runningWorkPartialUnknown')
              : t('project.archive.runningWorkUnknown')}
          </p>
        )}
        <AlertDialogFooter className="pt-1">
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            variant={stopsRunning || workUnverified ? 'destructive' : 'default'}
            onClick={() => void archive()}
          >
            {stopsRunning
              ? t('project.archive.confirmStop')
              : workUnverified
                ? t('project.archive.confirmAnyway')
                : t('project.archive.confirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
