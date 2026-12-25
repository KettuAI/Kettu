import { useTranslation } from 'react-i18next'
import type { Project } from '@shared/agent-host'
import { PROJECT_FOLDER_CHANGE_SINCE } from '@shared/project-move'
import { recheckMissingProjects, useIsRecheckingMissingHost } from '@renderer/app/missing-projects'
import { hostOfPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { changeProjectFolder, useProjectFolderStore } from '@renderer/stores/project-folder'
import { hostChangesProjectFolder, useProjectHostVersion } from './project-menu-model'

/**
 * The line under a project's row that says its folder is missing, with actions to recheck the
 * folder (e.g. after remounting an external drive) or choose another folder.
 */
export function ProjectFolderState({ project, away }: { project: Project; away: boolean }) {
  const { t } = useTranslation('sidebar')
  const hostId = hostOfPath(project.path)
  const supported = hostChangesProjectFolder(useProjectHostVersion(hostId))
  const checking = useIsRecheckingMissingHost(hostId)
  const changing = useProjectFolderStore(
    (s) => s.changes[hostId ?? '']?.current?.path === project.path,
  )
  if (!project.missing && !changing) return null
  const enabled = supported && !away
  const canRecheck = !away && !checking
  const action = supported
    ? t('project.folder.chooseAgain')
    : t('project.folder.needsVersion', { version: PROJECT_FOLDER_CHANGE_SINCE })
  if (changing) {
    return (
      <div
        data-kettu-slot="sidebar-item"
        data-sidebar-row=""
        data-project-folder-state=""
        className="ui-as-side__item kettu-side-more"
      >
        <span className="ui-as-side__text">{t('project.folder.changing')}</span>
      </div>
    )
  }
  return (
    <div
      data-kettu-slot="sidebar-item"
      data-sidebar-row=""
      data-project-folder-state=""
      className="ui-as-side__item kettu-side-more kettu-side-folder-state"
    >
      <span className="ui-as-side__text w-full" title={t('project.missing')}>
        {t('project.missing')}
      </span>
      <span className="flex w-full min-w-0 items-center gap-2.5">
        <button
          type="button"
          tabIndex={-1}
          disabled={!canRecheck}
          onClick={() => void recheckMissingProjects(project.path)}
          className={cn(
            'shrink-0 whitespace-nowrap bg-transparent p-0 text-inherit',
            canRecheck ? 'cursor-pointer text-(--control-on) hover:underline' : 'cursor-default',
          )}
        >
          {checking ? t('project.folder.rechecking') : t('project.folder.recheck')}
        </button>
        <button
          type="button"
          tabIndex={-1}
          disabled={!enabled}
          title={supported ? undefined : action}
          onClick={() => void changeProjectFolder(project)}
          className={cn(
            'bg-transparent p-0 text-inherit',
            supported ? 'shrink-0 whitespace-nowrap' : 'min-w-0 truncate',
            enabled ? 'cursor-pointer text-(--control-on) hover:underline' : 'cursor-default',
          )}
        >
          {action}
        </button>
      </span>
    </div>
  )
}
