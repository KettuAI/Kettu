import {
  CodeIcon,
  Download01Icon,
  FolderOpenIcon,
  Link01Icon,
  MoreHorizontalIcon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ResolvedOpenFileTarget } from '@shared/files'
import { emitAppEvent } from '@renderer/app/events'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { useTitleMenu } from '@renderer/features/shell/pane-title'
import { fileManagerName, formatShortcut } from '@renderer/lib/platform'
import { canDownloadFromProject } from '@renderer/stores/transfers'
import { encodingMenuItem } from './encoding-choice'
import { EncodingSubmenu } from './encoding-menu'
import { downloadOpenFileTarget, foldedItems, openOutside, type FoldedTools } from './file-tools'
import { openInEditor } from './open-in-editor'
import { copyPaths } from './operations'
import { useIsLocallyOpenablePath } from './wsl-local'

/**
 * What else can be done with the open file: a button's menu in its bar, and in the files' own
 * window part of that window's, with the tools the title row has no room for.
 */
export function FileMore({
  panel,
  target,
  encoding,
  folded,
}: {
  panel: string
  target: ResolvedOpenFileTarget
  /** How its text was read, and how to read it otherwise. */
  encoding?: Parameters<typeof EncodingSubmenu>[0]
  folded?: FoldedTools
}) {
  const { t } = useTranslation('files')
  const { root, path, isAgent } = target
  const local = useIsLocallyOpenablePath(root)
  const downloadable = canDownloadFromProject(root)
  const copyPath = () => copyPaths(root, [path], false)
  const copyRelative = () => copyPaths(root, [path], true)
  const showInFolder = () => openOutside(window.kettu.shell.showItem, root, path)
  const download = () => downloadOpenFileTarget(target)
  const titled = useTitleMenu(() => [
    ...foldedItems(folded ?? {}).map((item, index) =>
      index === 0 ? { ...item, divider: true } : item,
    ),
    { label: t('tree.copyPath'), icon: Link01Icon, divider: true, onSelect: copyPath },
    ...(isAgent
      ? []
      : [{ label: t('tree.copyRelativePath'), icon: Link01Icon, onSelect: copyRelative }]),
    ...(local
      ? [
          {
            label: t('panel.openInEditor'),
            icon: CodeIcon,
            onSelect: () => openOutside(openInEditor, root, path),
          },
          {
            label: t('preview.showIn', { name: fileManagerName() }),
            icon: FolderOpenIcon,
            onSelect: showInFolder,
          },
        ]
      : []),
    ...(downloadable
      ? [{ label: t('transfer.download'), icon: Download01Icon, onSelect: download }]
      : []),
    ...(encoding ? [encodingMenuItem(encoding)] : []),
    {
      label: t('panel.findFile'),
      icon: Search01Icon,
      shortcut: formatShortcut('Mod+P'),
      divider: true,
      onSelect: () => emitAppEvent({ kind: 'focus-files-search', panel }),
    },
  ])
  if (titled) return null
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  aria-label={t('panel.more')}
                  className="kp-tool app-region-no-drag"
                />
              }
            />
          }
        >
          <PaneIcon icon={MoreHorizontalIcon} />
        </TooltipTrigger>
        <TooltipContent>{t('panel.more')}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-56">
        {downloadable && (
          <DropdownMenuItem onClick={download}>
            <PaneIcon icon={Download01Icon} size={16} />
            {t('transfer.download')}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={copyPath}>
          <PaneIcon icon={Link01Icon} size={16} />
          {t('tree.copyPath')}
        </DropdownMenuItem>
        {!isAgent && (
          <DropdownMenuItem onClick={copyRelative}>
            <PaneIcon icon={Link01Icon} size={16} />
            {t('tree.copyRelativePath')}
          </DropdownMenuItem>
        )}
        {local && (
          <DropdownMenuItem onClick={showInFolder}>
            <PaneIcon icon={FolderOpenIcon} size={16} />
            {t('preview.showIn', { name: fileManagerName() })}
          </DropdownMenuItem>
        )}
        {encoding && <EncodingSubmenu {...encoding} />}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
