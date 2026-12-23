import { useTranslation } from 'react-i18next'
import type { Project } from '@shared/agent-host'
import { PROJECT_FOLDER_CHANGE_SINCE } from '@shared/project-move'
import { hostOfPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { changeProjectFolder, useProjectFolderStore } from '@renderer/stores/project-folder'
import { hostChangesProjectFolder, useProjectHostVersion } from './project-menu-model'

/**
 * The line under a project's row that says its folder is missing, with a way to choose it again,
 * or that it is being changed. A line of its own, as a narrow sidebar has no room for it beside
 * the project's name.
 */
export function ProjectFolderState({ project, away }: { project: Project; away: boolean }) {
  const { t } = useTranslation('sidebar')
  const hostId = hostOfPath(project.path)
  const supported = hostChangesProjectFolder(useProjectHostVersion(hostId))
  const changing = useProjectFolderStore(
    (s) => s.changes[hostId ?? '']?.current?.path === project.path,
  )
  if (!project.missing && !changing) return null
  const enabled = supported && !away
  const action = supported
    ? t('project.folder.chooseAgain')
    : t('project.folder.needsVersion', { version: PROJECT_FOLDER_CHANGE_SINCE })
  return (
    <button
      type="button"
      data-kettu-slot="sidebar-item"
      data-sidebar-row=""
      data-project-folder-state=""
      tabIndex={-1}
      disabled={!enabled}
      onClick={() => void changeProjectFolder(project)}
      className="ui-as-side__item kettu-side-more"
    >
      {changing ? (
        <span className="ui-as-side__text">{t('project.folder.changing')}</span>
      ) : (
        <>
          <span className="ui-as-side__text">{t('project.missing')}</span>
          <span className={cn('shrink-0', enabled && 'text-(--control-on)')}>{action}</span>
        </>
      )}
    </button>
  )
}
