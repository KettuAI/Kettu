import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Project, ProjectIcon } from '@shared/agent-host'
import { normalizeProjectNewSessionWorkspace, type ProjectNewSessionWorkspace } from '@shared/git'
import { PROJECT_FOLDER_CHANGE_SINCE } from '@shared/project-move'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Button } from '@renderer/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@renderer/components/ui/input-group'
import { ProjectIconPicker } from '@renderer/features/sidebar/project-icon-picker'
import {
  hostChangesProjectFolder,
  useProjectHostVersion,
} from '@renderer/features/sidebar/project-menu-model'
import { basename } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { changeProjectFolder } from '@renderer/stores/project-folder'
import { compactDisplayPath, isProjectRepository } from '@renderer/stores/project-repos'
import { ErrorLine, Page, Setting } from './parts'
import { changeProjectIcon, renameProject } from './project-changes'
import { useTextSetting } from './use-text-setting'
import type { WorktreeSettingsState } from './use-worktree-settings'

export function GeneralPage({
  project,
  worktrees,
  worktreesAllowed,
  onRemove,
}: {
  project: Project
  /** Null for a project without worktrees, whose sessions always start in its folder. */
  worktrees: WorktreeSettingsState | null
  worktreesAllowed: boolean
  onRemove: () => void
}) {
  const { t } = useTranslation('sidebar')
  const id = useId()
  const folder = hostPath(project.path)
  const name = useTextSetting({
    saved: project.name,
    save: (next) => renameProject(project.path, next),
  })
  // The icon being saved; undefined while none is.
  const [icon, setIcon] = useState<ProjectIcon | null | undefined>(undefined)
  const [iconError, setIconError] = useState<string | null>(null)
  const canChangeFolder = hostChangesProjectFolder(useProjectHostVersion(hostOfPath(project.path)))
  const settings = worktrees?.settings

  const chooseIcon = async (next: ProjectIcon | null) => {
    setIcon(next)
    setIconError(null)
    try {
      await changeProjectIcon(project.path, next)
    } catch (error) {
      setIconError(errorMessage(error))
    } finally {
      setIcon((now) => (now === next ? undefined : now))
    }
  }

  return (
    <Page title={t('projectSettings.pages.general')}>
      <div className="kettu-ps__card">
        <Setting
          label={t('projectSettings.general.name')}
          labelFor={`${id}-name`}
          error={name.error ?? iconError}
        >
          <InputGroup className="kettu-ps__name-field">
            <InputGroupAddon className="cursor-default self-stretch p-0 has-[>button]:ml-0">
              <ProjectIconPicker
                value={icon === undefined ? (project.icon ?? null) : icon}
                projectPath={project.path}
                repo={isProjectRepository(project)}
                onChange={(next) => void chooseIcon(next)}
              />
            </InputGroupAddon>
            <InputGroupInput
              id={`${id}-name`}
              value={name.value}
              placeholder={basename(folder)}
              spellCheck={false}
              autoComplete="off"
              aria-invalid={name.error !== null || undefined}
              className="pl-2.5 text-control"
              onChange={(event) => name.onChange(event.target.value)}
              onBlur={name.commit}
              onKeyDown={name.onKeyDown}
            />
          </InputGroup>
        </Setting>
        <Setting
          label={t('projectSettings.general.mainFolder')}
          hint={
            canChangeFolder
              ? undefined
              : t('project.folder.needsVersion', { version: PROJECT_FOLDER_CHANGE_SINCE })
          }
        >
          <span
            className="kettu-ps__value"
            data-missing={project.missing ? '' : undefined}
            title={folder}
          >
            {project.missing ? t('projectSettings.missing') : compactDisplayPath(project.path)}
          </span>
          <Button
            type="button"
            variant="outline"
            size="md"
            disabled={!canChangeFolder}
            onClick={() => void changeProjectFolder(project)}
          >
            {t('projectSettings.general.change')}
          </Button>
        </Setting>
        {worktrees && worktrees.failure === null && (
          <Setting
            label={t('projectSettings.general.newSessions')}
            labelId={`${id}-start`}
            error={worktrees.errors.defaultWorkspace}
          >
            <SegmentedControl<ProjectNewSessionWorkspace>
              aria-labelledby={`${id}-start`}
              variant="tray"
              size="sm"
              disabled={!settings || !worktreesAllowed}
              value={normalizeProjectNewSessionWorkspace(settings?.defaultWorkspace)}
              onChange={(next) => void worktrees.choose('defaultWorkspace', next)}
              options={[
                { value: 'inherit', label: t('projectSettings.general.inherit') },
                { value: 'local', label: t('projectSettings.general.local') },
                { value: 'worktree', label: t('projectSettings.general.worktree') },
              ]}
            />
          </Setting>
        )}
      </div>
      {worktrees && settings && !worktreesAllowed && (
        <ErrorLine tone="plain">{t('projectSettings.worktrees.forbidden')}</ErrorLine>
      )}
      <div className="kettu-ps__card">
        <Setting
          label={t('projectSettings.general.remove')}
          hint={t('projectSettings.general.removeHint')}
        >
          <Button
            type="button"
            variant="outline"
            size="md"
            className="text-danger"
            onClick={onRemove}
          >
            {t('projectSettings.general.removeButton')}
          </Button>
        </Setting>
      </div>
    </Page>
  )
}
