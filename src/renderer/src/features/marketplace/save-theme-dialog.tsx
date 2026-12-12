// "Save as theme" modal: exports the chosen theme merged with its active tweaks as a validated
// format 2 theme package (folder or .zip), ready to share or publish to the Marketplace.

import { useId, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { ThemePackageExportMetadata } from '@shared/theme-tweaks'
import { BUILTIN_THEME_ID, themeField, themeSlug, type Theme } from '@shared/themes'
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
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'

export function SaveThemeDialog({
  open,
  onOpenChange,
  themeId,
  baseTheme,
  onBeforeExport,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  themeId: string
  baseTheme: Theme | null
  onBeforeExport?: () => Promise<boolean>
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent>
        {open && (
          <SaveThemeForm
            themeId={themeId}
            baseTheme={baseTheme}
            onBeforeExport={onBeforeExport}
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
  onDone,
}: {
  themeId: string
  baseTheme: Theme | null
  onBeforeExport?: () => Promise<boolean>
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
      onDone()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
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
