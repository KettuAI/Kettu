// Saves a theme together with what the user adjusted as a theme package, a folder or a .zip, and
// offers to publish it once it is saved.

import { useState, type FormEvent } from 'react'
import { FolderOpenIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ThemePackageExportMetadata, ThemePackageExportResult } from '@shared/theme-tweaks'
import { BUILTIN_THEME_ID, themeField, themeSlug, type Theme } from '@shared/themes'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { toast } from '@renderer/components/ui/toast'
import { useReason } from '@renderer/features/settings/theme-reason'
import { bytes } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import {
  DialogPart,
  MarketDialog,
  MarketDialogBody,
  MarketDialogError,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { SwatchTile } from './market-tiles'
import { MarketButton } from './market-ui'
import { homeShort } from './model'
import type { PublishSource } from './publish-flow'
import { ValueField } from './value-field'

type ExportedThemeInfo = Extract<ThemePackageExportResult, { status: 'exported' }> & {
  themeName: string
  version: string | null
}

export function SaveThemeDialog({
  open,
  onOpenChange,
  themeId,
  baseTheme,
  onBeforeExport,
  onPublishExported,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  themeId: string
  baseTheme: Theme | null
  onBeforeExport?: () => Promise<boolean>
  onPublishExported?: (source: PublishSource) => void
}) {
  return (
    <MarketDialog open={open} onOpenChange={onOpenChange}>
      <SaveThemeForm
        themeId={themeId}
        baseTheme={baseTheme}
        onBeforeExport={onBeforeExport}
        onPublishExported={onPublishExported}
        onDone={() => onOpenChange(false)}
      />
    </MarketDialog>
  )
}

function defaultExportName(themeId: string, baseTheme: Theme | null): string {
  if (themeId === BUILTIN_THEME_ID || !baseTheme) return 'My Kettu Theme'
  return `${baseTheme.name} Custom`.slice(0, 64)
}

function SaveThemeForm({
  themeId,
  baseTheme,
  onBeforeExport,
  onPublishExported,
  onDone,
}: {
  themeId: string
  baseTheme: Theme | null
  onBeforeExport?: () => Promise<boolean>
  onPublishExported?: (source: PublishSource) => void
  onDone: () => void
}) {
  const { t } = useTranslation(['marketplace', 'settings'])
  const reason = useReason()

  const [name, setName] = useState(() => defaultExportName(themeId, baseTheme))
  const [author, setAuthor] = useState(() => baseTheme?.author ?? '')
  const [version, setVersion] = useState(() => baseTheme?.version ?? '1.0.0')
  const [license, setLicense] = useState(() => baseTheme?.license ?? 'MIT')
  const [description, setDescription] = useState(() => baseTheme?.description ?? '')
  const [format, setFormat] = useState<'folder' | 'zip'>(isWeb ? 'zip' : 'folder')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [exported, setExported] = useState<ExportedThemeInfo | null>(null)

  const trimmedName = name.trim()
  const nameValid = themeField('name', trimmedName) !== null
  const nameReserved = nameValid && themeSlug(trimmedName) === BUILTIN_THEME_ID
  const versionValid = version.trim() === '' || themeField('version', version.trim()) !== null
  const canSubmit = nameValid && !nameReserved && versionValid && !busy

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!canSubmit) return
    setBusy(true)
    setError(null)
    try {
      if (onBeforeExport) {
        const flushed = await onBeforeExport()
        if (!flushed) {
          setBusy(false)
          return
        }
      }
      const metadata: ThemePackageExportMetadata = {
        name: trimmedName,
        ...(author.trim() ? { author: author.trim() } : {}),
        ...(version.trim() ? { version: version.trim() } : {}),
        ...(license.trim() ? { license: license.trim() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
      }
      const result = await window.kettu.themes.exportPackage({
        id: themeId,
        format: isWeb ? 'zip' : format,
        metadata,
      })
      if (result.status === 'cancelled') return
      if (result.status === 'failed') {
        setError(reason(result.error))
        return
      }
      toast(
        t('themes.tweaks.saveDialog.exportedToast', {
          name: result.fileName,
          count: result.fileCount,
        }),
        undefined,
        { tone: 'success' },
      )
      setExported({
        ...result,
        themeName: trimmedName,
        version: version.trim() || null,
      })
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const tile = <SwatchTile light={baseTheme?.light?.colors} dark={baseTheme?.dark?.colors} />
  if (exported) {
    const publishSource: PublishSource | null = exported.path
      ? { kind: 'folder', path: exported.path, draftId: null }
      : exported.zipBase64
        ? { kind: 'zip', fileName: exported.fileName, dataBase64: exported.zipBase64 }
        : null
    return (
      <>
        <MarketDialogHead
          tile={tile}
          title={t('themes.tweaks.saveDialog.doneTitle')}
          line={[exported.themeName, exported.version].filter(Boolean).join(' · ')}
        />
        <MarketDialogBody>
          <p data-selectable="">
            {[
              exported.path ? homeShort(exported.path) : exported.fileName,
              t('themes.tweaks.saveDialog.doneFiles', { count: exported.fileCount }),
              exported.bytes ? bytes(exported.bytes) : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </MarketDialogBody>
        <MarketDialogFoot
          start={
            !isWeb &&
            exported.path && (
              <MarketButton
                look="quiet"
                onClick={() => void window.kettu.shell.showItem(exported.path!)}
              >
                <Icon icon={FolderOpenIcon} size={14} />
                {t('settings:agents.showIn', { name: fileManagerName() })}
              </MarketButton>
            )
          }
        >
          <MarketButton onClick={onDone}>{t('market.do.done')}</MarketButton>
          {onPublishExported && publishSource && (
            <MarketButton
              look="main"
              deed="new"
              onClick={() => {
                onDone()
                onPublishExported(publishSource)
              }}
            >
              {t('themes.home.publishToMarket')}
            </MarketButton>
          )}
        </MarketDialogFoot>
      </>
    )
  }

  const words = 'themes.tweaks.saveDialog' as const
  return (
    <form onSubmit={(event) => void submit(event)}>
      <MarketDialogHead tile={tile} title={t(`${words}.title`)} line={baseTheme?.name ?? 'Kettu'} />
      <MarketDialogBody>
        <ValueField
          label={t(`${words}.nameLabel`)}
          autoFocus
          maxLength={64}
          value={name}
          error={
            nameReserved
              ? t('settings:appearance.theme.errors.reserved-name')
              : !nameValid && trimmedName.length > 0
                ? t(`${words}.nameInvalid`)
                : undefined
          }
          onChange={(event) => setName(event.target.value)}
        />
        <ValueField
          label={t(`${words}.descriptionLabel`)}
          optional
          maxLength={280}
          placeholder={t(`${words}.descriptionPlaceholder`)}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
        />
        <div className="mkt-three">
          <ValueField
            label={t(`${words}.authorLabel`)}
            maxLength={100}
            placeholder={t(`${words}.authorPlaceholder`)}
            value={author}
            onChange={(event) => setAuthor(event.target.value)}
          />
          <ValueField
            label={t(`${words}.versionLabel`)}
            maxLength={32}
            placeholder="1.0.0"
            value={version}
            error={versionValid ? undefined : t(`${words}.versionInvalid`)}
            onChange={(event) => setVersion(event.target.value)}
          />
          <ValueField
            label={t(`${words}.licenseLabel`)}
            maxLength={64}
            placeholder="MIT"
            value={license}
            onChange={(event) => setLicense(event.target.value)}
          />
        </div>
        {!isWeb && (
          <DialogPart label={t(`${words}.formatLabel`)}>
            <SegmentedControl
              variant="tray"
              size="sm"
              aria-label={t(`${words}.formatLabel`)}
              value={format}
              onChange={setFormat}
              options={[
                { value: 'folder', label: t(`${words}.formatFolder`) },
                { value: 'zip', label: t(`${words}.formatZip`) },
              ]}
            />
          </DialogPart>
        )}
        <MarketDialogError>{error}</MarketDialogError>
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton onClick={onDone}>{t('market.do.cancel')}</MarketButton>
        <MarketButton look="main" deed="new" type="submit" busy={busy} disabled={!canSubmit}>
          {t(`${words}.submit`)}
        </MarketButton>
      </MarketDialogFoot>
    </form>
  )
}
