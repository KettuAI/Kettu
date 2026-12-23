// The viewer bar's Export button: a type's own formats saved where the user chooses (and a
// document saved into its project or its Markdown copied), or a page's files and its image.

import type { IconSvgElement } from '@hugeicons/react'
import {
  Copy01Icon,
  Csv01Icon,
  Doc01Icon,
  Download04Icon,
  File02Icon,
  FolderExportIcon,
  FolderOpenIcon,
  Image01Icon,
  Pdf01Icon,
  PresentationBarChart01Icon,
  RefreshIcon,
  SourceCodeIcon,
  Svg01Icon,
  Unlink04Icon,
  Xls01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ArtifactOfficeFile } from '@shared/artifact-office-file'
import {
  CONTENT_ENTRIES,
  EXPORT_FORMATS,
  type ArtifactExportFormat,
  type ArtifactTypeName,
} from '@shared/artifact-types'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import { toast } from '@renderer/components/ui/toast'
import { useArtifactFormats } from '@renderer/features/slots/export-slot'
import { copyOrTell } from '@renderer/lib/clipboard'
import { basename } from '@renderer/lib/format'
import { artifactRefOf, errorMessage, host } from '@renderer/lib/host'
import { useHostHas, useHostHasRecord } from '@renderer/lib/host-features'
import { askArtifactDialog } from '@renderer/stores/artifacts'
import { savedVersion, takeVersion } from './saved-version'
import { canSaveFolders, exportWith } from './menu-entries'
import { saveBack, saveBackBlocked, stopSaveBackSync } from './save-back'
import { useShell } from './viewer-shell-context'

const FORMATS = {
  docx: { label: 'doc.export.word', icon: Doc01Icon },
  pptx: { label: 'export.powerpoint', icon: PresentationBarChart01Icon },
  xlsx: { label: 'export.excel', icon: Xls01Icon },
  csv: { label: 'export.csv', icon: Csv01Icon },
  pdf: { label: 'doc.export.pdf', icon: Pdf01Icon },
  md: { label: 'doc.export.markdown', icon: File02Icon },
  png: { label: 'export.png', icon: Image01Icon },
  svg: { label: 'export.svg', icon: Svg01Icon },
  mmd: { label: 'export.mermaid', icon: SourceCodeIcon },
} as const satisfies Record<ArtifactExportFormat, { label: string; icon: IconSvgElement }>

