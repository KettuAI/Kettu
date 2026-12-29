import { useMemo } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Folder01Icon,
  GitBranchIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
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
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { ROW_ON } from '@renderer/features/shell/surface-list-rows'
import { useProjectsStore } from '@renderer/stores/projects'
import { usePanelProjectOwner } from '@renderer/stores/panel-owner'
import {
  groupTerminalFolders,
  terminalFolderOptions,
  type TerminalFolderOption,
} from './terminal-folders'

function useTerminalFolderOptions(
  projectPath: string,
  panel: string | null,
): TerminalFolderOption[] {
  const projects = useProjectsStore((s) => s.projects)
  const projectOwner = usePanelProjectOwner(panel)
  return useMemo(
    () => terminalFolderOptions(projectPath, projects, projectOwner),
    [projectPath, projects, projectOwner],
  )
}

function FolderMenuItems({
  options,
  onPick,
}: {
  options: readonly TerminalFolderOption[]
  onPick: (option: TerminalFolderOption) => void
}) {
  const { t } = useTranslation('terminal')
  const { inProject, added } = groupTerminalFolders(options)
  const renderItem = (option: TerminalFolderOption) => (
    <DropdownMenuItem
      key={option.path}
      onClick={() => onPick(option)}
      className="flex items-center gap-2"
    >
      <PaneIcon
        icon={option.source === 'discovered' ? GitBranchIcon : Folder01Icon}
        size={14}
        className="shrink-0 text-icon"
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-primary">{option.name}</span>
          {option.isCurrent && (
            <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.25 text-[calc(10px*var(--ui-scale))] font-medium text-tertiary">
              {t('panel.currentFolder')}
            </span>
          )}
        </span>
        {option.hint && (
          <span className="block truncate font-mono text-[calc(11px*var(--ui-scale))] text-tertiary">
            {option.hint}
          </span>
        )}
      </span>
    </DropdownMenuItem>
  )
  return (
    <>
      {inProject.length > 0 && (
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('panel.inThisProject')}</DropdownMenuLabel>
          {inProject.map(renderItem)}
        </DropdownMenuGroup>
      )}
      {inProject.length > 0 && added.length > 0 && <DropdownMenuSeparator />}
      {added.length > 0 && (
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('panel.addedFolders')}</DropdownMenuLabel>
          {added.map(renderItem)}
        </DropdownMenuGroup>
      )}
    </>
  )
}

/**
 * Compact dropdown button placed beside `+` in the bottom terminal dock or empty state for
 * multi-folder / multi-repo projects. Renders nothing for single-folder projects.
 */
export function TerminalFolderPicker({
  projectPath,
  panel,
  onPick,
  variant = 'icon',
}: {
  projectPath: string
  panel: string | null
  onPick: (option: TerminalFolderOption) => void
  variant?: 'icon' | 'button'
}) {
  const { t } = useTranslation('terminal')
  const options = useTerminalFolderOptions(projectPath, panel)
  if (options.length === 0) return null
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                variant === 'button' ? (
                  <button
                    type="button"
                    aria-label={t('panel.newTerminalIn')}
                    className="kp-btn px-2"
                  />
                ) : (
                  <button
                    type="button"
                    aria-label={t('panel.newTerminalIn')}
                    className="kp-tool kp-tool--sm app-region-no-drag w-4.5 px-0"
                  />
                )
              }
            />
          }
        >
          <PaneIcon icon={ArrowDown01Icon} size={12} />
        </TooltipTrigger>
        <TooltipContent>{t('panel.newTerminalIn')}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="start" className="w-64">
        <FolderMenuItems options={options} onPick={onPick} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Row placed in the side panel's blank tab when a project has multiple folders or repositories.
 * Opens a submenu listing each folder and renders nothing for single-folder projects.
 */
export function TerminalFolderRow({
  projectPath,
  panel,
  onPick,
}: {
  projectPath: string
  panel: string | null
  onPick: (option: TerminalFolderOption) => void
}) {
  const { t } = useTranslation('terminal')
  const options = useTerminalFolderOptions(projectPath, panel)
  if (options.length === 0) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<button type="button" role="menuitem" className={ROW_ON} />}
      >
        <span className="grid shrink-0 text-(--icon-default)">
          <PaneIcon icon={Folder01Icon} size={16} />
        </span>
        <span className="flex-1 truncate">{t('panel.openInFolder')}</span>
        <PaneIcon icon={ArrowRight01Icon} size={14} className="shrink-0 text-(--text-tertiary)" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="right" align="start" className="w-64">
        <FolderMenuItems options={options} onPick={onPick} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Submenu placed inside the side-panel `+` menu when a project has multiple folders or
 * repositories. Renders nothing for single-folder projects.
 */
export function TerminalFolderSubmenu({
  projectPath,
  panel,
  onPick,
}: {
  projectPath: string
  panel: string | null
  onPick: (option: TerminalFolderOption) => void
}) {
  const { t } = useTranslation('terminal')
  const options = useTerminalFolderOptions(projectPath, panel)
  if (options.length === 0) return null
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <PaneIcon icon={Folder01Icon} size={16} />
        {t('panel.openInFolder')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-64">
        <FolderMenuItems options={options} onPick={onPick} />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}
