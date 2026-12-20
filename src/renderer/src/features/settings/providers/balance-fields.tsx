// Shared balance query fields for AddProviderDialog (Advanced) and EditEndpointsDialog.
// Strictly reuses existing SettingsField, SettingSelect, DIALOG_MONO_FIELD, and .kmp-row2 layout.

import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import {
  PROVIDER_MAX_BALANCE_SCALE,
  deriveBalanceEndpointUrl,
  deriveQuotaEndpointUrl,
  parseBalanceJsonPath,
  type ProviderEndpoints,
} from '@shared/providers'
import { SettingSelect } from '../controls'
import { DIALOG_MONO_FIELD, SettingsField } from '../settings-dialog'
import {
  emptyBalanceSpecDraft,
  isValidBalanceHttpUrl,
  type BalanceSpecDraft,
  type QuotaSpecDraft,
} from './helpers'

const KNOWN_CUSTOM_READERS = new Set(['auto', 'sub2api', 'new-api', 'custom'])
const COMMON_CURRENCIES = [
  { value: 'USD', label: 'USD ($)' },
  { value: 'CNY', label: 'CNY (¥)' },
  { value: 'EUR', label: 'EUR (€)' },
  { value: 'GBP', label: 'GBP (£)' },
] as const

export function BalanceSpecFields({
  draft,
  endpoints,
  baseUrl,
  presetReader,
  onChange,
}: {
  draft: BalanceSpecDraft
  endpoints: ProviderEndpoints
  baseUrl?: string
  /** Built-in official reader id when editing or adding a preset that provides one (e.g. `deepseek`). */
  presetReader?: string | null
  onChange: (next: BalanceSpecDraft) => void
}) {
  const { t } = useTranslation('settings')
  const urlFieldId = useId()
  const pathFieldId = useId()
  const scaleFieldId = useId()

  const builtInReader =
    presetReader && !KNOWN_CUSTOM_READERS.has(presetReader)
      ? presetReader
      : draft.reader && !KNOWN_CUSTOM_READERS.has(draft.reader)
        ? draft.reader
        : null

  const readerOptions = [
    { value: '', label: t('providers.add.balanceReaderNone') },
    { value: 'auto', label: t('providers.add.balanceReaderAuto') },
    ...(builtInReader
      ? [{ value: builtInReader, label: t('providers.add.balanceReaderPreset') }]
      : []),
    { value: 'sub2api', label: 'Sub2API (/v1/usage)' },
    { value: 'new-api', label: 'New-API / One-API' },
    { value: 'custom', label: t('providers.add.balanceReaderCustom') },
  ]

  const currencyOptions = [
    { value: '', label: t('providers.add.balanceCurrencyAuto') },
    ...COMMON_CURRENCIES,
    ...(draft.currency && !COMMON_CURRENCIES.some((c) => c.value === draft.currency)
      ? [{ value: draft.currency, label: draft.currency }]
      : []),
  ]

  const derivedUrl = draft.reader
    ? deriveBalanceEndpointUrl(draft.reader, endpoints, baseUrl)
    : null
  const isCustom = draft.reader === 'custom'
  const urlTrimmed = draft.url.trim()
  const urlInvalid =
    (isCustom && !urlTrimmed) || (urlTrimmed !== '' && !isValidBalanceHttpUrl(urlTrimmed))
  const pathInvalid = isCustom && !parseBalanceJsonPath(draft.jsonPath)
  const scaleTrimmed = draft.scale.trim()
  const scaleNum = Number(scaleTrimmed)
  const scaleInvalid =
    scaleTrimmed !== '' &&
    (!Number.isFinite(scaleNum) || scaleNum <= 0 || scaleNum > PROVIDER_MAX_BALANCE_SCALE)

  if (!draft.reader || draft.reader === 'auto') {
    return (
      <SettingsField label={t('providers.add.balanceLabel')}>
        <SettingSelect
          label={t('providers.add.balanceLabel')}
          value={draft.reader}
          fullWidth
          options={readerOptions}
          onChange={(next) =>
            onChange({
              ...emptyBalanceSpecDraft(),
              reader: next,
            })
          }
        />
      </SettingsField>
    )
  }

  return (
    <>
      <div className="kmp-row2">
        <SettingsField label={t('providers.add.balanceLabel')}>
          <SettingSelect
            label={t('providers.add.balanceLabel')}
            value={draft.reader}
            fullWidth
            options={readerOptions}
            onChange={(next) =>
              onChange({
                ...draft,
                reader: next,
                url: next === draft.reader ? draft.url : '',
                jsonPath: next === 'custom' ? draft.jsonPath : '',
                scale: next === 'custom' ? draft.scale : '',
              })
            }
          />
        </SettingsField>
        <SettingsField label={t('providers.dialogs.currencyLabel')}>
          <SettingSelect
            label={t('providers.dialogs.currencyLabel')}
            value={draft.currency}
            fullWidth
            options={currencyOptions}
            onChange={(next) => onChange({ ...draft, currency: next })}
          />
        </SettingsField>
      </div>

      <SettingsField
        label={t('providers.add.balanceUrlLabel')}
        hint={!isCustom ? t('providers.add.balanceUrlAutoHint') : undefined}
        htmlFor={urlFieldId}
      >
        <input
          id={urlFieldId}
          type="url"
          spellCheck={false}
          className={DIALOG_MONO_FIELD}
          value={draft.url}
          aria-invalid={urlInvalid || undefined}
          placeholder={derivedUrl ?? t('providers.add.balanceUrlPlaceholder')}
          onChange={(e) => onChange({ ...draft, url: e.target.value })}
        />
      </SettingsField>

      {isCustom && (
        <div className="kmp-row2">
          <SettingsField label={t('providers.add.balancePathLabel')} htmlFor={pathFieldId}>
            <input
              id={pathFieldId}
              type="text"
              spellCheck={false}
              className={DIALOG_MONO_FIELD}
              value={draft.jsonPath}
              aria-invalid={pathInvalid || undefined}
              placeholder={t('providers.add.balancePathPlaceholder')}
              onChange={(e) => onChange({ ...draft, jsonPath: e.target.value })}
            />
          </SettingsField>
          <SettingsField label={t('providers.add.balanceScaleLabel')} htmlFor={scaleFieldId}>
            <input
              id={scaleFieldId}
              type="number"
              min="0"
              step="any"
              className={DIALOG_MONO_FIELD}
              value={draft.scale}
              aria-invalid={scaleInvalid || undefined}
              placeholder="1"
              onChange={(e) => onChange({ ...draft, scale: e.target.value })}
            />
          </SettingsField>
        </div>
      )}
    </>
  )
}

