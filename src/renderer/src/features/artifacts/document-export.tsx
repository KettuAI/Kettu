// A document's Export button in the viewer's bar: Word, PDF or Markdown saved where the user
// chooses, or its Markdown copied.

import {
  Copy01Icon,
  Doc01Icon,
  Download04Icon,
  File02Icon,
  Pdf01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { CONTENT_ENTRIES, EXPORT_FORMATS, type ArtifactExportFormat } from '@shared/artifact-types'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import { toast } from '@renderer/components/ui/toast'
import { artifactRefOf, errorMessage, host } from '@renderer/lib/host'
import { useHostHas } from '@renderer/lib/host-features'
import { canSaveFolders, exportWith } from './menu-entries'

const FORMATS = {
  docx: { label: 'word', icon: Doc01Icon },
  pdf: { label: 'pdf', icon: Pdf01Icon },
  md: { label: 'markdown', icon: File02Icon },
} as const

export function DocumentExport({
  id,
  title,
  version,
  files,
}: {
  id: string
  title: string
  version: number
  /** The version's files: Markdown with pictures is saved as a folder. */
  files: number
}) {
  const { t } = useTranslation('artifacts')
  // A PDF is printed by a desktop app, also for the web client it serves.
  const prints = useHostHas('thumbnails')
  const formats = (['docx', 'pdf', 'md'] as const).filter(
    (format: ArtifactExportFormat) =>
      (EXPORT_FORMATS.document as readonly string[]).includes(format) &&
      (format !== 'pdf' || prints),
  )
  const noFolder = files > 1 && !canSaveFolders()
  const items: MenuItem[] = [
    ...formats.map((format) => ({
      label: t(`doc.export.${FORMATS[format].label}`),
      logo: (
        <span className="ads-export__tile" data-format={format}>
          <Icon icon={FORMATS[format].icon} size={15} />
        </span>
      ),
      description: format === 'md' && noFolder ? t('menu.exportNoFolders') : undefined,
      shortcut:
        format === 'md' && noFolder
          ? undefined
          : format === 'md' && files > 1
            ? t('doc.export.withPictures')
            : `.${format}`,
      disabled: format === 'md' && noFolder,
      onSelect: () =>
        exportWith(title, () =>
          window.kettu.artifacts.exportAs(artifactRefOf(id), version, format),
        ),
    })),
    {
      label: t('doc.export.copy'),
      icon: Copy01Icon,
      divider: true,
      onSelect: () =>
        void host('artifacts.file', { id, version, path: CONTENT_ENTRIES.document })
          .then(({ bytes }) => navigator.clipboard.writeText(new TextDecoder().decode(bytes)))
          .then(
            () => toast(t('doc.export.copied')),
            (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }),
          ),
    },
  ]
  return (
    <Dropdown
      align="end"
      className="ads-export"
      items={items}
      title={t('doc.export.title')}
      trigger={({ open, toggle }) => (
        <Button size="compact" aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
          <Icon icon={Download04Icon} size={15} />
          {t('doc.export.button')}
        </Button>
      )}
    />
  )
}
