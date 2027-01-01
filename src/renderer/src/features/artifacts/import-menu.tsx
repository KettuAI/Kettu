import { useMemo, type ReactElement } from 'react'
import {
  Alert02Icon,
  Cancel01Icon,
  File01Icon,
  Folder01Icon,
  Upload04Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Notice } from '@renderer/features/routines/kit'
import { NO_PROJECT_ICON } from '@renderer/features/shell/no-project-icon'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { hostOfPath } from '@renderer/lib/host-paths'
import {
  dismissImportFailure,
  importArtifact,
  type ImportFailure,
} from '@renderer/stores/artifacts'
import { isProjectRepository } from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { useWindowHost } from '@renderer/stores/window-host'

/**
 * Import: an HTML file or a folder, since Windows and Linux have no dialog that picks either,
 * each opening the projects to import into, the sidebar's in its order and then No project.
 */
export function ImportMenu({
  align = 'end',
  trigger,
}: {
  align?: 'start' | 'end'
  trigger?: ReactElement
}) {
  const { t } = useTranslation('artifacts')
  const projects = useProjectsStore((s) => s.projects)
  // A file is read by the host it lies on, so it goes into a project of this computer's.
  const own = useMemo(() => projects.filter((p) => hostOfPath(p.path) === null), [projects])
  const host = useWindowHost()
  if (host.kind === 'one' && host.hostId !== null) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          trigger ?? (
            <Button
              size="md"
              variant="secondary"
              icon={<Icon icon={Upload04Icon} size={14} />}
              aria-label={t('page.import')}
            >
              {t('page.importShort')}
            </Button>
          )
        }
      />
      <DropdownMenuContent align={align}>
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('page.importWhat')}</DropdownMenuLabel>
          {(['file', 'folder'] as const).map((kind) => (
            <DropdownMenuSub key={kind}>
              <DropdownMenuSubTrigger>
                <Icon icon={kind === 'file' ? File01Icon : Folder01Icon} size={15} />
                {t(`page.importKind.${kind}`)}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-58 max-w-(--available-width)">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>{t('page.importInto')}</DropdownMenuLabel>
                  {own.map((project) => (
                    <DropdownMenuItem
                      key={project.path}
                      onClick={() => void importArtifact(project.path, kind)}
                    >
                      <ProjectMark
                        icon={project.icon}
                        repo={isProjectRepository(project)}
                        folderSize={17}
                      />
                      <span className="truncate">{project.name}</span>
                    </DropdownMenuItem>
                  ))}
                  {own.length > 0 && <DropdownMenuSeparator />}
                  <DropdownMenuItem onClick={() => void importArtifact(null, kind)}>
                    <Icon icon={NO_PROJECT_ICON} size={16} />
                    {t('page.noProject')}
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function ImportError({ failure }: { failure: ImportFailure }) {
  const { t } = useTranslation(['artifacts', 'common'])
  return (
    <Notice
      tone="red"
      mark={<Icon icon={Alert02Icon} size={16} />}
      title={t('page.importFailedTitle')}
      action={
        <button
          type="button"
          className="ui-as-icon-btn"
          aria-label={t('page.dismiss')}
          onClick={dismissImportFailure}
        >
          <Icon icon={Cancel01Icon} size={15} />
        </button>
      }
    >
      {t(`page.importFailed.${failure}`)}
    </Notice>
  )
}
