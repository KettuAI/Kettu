import {
  Clock01Icon,
  Copy01Icon,
  Delete02Icon,
  Download04Icon,
  FolderOpenIcon,
  Image01Icon,
  LinkSquare02Icon,
  FolderTransferIcon,
  Message01Icon,
  MessageAdd01Icon,
  MessageEdit01Icon,
  PencilEdit02Icon,
  PinIcon,
  PinOffIcon,
  RefreshIcon,
  FolderExportIcon,
  RotateLeft01Icon,
  Share08Icon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import { createElement, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { NO_SESSION } from '@shared/artifacts'
import type { ArtifactOfficeFile } from '@shared/artifact-office-file'
import { EXPORT_FORMATS, type ArtifactTypeName } from '@shared/artifact-types'
import { copyText } from '@renderer/lib/copy-text'
import { basename } from '@renderer/lib/format'
import { useArtifactFormats } from '@renderer/features/slots/export-slot'
import { artifactHost, artifactRefOf, errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import { progressToast, toast } from '@renderer/components/ui/toast'
import { askArtifactDialog, deleteArtifact, restoreArtifact } from '@renderer/stores/artifacts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useHostHas } from '@renderer/lib/host-features'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import { openSessionWithArtifact } from '@renderer/stores/view'
import { useArtifactPublished } from './artifact-host'
import { savedVersion, takeVersion } from './saved-version'
import { removeCard } from './card-dust'
import type { ArtifactKind } from './model'
import { saveBack, saveBackBlocked, stopSaveBackSync } from './save-back'
import { editInNewSession, referenceText } from './send-targets'
import { FolderPicker } from './folder-picker'
import { pinArtifacts } from './shelf-actions'
import { useIsPinned, useOlderHost } from './use-shelved'

/** Whether this browser can save a folder, which exporting a version of several files needs. */
export function canSaveFolders(): boolean {
  return (
    !isWeb ||
    typeof (window as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function'
  )
}

/** What an export's toast says while it runs, once it saved and when it failed. */
export interface ExportText {
  exporting: string
  exported: string
  failed: (error: string) => string
}

const artifactText = (title: string): ExportText => ({
  exporting: i18n.t('artifacts:menu.exporting', { title }),
  exported: i18n.t('artifacts:menu.exported', { title }),
  failed: (error) => i18n.t('artifacts:menu.exportFailed', { title, error }),
})

/**
 * Saves a copy where the user chooses, saying how it went; `save` gives the path written, true
 * where there is none to show, or false when cancelled.
 */
export function exportWith(
  title: string,
  save: () => Promise<string | boolean>,
  text: ExportText = artifactText(title),
): void {
  const shown = progressToast(text.exporting)
  save().then(
    (saved) => {
      if (saved === false) return shown.close()
      shown.done(
        text.exported,
        typeof saved === 'string'
          ? {
              label: i18n.t('artifacts:menu.showIn', { name: fileManagerName() }),
              onClick: () =>
                void window.kettu.shell
                  .showItem(saved)
                  .catch((error: unknown) =>
                    toast(errorMessage(error), undefined, { tone: 'warning' }),
                  ),
            }
          : undefined,
      )
    },
    (error: unknown) =>
      shown.failed(text.failed(errorMessage(error)), {
        label: i18n.t('common:actions.retry'),
        onClick: () => exportWith(title, save, text),
      }),
  )
}

/** Confirms a delete, whose card or viewer is gone: Undo brings it back from Recently deleted. */
export function deletedToast(id: string, title: string): void {
  toast(
    i18n.t('artifacts:menu.deleted', { title }),
    {
      label: i18n.t('artifacts:menu.undo'),
      onClick: () =>
        void restoreArtifact(id).catch((error: unknown) =>
          toast(errorMessage(error), undefined, { tone: 'warning' }),
        ),
    },
    { icon: Delete02Icon },
  )
}

/** What an artifact's menu acts on. */
export interface MenuTarget {
  id: string
  title: string
  /** The version the copies take: the latest on a card, the one shown in the viewer. */
  version: number
  /** `version` is the latest, not an earlier one picked in the history. */
  latest: boolean
  /** All its versions, for the permanent delete's warning. */
  versions: number
  /** The files of `version`, which a browser without a folder picker cannot export as several. */
  files: number
  sessionId: string
  kind: ArtifactKind
  /** The folder it is in: its project's, a Bot's space, or a scratch folder for No project. */
  project: string
  scratch: boolean
  deletedAt: number | null
  /** The type it was made from, which exports to its own formats; null for a page. */
  type?: ArtifactTypeName | null
  /** The Office file of its project it was opened from, which it saves back to. */
  officeFile?: ArtifactOfficeFile | null
  /** The workbook's sheet shown in the viewer, from 0, which CSV writes. */
  sheet?: number
}

export interface MenuOptions {
  onOpen?: () => void
  /** In the viewer, which shows the page live. */
  onReload?: () => void
  onVersionHistory: () => void
  /** Where the history can show beside the artifact, whether it does; Version history checks it. */
  historyOpen?: boolean
  onDeleted?: () => void
  /** Saves the page as an image, where it is a single page a host can render. */
  onDownloadPng?: () => void
  /** In the viewer, whose Export already offers every format. */
  exportsApart?: boolean
  /** On a card, which has no Share button of its own. */
  onShare?: () => void
  /** Shown in its own session, so Open the session is left out. */
  inSession?: boolean
  /** Puts it into a composer's message as a reference, from a list beside the session. */
  onReference?: () => void
  /** On the Artifacts page, where P pins the card in focus. */
  pinKey?: boolean
}

/** One of the menu's actions, drawn by either menu below. */
export interface Entry {
  key: string
  label: string
  /** Why it cannot run, under its label. */
  note?: string
  icon: MenuItem['icon']
  danger?: boolean
  /** A line above it. */
  divider?: boolean
  /** A choice that is on, such as the history shown beside the artifact. */
  checked?: boolean
  disabled?: boolean
  /** Choices that open to the side in the page's menus; each its own item in a context menu. */
  submenu?: Entry[]
  /** What opens to the side in place of choices, closing the menu once it is done. */
  panel?: (close: () => void) => ReactNode
  /** The key that does the same on the page. */
  shortcut?: string
  run?: () => void
}

/**
 * An artifact's menu, the same on its card, in the viewer and in the pane: the copies, renaming,
 * the history and its session, then Delete; in Recently deleted, Restore and Delete permanently.
 */
export function useEntries(target: MenuTarget, options: MenuOptions): Entry[] {
  const { t } = useTranslation('artifacts')
  const session = useSessionsStore((s) =>
    target.sessionId === NO_SESSION ? null : (s.byId[target.sessionId] ?? null),
  )
  // Deleting a published artifact asks first, so the link can be taken down with it.
  const asks = useArtifactPublished(target.id) ?? false
  // A PDF is printed by a desktop app, also for the web client it serves.
  const prints = useHostHas('thumbnails')
  const pinned = useIsPinned(target.id)
  // Its host is from before artifacts could be kept: what it lacks stays listed, with why.
  const olderHost = useOlderHost(target.id)
  const failed = (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' })
  const typed = target.type ?? null
  const { onOpen, onReload, onVersionHistory, historyOpen, onDeleted, onDownloadPng, onShare } =
    options

  const taken = { ...target, canvas: target.kind === 'canvas' }
  const formats = useArtifactFormats(
    target.deletedAt === null
      ? { ...taken, type: typed ?? (target.kind === 'web' ? 'page' : null) }
      : null,
  )

  if (target.deletedAt !== null) {
    return [
      {
        key: 'restore',
        label: t('menu.restore'),
        icon: RotateLeft01Icon,
        run: () => void restoreArtifact(target.id).catch(failed),
      },
      {
        key: 'erase',
        label: t('menu.erase'),
        icon: Delete02Icon,
        danger: true,
        divider: true,
        run: () =>
          askArtifactDialog({
            kind: 'erase',
            id: target.id,
            title: target.title,
            versions: target.versions,
            published: asks,
          }),
      },
    ]
  }

  const noFolder = target.files > 1 && !canSaveFolders()
  const exports: Entry[] = typed
    ? EXPORT_FORMATS[typed]
        .filter((format) => format !== 'pdf' || prints)
        .map((format) => {
          // Markdown with pictures is saved as a folder.
          const blocked = format === 'md' && noFolder
          return {
            key: `export-${format}`,
            label: t(`menu.exportAs.${format}`),
            note: blocked ? t('menu.exportNoFolders') : undefined,
            icon: Download04Icon,
            disabled: blocked,
            run: () =>
              exportWith(target.title, async () =>
                window.kettu.artifacts.exportAs(
                  artifactRefOf(target.id),
                  await savedVersion(taken),
                  format,
                  typed === 'diagram' || format === 'csv' ? target.sheet : undefined,
                ),
              ),
          }
        })
    : [
        {
          key: 'export',
          label: t('menu.export'),
          note: noFolder ? t('menu.exportNoFolders') : undefined,
          icon: Download04Icon,
          disabled: noFolder,
          run: () =>
            exportWith(target.title, async () =>
              window.kettu.artifacts.export(artifactRefOf(target.id), await savedVersion(taken)),
            ),
        },
      ]
  for (const format of formats) {
    exports.push({
      key: `export-${format.key}`,
      label: format.label,
      note: format.plugin.title,
      icon: format.icon,
      run: format.open,
    })
  }
  const office = target.officeFile ?? null
  if (office) {
    const blocked = saveBackBlocked(office)
    exports.push(
      {
        key: 'save-back',
        label: t('saveBack.menu', { file: basename(office.path) }),
        icon: FolderExportIcon,
        divider: true,
        disabled: blocked !== undefined,
        note: blocked,
        run: () =>
          takeVersion(
            taken,
            (version) => saveBack(target.id, version, office, office.sync),
            failed,
          ),
      },
      {
        key: 'save-back-sync',
        label: t('saveBack.sync'),
        icon: RefreshIcon,
        checked: office.sync,
        disabled: blocked !== undefined,
        note:
          !office.sync && office.stopped === 'changed' ? t('saveBack.stoppedChanged') : undefined,
        run: () =>
          office.sync
            ? stopSaveBackSync(target.id, office)
            : takeVersion(taken, (version) => saveBack(target.id, version, office, true), failed),
      },
    )
  }
  const entries: Entry[] = []
  if (options.onReference) {
    entries.push({
      key: 'reference',
      label: t('menu.reference'),
      icon: MessageAdd01Icon,
      run: options.onReference,
    })
  }
  if (onOpen) entries.push({ key: 'open', label: t('menu.open'), icon: ViewIcon, run: onOpen })
  if (onReload) {
    entries.push({ key: 'reload', label: t('viewer.reload'), icon: RefreshIcon, run: onReload })
  }
  // The web client shows it in a browser already; a type's viewer needs Kettu.
  if (!isWeb && !typed) {
    entries.push({
      key: 'browser',
      label: t('menu.openInBrowser'),
      icon: LinkSquare02Icon,
      run: () =>
        takeVersion(
          taken,
          (version) => window.kettu.artifacts.openExternal(artifactRefOf(target.id), version),
          failed,
        ),
    })
    entries.push({
      key: 'reveal',
      label: t('menu.showIn', { name: fileManagerName() }),
      icon: FolderOpenIcon,
      run: () =>
        takeVersion(
          taken,
          (version) => window.kettu.artifacts.reveal(artifactRefOf(target.id), version),
          failed,
        ),
    })
  }
  const update = olderHost !== null ? t('shelf.older', { host: olderHost }) : undefined
  entries.push(
    {
      key: 'pin',
      label: pinned ? t('menu.unpin') : t('menu.pin'),
      note: update,
      icon: pinned ? PinOffIcon : PinIcon,
      divider: true,
      shortcut: options.pinKey ? 'P' : undefined,
      disabled: update !== undefined,
      run: () => pinArtifacts([target.id], !pinned),
    },
    {
      key: 'folder',
      label: t('menu.moveToFolder'),
      icon: FolderTransferIcon,
      note: update,
      disabled: update !== undefined,
      panel:
        update === undefined
          ? (close) => createElement(FolderPicker, { ids: [target.id], onDone: close })
          : undefined,
    },
  )
  const kept = entries.length
  if (onShare) {
    entries.push({ key: 'share', label: t('menu.share'), icon: Share08Icon, run: onShare })
  }
  entries.push({
    key: 'copy-reference',
    label: t('menu.copyReference'),
    icon: Copy01Icon,
    run: () =>
      void copyText(referenceText(target, target.project, target.scratch)).then((copied) =>
        copied
          ? toast(t('menu.referenceCopied'))
          : toast(t('menu.referenceCopyFailed'), undefined, { tone: 'warning' }),
      ),
  })
  entries[kept]!.divider = true
  if (!options.exportsApart) {
    entries.push(
      exports.length > 1
        ? {
            key: 'export',
            label: t('menu.exportTo'),
            icon: Download04Icon,
            divider: true,
            submenu: exports,
          }
        : { ...exports[0]!, divider: true },
    )
    if (onDownloadPng && !typed) {
      entries.push({
        key: 'png',
        label: t('canvas.downloadPng'),
        icon: Image01Icon,
        run: onDownloadPng,
      })
    }
  }
  entries.push(
    {
      key: 'rename',
      divider: options.exportsApart,
      label: t('menu.rename'),
      icon: PencilEdit02Icon,
      run: () => askArtifactDialog({ kind: 'rename', id: target.id, title: target.title }),
    },
    {
      key: 'history',
      label: t('menu.versionHistory'),
      icon: Clock01Icon,
      checked: historyOpen,
      run: onVersionHistory,
    },
  )
  if (session && !options.inSession) {
    entries.push({
      key: 'session',
      label: t('menu.openSession'),
      icon: Message01Icon,
      run: () => openSessionWithArtifact(session.id, session.projectPath, target.id),
    })
  }
  entries.push({
    key: 'edit-new-session',
    label: t('menu.editInNewSession'),
    icon: MessageEdit01Icon,
    run: () => {
      const hostId = artifactHost(target.id)
      void editInNewSession(target.project, {
        id: target.id,
        title: target.title,
        kind: target.kind,
        ...(hostId ? { hostId } : {}),
      }).catch(failed)
    },
  })
  entries.push({
    key: 'delete',
    label: asks ? t('menu.deleteAsk') : t('menu.delete'),
    icon: Delete02Icon,
    danger: true,
    divider: true,
    run: () => {
      if (asks) {
        askArtifactDialog({ kind: 'delete', id: target.id, title: target.title, onDeleted })
        return
      }
      removeCard(target.id, () => deleteArtifact(target.id)).then(() => {
        deletedToast(target.id, target.title)
        onDeleted?.()
      }, failed)
    },
  })
  return entries
}

/** The menu as affectUI's menu items, for a Dropdown on a card or in a bar. */
export function useArtifactMenu(target: MenuTarget, options: MenuOptions): MenuItem[] {
  const toItem = (entry: Entry): MenuItem => ({
    label: entry.label,
    description: entry.note,
    icon: entry.icon,
    danger: entry.danger,
    divider: entry.divider,
    checked: entry.checked,
    submenu: entry.submenu?.map(toItem),
    panel: entry.panel,
    shortcut: entry.shortcut,
    // A blocked choice stays listed with its reason.
    disabled: entry.disabled,
    onSelect: entry.run,
  })
  return useEntries(target, options).map(toItem)
}