/** Open HTTP plan-quota endpoint configuration (also enabled for explicit local/loopback gateways). */
export function QuotaSpecFields({
  draft,
  endpoints,
  baseUrl,
  onChange,
}: {
  draft: QuotaSpecDraft
  endpoints: ProviderEndpoints
  baseUrl?: string
  onChange: (next: QuotaSpecDraft) => void
}) {
  const { t } = useTranslation('settings')
  const urlFieldId = useId()
  const derivedUrl = deriveQuotaEndpointUrl(endpoints, baseUrl)
  const isCustom = draft.mode === 'kettu-v1'
  const urlTrimmed = draft.url.trim()
  const urlInvalid =
    (isCustom && !urlTrimmed) || (urlTrimmed !== '' && !isValidBalanceHttpUrl(urlTrimmed))

  return (
    <>
      <SettingsField
        label={t('providers.add.quotaLabel')}
        hint={
          draft.mode === 'auto' && derivedUrl
            ? t('providers.add.quotaAutoHint', { url: derivedUrl })
            : t('providers.add.quotaHint')
        }
      >
        <SettingSelect
          label={t('providers.add.quotaLabel')}
          value={draft.mode}
          fullWidth
          options={[
            { value: '', label: t('providers.add.quotaModeOff') },
            { value: 'auto', label: t('providers.add.quotaModeAuto') },
            { value: 'kettu-v1', label: t('providers.add.quotaModeCustom') },
          ]}
          onChange={(next) =>
            onChange({
              mode: next as QuotaSpecDraft['mode'],
              url: next === 'kettu-v1' ? draft.url : '',
            })
          }
        />
      </SettingsField>

      {isCustom && (
        <SettingsField
          label={t('providers.add.quotaUrlLabel')}
          hint={t('providers.add.quotaUrlHint')}
          htmlFor={urlFieldId}
        >
          <input
            id={urlFieldId}
            type="url"
            spellCheck={false}
            className={DIALOG_MONO_FIELD}
            value={draft.url}
            aria-invalid={urlInvalid || undefined}
            placeholder={derivedUrl ?? t('providers.add.quotaUrlPlaceholder')}
            onChange={(e) => onChange({ ...draft, url: e.target.value })}
          />
        </SettingsField>
      )}
    </>
  )
}
