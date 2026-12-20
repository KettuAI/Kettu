// "Save as theme" modal: exports the chosen theme merged with its active tweaks as a validated
// format 2 theme package (folder or .zip), then switches in-place to a completion state with a
// one-click "Publish to Marketplace →" handoff straight into Publish Wizard Step 2.

import { useId, useState, type FormEvent } from 'react'
import { FolderOpenIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ThemePackageExportMetadata, ThemePackageExportResult } from '@shared/theme-tweaks'
import { BUILTIN_THEME_ID, themeField, themeSlug, type Theme } from '@shared/themes'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { Textarea } from '@renderer/components/ui/textarea'
import { toast } from '@renderer/components/ui/toast'
import { SetButton } from '@renderer/features/settings/controls'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from '@renderer/features/settings/settings-dialog'
import { useReason } from '@renderer/features/settings/theme-reason'
import { bytes } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import { homeShort } from './model'
import type { PublishSource } from './publish-flow'

type ExportedThemeInfo = Extract<ThemePackageExportResult, { status: 'exported' }> & {
  themeName: string
  version: string | null
}

function themeSwatch(theme: Theme | null): { bg?: string; fg?: string } | undefined {
  const variant = theme?.dark ?? theme?.light
  if (!variant) return undefined
  const bg = variant.colors['bg-app'] ?? variant.colors['bg-surface']
  const fg = variant.colors['text-primary'] ?? variant.colors['primary-from']
  return bg || fg ? { ...(bg ? { bg } : {}), ...(fg ? { fg } : {}) } : undefined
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
    <Dialog open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent>
        {open && (
          <SaveThemeForm
            themeId={themeId}
            baseTheme={baseTheme}
            onBeforeExport={onBeforeExport}
            onPublishExported={onPublishExported}
            onDone={() => onOpenChange(false)}
          />
        )}
      </SettingsDialogContent>
    </Dialog>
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
  const { t } = useTranslation(['marketplace', 'settings', 'common'])
  const reason = useReason()
  const fieldId = useId()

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
        t('marketplace:themes.tweaks.saveDialog.exportedToast', {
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

  if (exported) {
    const swatch = themeSwatch(baseTheme)
    const publishSource: PublishSource | null = exported.path
      ? { kind: 'folder', path: exported.path, draftId: null }
      : exported.zipBase64
        ? { kind: 'zip', fileName: exported.fileName, dataBase64: exported.zipBase64 }
        : null
    const subParts = [
      exported.path ? homeShort(exported.path) : exported.fileName,
      t('marketplace:themes.tweaks.saveDialog.doneFiles', { count: exported.fileCount }),
      ...(typeof exported.bytes === 'number' && exported.bytes > 0 ? [bytes(exported.bytes)] : []),
    ]
    return (
      <>
        <SettingsDialogHeader title={t('marketplace:themes.tweaks.saveDialog.doneTitle')}>
          {t('marketplace:themes.tweaks.saveDialog.doneDescription')}
        </SettingsDialogHeader>
        <SettingsDialogBody>
          <div className="mx-save-done">
            <div className="mx-inspect-list">
              <div className="mx-inspect-row mx-inspect-row--static">
                <span
                  className="mx-inspect-swatch"
                  style={swatch ? { background: swatch.bg, color: swatch.fg } : undefined}
                  aria-hidden="true"
                >
                  Aa
                </span>
                <span className="mx-inspect-row__body">
                  <span className="mx-inspect-row__title">
                    <b>{exported.themeName}</b>
                    {exported.version && (
                      <span className="mx-tag mx-mono">v{exported.version}</span>
                    )}
                  </span>
                  <span className="mx-inspect-row__sub">{subParts.join(' · ')}</span>
                </span>
              </div>
            </div>
            {onPublishExported && publishSource && (
              <div className="mx-quiet-banner">
                <span>{t('marketplace:themes.tweaks.saveDialog.doneReadyNote')}</span>
              </div>
            )}
          </div>
        </SettingsDialogBody>
        <SettingsDialogFooter
          start={
            !isWeb && exported.path ? (
              <SetButton
                size="sm"
                variant="ghost"
                icon={<Icon icon={FolderOpenIcon} size={14} />}
                onClick={() => void window.kettu.shell.showItem(exported.path!)}
              >
                {t('settings:agents.showIn', { name: fileManagerName() })}
              </SetButton>
            ) : null
          }
        >
          <SetButton size="md" variant="secondary" onClick={onDone}>
            {t('marketplace:redesign.common.done')}
          </SetButton>
          {onPublishExported && publishSource && (
            <SetButton
              size="md"
              variant="primary"
              onClick={() => {
                onDone()
                onPublishExported(publishSource)
              }}
            >
              {t('marketplace:themes.tweaks.saveDialog.publishNow')}
            </SetButton>
          )}
        </SettingsDialogFooter>
      </>
    )
  }

  return (
    <form onSubmit={(event) => void submit(event)}>
      <SettingsDialogHeader title={t('marketplace:themes.tweaks.saveDialog.title')}>
        {t('marketplace:themes.tweaks.saveDialog.description')}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        <div className="mx-save-theme-fields">
          <SettingsField
            label={t('marketplace:themes.tweaks.saveDialog.nameLabel')}
            htmlFor={`${fieldId}-name`}
            hint={
              nameReserved
                ? t('settings:appearance.theme.errors.reserved-name')
                : !nameValid && trimmedName.length > 0
                  ? t('marketplace:themes.tweaks.saveDialog.nameInvalid')
                  : undefined
            }
          >
            <Input
              id={`${fieldId}-name`}
              autoFocus
              maxLength={64}
              value={name}
              aria-invalid={nameReserved || (!nameValid && trimmedName.length > 0) || undefined}
              onChange={(event) => setName(event.target.value)}
            />
          </SettingsField>

          <div className="mx-save-theme-row">
            <SettingsField
              label={t('marketplace:themes.tweaks.saveDialog.authorLabel')}
              htmlFor={`${fieldId}-author`}
            >
              <Input
                id={`${fieldId}-author`}
                maxLength={100}
                placeholder={t('marketplace:themes.tweaks.saveDialog.authorPlaceholder')}
                value={author}
                onChange={(event) => setAuthor(event.target.value)}
              />
            </SettingsField>
            <SettingsField
              label={t('marketplace:themes.tweaks.saveDialog.versionLabel')}
              htmlFor={`${fieldId}-version`}
              hint={
                !versionValid ? t('marketplace:themes.tweaks.saveDialog.versionInvalid') : undefined
              }
            >
              <Input
                id={`${fieldId}-version`}
                maxLength={32}
                placeholder="1.0.0"
                value={version}
                aria-invalid={!versionValid || undefined}
                onChange={(event) => setVersion(event.target.value)}
              />
            </SettingsField>
          </div>

          <SettingsField
            label={t('marketplace:themes.tweaks.saveDialog.licenseLabel')}
            htmlFor={`${fieldId}-license`}
          >
            <Input
              id={`${fieldId}-license`}
              maxLength={64}
              placeholder="MIT"
              value={license}
              onChange={(event) => setLicense(event.target.value)}
            />
          </SettingsField>

          <SettingsField
            label={t('marketplace:themes.tweaks.saveDialog.descriptionLabel')}
            htmlFor={`${fieldId}-desc`}
          >
            <Textarea
              id={`${fieldId}-desc`}
              rows={2}
              maxLength={280}
              placeholder={t('marketplace:themes.tweaks.saveDialog.descriptionPlaceholder')}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </SettingsField>

          {!isWeb && (
            <SettingsField
              label={t('marketplace:themes.tweaks.saveDialog.formatLabel')}
              hint={t('marketplace:themes.tweaks.saveDialog.formatHint')}
            >
              <div
                className="mx-tweak-seg"
                role="radiogroup"
                aria-label={t('marketplace:themes.tweaks.saveDialog.formatLabel')}
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={format === 'folder'}
                  className="mx-tweak-seg__btn"
                  data-active={format === 'folder' || undefined}
                  onClick={() => setFormat('folder')}
                >
                  {t('marketplace:themes.tweaks.saveDialog.formatFolder')}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={format === 'zip'}
                  className="mx-tweak-seg__btn"
                  data-active={format === 'zip' || undefined}
                  onClick={() => setFormat('zip')}
                >
                  {t('marketplace:themes.tweaks.saveDialog.formatZip')}
                </button>
              </div>
            </SettingsField>
          )}

          {error && (
            <div className="mx-tweak-error" role="alert">
              {error}
            </div>
          )}
        </div>
      </SettingsDialogBody>
      <SettingsDialogFooter>
        <DialogClose render={<SetButton size="md" variant="ghost" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <SetButton size="md" variant="primary" type="submit" loading={busy} disabled={!canSubmit}>
          {t('marketplace:themes.tweaks.saveDialog.submit')}
        </SetButton>
      </SettingsDialogFooter>
    </form>
  )
}
