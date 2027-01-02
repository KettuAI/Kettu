import { toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import type { FileDocTab } from '@renderer/stores/view'
import { mentionPaths, type ComposerTarget } from './mention-lines'
import { nameOf } from './paths'

/** The path of a file's tab within its root, whose id has the root too for an added folder. */
export function tabFilePath(tab: FileDocTab): string {
  return tab.filePath ?? (tab.id.includes('\0') ? tab.id.slice(tab.id.indexOf('\0') + 1) : tab.id)
}

/** Mentions the tab's file in the composer of `target`, or says why it could not. */
export function mentionFileTab(target: ComposerTarget, projectPath: string, tab: FileDocTab): void {
  const path = tabFilePath(tab)
  const displayPath =
    tab.root && tab.root !== projectPath
      ? `${nameOf(tab.root.replace(/\\/g, '/').replace(/\/+$/, ''))}/${path}`
      : undefined
  const missed = mentionPaths(target, tab.root ?? projectPath, [
    { path, folder: false, ...(displayPath ? { displayPath } : {}) },
  ])
  if (missed === 'no-composer') toast(i18n.t('files:tree.noComposer'))
  else if (missed === 'full') toast(i18n.t('composer:attachments.limit'))
}