export function ArtifactExport({
  id,
  title,
  version,
  latest,
  files,
  type,
  canvas = false,
  project,
  projectFile,
  officeFile = null,
  sheet,
  size = 'md',
  onDownloadPng,
}: {
  id: string
  title: string
  version: number
  /** `version` is the latest, not an earlier one picked in the history. */
  latest: boolean
  /** The version's files: Markdown with pictures, or a page of several, is saved as a folder. */
  files: number
  /** The type it was made from; null for a page. */
  type: ArtifactTypeName | null
  /** The page is a canvas. */
  canvas?: boolean
  /** The project's folder a document may be saved into; null for one under No project. */
  project: string | null
  /** The file of the project the document is kept in sync with, relative to the project. */
  projectFile: string | null
  /** The Office file of the project it was opened from, which it saves back to. */
  officeFile?: ArtifactOfficeFile | null
  /** The workbook's sheet shown, from 0, which CSV writes, or the diagram's page. */
  sheet?: number
  /** `sm`: 24 px button for the side panel's context bar; `md`: 30 px for the main area. */
  size?: 'md' | 'sm'
  /** Saves a single page as an image, where a host can render it. */
  onDownloadPng?: () => void
}) {
  const { t } = useTranslation('artifacts')
  // Narrower than wide, the bar's tools drop their words.
  const labelled = useShell().tier === 'wide'
  // A PDF is printed by a desktop app, also for the web client it serves.
  const prints = useHostHas('thumbnails')
  const savesToProject = useHostHasRecord('projectFiles') === true
  const noFolder = files > 1 && !canSaveFolders()
  const tile = (format: string, icon: IconSvgElement) => (
    <span className="ads-export__tile" data-format={format}>
      <Icon icon={icon} size={15} />
    </span>
  )
  const taken = { id, version, canvas, latest }
  const failed = (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' })
  const added = useArtifactFormats({
    ...taken,
    title,
    type: type ?? (canvas ? null : 'page'),
    sheet,
  }).map((format): MenuItem => ({
    label: format.label,
    logo: tile('plugin', format.icon),
    description: format.plugin.title,
    onSelect: format.open,
  }))
  const items: MenuItem[] = []
  if (type) {
    for (const format of EXPORT_FORMATS[type]) {
      if (format === 'pdf' && !prints) continue
      const shape = FORMATS[format]
      const blocked = format === 'md' && noFolder
      items.push({
        label: t(shape.label),
        logo: tile(format, shape.icon),
        description: blocked ? t('menu.exportNoFolders') : undefined,
        shortcut: blocked
          ? undefined
          : format === 'md' && files > 1
            ? t('doc.export.withPictures')
            : `.${format}`,
        disabled: blocked,
        onSelect: () =>
          exportWith(title, async () =>
            window.kettu.artifacts.exportAs(
              artifactRefOf(id),
              await savedVersion(taken),
              format,
              type === 'diagram' || format === 'csv' ? sheet : undefined,
            ),
          ),
      })
    }
    items.push(...added)
    if (type === 'document' && project !== null && savesToProject) {
      const saveTo = (): void =>
        takeVersion(
          taken,
          (version) =>
            askArtifactDialog({
              kind: 'saveToProject',
              id,
              title,
              version,
              project,
              synced: projectFile,
            }),
          failed,
        )
      if (projectFile === null) {
        items.push({
          label: t('saveToProject.menu'),
          icon: FolderExportIcon,
          shortcut: basename(project),
          divider: true,
          onSelect: saveTo,
        })
      } else {
        items.push(
          {
            label: t('saveToProject.syncedTo', { path: projectFile }),
            icon: RefreshIcon,
            description: t('saveToProject.syncedDescription'),
            divider: true,
            onSelect: saveTo,
          },
          {
            label: t('saveToProject.stop'),
            icon: Unlink04Icon,
            onSelect: () =>
              void host('artifacts.stopSync', { id }).then(
                () => toast(t('saveToProject.stopped', { path: projectFile })),
                (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }),
              ),
          },
        )
      }
    }
    if (officeFile) {
      const file = basename(officeFile.path)
      const folder = officeFile.path.includes('/')
        ? officeFile.path.slice(0, officeFile.path.lastIndexOf('/') + 1)
        : project
          ? basename(project)
          : undefined
      const blocked = saveBackBlocked(officeFile)
      items.push(
        {
          label: t('saveBack.menu', { file }),
          icon: FolderExportIcon,
          shortcut: blocked === undefined ? folder : undefined,
          divider: true,
          disabled: blocked !== undefined,
          description: blocked,
          onSelect: () =>
            takeVersion(
              taken,
              (version) => saveBack(id, version, officeFile, officeFile.sync),
              failed,
            ),
        },
        {
          label: t('saveBack.sync'),
          icon: RefreshIcon,
          checked: officeFile.sync,
          disabled: blocked !== undefined,
          description:
            !officeFile.sync && officeFile.stopped === 'changed'
              ? t('saveBack.stoppedChanged')
              : undefined,
          onSelect: () =>
            officeFile.sync
              ? stopSaveBackSync(id, officeFile)
              : takeVersion(taken, (version) => saveBack(id, version, officeFile, true), failed),
        },
      )
    }
    if (type === 'document') {
      items.push({
        label: t('doc.export.copy'),
        icon: Copy01Icon,
        divider: !(project !== null && savesToProject),
        onSelect: () =>
          takeVersion(
            taken,
            async (version) => {
              const path = CONTENT_ENTRIES.document
              const { bytes } = await host('artifacts.file', { id, version, path })
              await copyOrTell(new TextDecoder().decode(bytes), () => toast(t('doc.export.copied')))
            },
            failed,
          ),
      })
    }
  } else {
    items.push({
      label: t('export.files'),
      logo: tile('files', FolderOpenIcon),
      description: noFolder ? t('menu.exportNoFolders') : undefined,
      shortcut: noFolder ? undefined : t('export.fileCount', { count: files }),
      disabled: noFolder,
      onSelect: () =>
        exportWith(title, async () =>
          window.kettu.artifacts.export(artifactRefOf(id), await savedVersion(taken)),
        ),
    })
    if (onDownloadPng) {
      items.push({
        label: t('canvas.downloadPng'),
        logo: tile('png', Image01Icon),
        shortcut: '.png',
        onSelect: onDownloadPng,
      })
    }
    items.push(...added)
  }
  if (items.length === 0) return null
  return (
    <Dropdown
      align="end"
      className="ads-export"
      items={items}
      title={t('doc.export.title')}
      trigger={({ open, toggle }) =>
        size === 'sm' ? (
          <button
            type="button"
            className="avs-ctx__btn avs-ctx__btn--primary"
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={labelled ? undefined : t('doc.export.button')}
            title={labelled ? undefined : t('doc.export.button')}
            onClick={toggle}
          >
            <Icon icon={Download04Icon} size={14} />
            {labelled && <span>{t('doc.export.button')}</span>}
          </button>
        ) : (
          <Button
            size="compact"
            className="avs-bar__export"
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={labelled ? undefined : t('doc.export.button')}
            title={labelled ? undefined : t('doc.export.button')}
            onClick={toggle}
          >
            <Icon icon={Download04Icon} size={15} />
            {labelled && t('doc.export.button')}
          </Button>
        )
      }
    />
  )
}
