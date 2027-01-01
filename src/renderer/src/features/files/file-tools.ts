import {
  BrowserIcon,
  Comment01Icon,
  FloppyDiskIcon,
  MessageAdd01Icon,
  RotateClockwiseIcon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import type { ResolvedOpenFileTarget } from '@shared/files'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import {
  canDownloadFromProject,
  downloadHostFile,
  downloadProjectFile,
  transferHostIdOf,
} from '@renderer/stores/transfers'
import { resolveFilePath } from './file-location'
import { toLocalDesktopPath } from './wsl-local'

/** Shows the file in the editor or the file manager; a failure says why in a toast. */
export function openOutside(
  open: (path: string) => Promise<void>,
  projectPath: string,
  path: string,
) {
  const resolved = resolveFilePath(projectPath, path).absolutePath ?? path
  const target = toLocalDesktopPath(resolved, projectPath)
  if (!target) {
    toast(i18n.t('files:preview.openFailed'), undefined, { tone: 'warning' })
    return
  }
  open(target).catch((failure: unknown) =>
    toast(errorMessage(failure), undefined, { tone: 'warning' }),
  )
}

/** Downloads a resolved open-file target using its workspace root and relative (or agent) path. */
export function downloadOpenFileTarget(target: ResolvedOpenFileTarget): void {
  if (!canDownloadFromProject(target.root)) return
  if (target.isAgent) {
    const hostId = transferHostIdOf(target.root)
    if (hostId) void downloadHostFile(hostId, target.path)
    return
  }
  void downloadProjectFile(target.root, target.path)
}

/** The open file's tools that its window's title row has no room for, as items of More. */
export interface FoldedTools {
  modes?: { value: 'preview' | 'edit'; onChange: (value: 'preview' | 'edit') => void } | null
  save?: (() => void) | null
  revert?: (() => void) | null
  inBrowser?: (() => void) | null
  reference?: { label: string; run: () => void } | null
  addNote?: (() => void) | null
}

export function foldedItems(tools: FoldedTools): MenuItem[] {
  const t = i18n.getFixedT(null, 'files')
  const { modes, save, revert, inBrowser, reference, addNote } = tools
  const item = (
    label: string,
    icon: MenuItem['icon'],
    onSelect: (() => void) | null | undefined,
  ): MenuItem[] => (onSelect ? [{ label, icon, onSelect }] : [])
  return [
    ...(modes
      ? [
          {
            label: t('preview.view'),
            icon: ViewIcon,
            submenu: (['preview', 'edit'] as const).map((mode) => ({
              label: t(`preview.${mode}`),
              checked: modes.value === mode,
              onSelect: () => modes.onChange(mode),
            })),
          },
        ]
      : []),
    ...item(t('preview.save'), FloppyDiskIcon, save),
    ...item(t('preview.revert'), RotateClockwiseIcon, revert),
    ...item(t('htmlPreview.inKettu'), BrowserIcon, inBrowser),
    ...(reference ? item(reference.label, MessageAdd01Icon, reference.run) : []),
    ...item(t('preview.addNote'), Comment01Icon, addNote),
  ]
}
