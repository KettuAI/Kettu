// 模型服务商详情页操作弹窗：同步模型、更换密钥、模型元数据、编辑连接（含本机反代鉴权与请求头）、删除确认。

import { useId, useMemo, useState, type FormEvent } from 'react'
import { Add01Icon, Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  PROVIDER_PROTOCOLS,
  isLocalEndpoints,
  rewritePresetEndpointsBaseUrl,
  sharedEndpointsBaseAddress,
  type ModelProvider,
  type ProviderAuthKind,
  type ProviderEndpoints,
  type ProviderProtocol,
  type ProviderUpdatePatch,
} from '@shared/providers'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Dialog } from '@renderer/components/ui/dialog'
import { errorMessage } from '@renderer/lib/host'
import { ControlError, DangerButton, SetButton, SettingSelect } from '../controls'
import {
  DIALOG_FIELD,
  DIALOG_MONO_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from '../settings-dialog'
import { BalanceSpecFields, QuotaSpecFields } from './balance-fields'
import {
  balanceSpecToDraft,
  draftToBalanceSpec,
  draftToQuotaSpec,
  endpointsProtocols,
  headersToRecord,
  isBalanceSpecDraftValid,
  isQuotaSpecDraftValid,
  quotaSpecToDraft,
  recordToHeaders,
  type BalanceSpecDraft,
  type QuotaSpecDraft,
} from './helpers'

export function UpdateKeyDialog({
  open,
  provider,
  onOpenChange,
  onSetKey,
  onClearKey,
}: {
  open: boolean
  provider: ModelProvider
  onOpenChange: (open: boolean) => void
  onSetKey: (apiKey: string) => Promise<void>
  onClearKey: () => Promise<void>
}) {
  const { t } = useTranslation(['settings', 'common'])
  const formId = useId()
  const inputId = useId()
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      setValue('')
      setError(null)
    }
    onOpenChange(next)
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!value.trim()) return
    setBusy(true)
    setError(null)
    try {
      await onSetKey(value.trim())
      handleOpenChange(false)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const clear = async () => {
    setBusy(true)
    setError(null)
    try {
      await onClearKey()
      handleOpenChange(false)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog protected surface="secret-entry" open={open} onOpenChange={handleOpenChange}>
      <SettingsDialogContent>
        <SettingsDialogHeader
          title={t(
            provider.key.set ? 'providers.dialogs.updateKeyTitle' : 'providers.dialogs.setKeyTitle',
            { name: provider.name },
          )}
        >
          {t('providers.dialogs.updateKeyDesc')}
        </SettingsDialogHeader>
        <form id={formId} onSubmit={(e) => void submit(e)}>
          <SettingsDialogBody>
            <SettingsField label={t('providers.add.apiKeyLabel')} htmlFor={inputId}>
              <input
                id={inputId}
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                autoFocus
                className={DIALOG_MONO_FIELD}
                value={value}
                placeholder={t('providers.add.apiKeyPlaceholder')}
                onChange={(e) => setValue(e.target.value)}
              />
            </SettingsField>
            <ControlError error={error} wrap />
          </SettingsDialogBody>
          <SettingsDialogFooter
            start={
              provider.key.set ? (
                <DangerButton busy={busy} onClick={() => void clear()}>
                  {t('providers.dialogs.clearKey')}
                </DangerButton>
              ) : undefined
            }
          >
            <SetButton onClick={() => handleOpenChange(false)} disabled={busy}>
              {t('common:actions.cancel')}
            </SetButton>
            <SetButton type="submit" variant="primary" loading={busy} disabled={!value.trim()}>
              {t('providers.dialogs.save')}
            </SetButton>
          </SettingsDialogFooter>
        </form>
      </SettingsDialogContent>
    </Dialog>
  )
}

function rowsToEndpoints(rows: { protocol: ProviderProtocol; url: string }[]): ProviderEndpoints {
  const endpoints: ProviderEndpoints = {}
  for (const row of rows) {
    if (row.url.trim()) endpoints[row.protocol] = row.url.trim()
  }
  return endpoints
}

export function EditEndpointsDialog({
  open,
  provider,
  presetBalanceReader,
  onOpenChange,
  onSave,
}: {
  open: boolean
  provider: ModelProvider
  presetBalanceReader?: string | null
  onOpenChange: (open: boolean) => void
  onSave: (patch: ProviderUpdatePatch) => Promise<void>
}) {
  const { t } = useTranslation(['settings', 'common'])
  const formId = useId()
  const nameField = useId()
  const baseAddressField = useId()
  const [name, setName] = useState(provider.name)
  const [rows, setRows] = useState<{ protocol: ProviderProtocol; url: string }[]>(() => {
    const protos = endpointsProtocols(provider.endpoints)
    return protos.length > 0
      ? protos.map((protocol) => ({ protocol, url: provider.endpoints[protocol] ?? '' }))
      : [{ protocol: 'chat', url: '' }]
  })
  const [baseAddress, setBaseAddress] = useState(
    () => sharedEndpointsBaseAddress(provider.endpoints) ?? '',
  )
  const [baseTemplate, setBaseTemplate] = useState<ProviderEndpoints | null>(() =>
    sharedEndpointsBaseAddress(provider.endpoints) ? { ...provider.endpoints } : null,
  )
  const [authKind, setAuthKind] = useState<ProviderAuthKind>(provider.authKind)
  const [headers, setHeaders] = useState<{ name: string; value: string }[]>(() =>
    recordToHeaders(provider.headers),
  )
  const [balanceDraft, setBalanceDraft] = useState<BalanceSpecDraft>(() =>
    balanceSpecToDraft(provider.balanceSpec),
  )
  const [quotaDraft, setQuotaDraft] = useState<QuotaSpecDraft>(() =>
    quotaSpecToDraft(provider.quotaSpec),
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const resetKey = `${open}:${provider.id}`
  const [seenKey, setSeenKey] = useState(resetKey)
  if (seenKey !== resetKey) {
    setSeenKey(resetKey)
    if (open) {
      setName(provider.name)
      const protos = endpointsProtocols(provider.endpoints)
      setRows(
        protos.length > 0
          ? protos.map((protocol) => ({ protocol, url: provider.endpoints[protocol] ?? '' }))
          : [{ protocol: 'chat', url: '' }],
      )
      const shared = sharedEndpointsBaseAddress(provider.endpoints)
      setBaseAddress(shared ?? '')
      setBaseTemplate(shared ? { ...provider.endpoints } : null)
      setAuthKind(provider.authKind)
      setHeaders(recordToHeaders(provider.headers))
      setBalanceDraft(balanceSpecToDraft(provider.balanceSpec))
      setQuotaDraft(quotaSpecToDraft(provider.quotaSpec))
      setError(null)
    }
  }

  const used = new Set(rows.map((r) => r.protocol))
  const nextProto = PROVIDER_PROTOCOLS.find((p) => !used.has(p))
  const showBaseAddress = rows.length > 1 && baseTemplate !== null
  const currentEndpoints = useMemo(() => rowsToEndpoints(rows), [rows])
  const isLocalTarget = isLocalEndpoints(currentEndpoints)
  const balanceValid = isLocalTarget || isBalanceSpecDraftValid(balanceDraft)
  const quotaValid = isQuotaSpecDraftValid(quotaDraft)
  const canSubmit =
    name.trim().length > 0 &&
    rows.some((row) => row.url.trim().length > 0) &&
    balanceValid &&
    quotaValid

  const syncBaseFromRows = (nextRows: { protocol: ProviderProtocol; url: string }[]) => {
    const nextEndpoints = rowsToEndpoints(nextRows)
    const shared = sharedEndpointsBaseAddress(nextEndpoints)
    setBaseAddress(shared ?? '')
    if (shared) setBaseTemplate(nextEndpoints)
  }

  const handleBaseAddressChange = (value: string) => {
    setBaseAddress(value)
    if (!baseTemplate) return
    const rewritten = rewritePresetEndpointsBaseUrl(baseTemplate, value)
    setRows((prev) =>
      prev.map((row) =>
        Object.prototype.hasOwnProperty.call(rewritten, row.protocol)
          ? { ...row, url: rewritten[row.protocol] ?? '' }
          : row,
      ),
    )
  }

  const protocolOptions = useMemo(
    () => [
      { value: 'anthropic' as const, label: t('providers.protocols.anthropic') },
      { value: 'chat' as const, label: t('providers.protocols.chat') },
      { value: 'responses' as const, label: t('providers.protocols.responses') },
      { value: 'gemini' as const, label: t('providers.protocols.gemini') },
    ],
    [t],
  )

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const endpoints = rowsToEndpoints(rows)
    if (!name.trim() || endpointsProtocols(endpoints).length === 0) return
    setBusy(true)
    setError(null)
    try {
      await onSave({
        name: name.trim(),
        endpoints,
        authKind,
        headers: headersToRecord(headers),
        balanceSpec: isLocalEndpoints(endpoints) ? null : draftToBalanceSpec(balanceDraft),
        quotaSpec: draftToQuotaSpec(quotaDraft),
      })
      onOpenChange(false)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent className="sm:max-w-135">
        <SettingsDialogHeader
          title={t('providers.dialogs.editEndpointsTitle', { name: provider.name })}
        >
          {t('providers.dialogs.editEndpointsDesc')}
        </SettingsDialogHeader>
        <form id={formId} onSubmit={(e) => void submit(e)}>
          <SettingsDialogBody>
            <SettingsField label={t('providers.add.nameLabel')} htmlFor={nameField}>
              <input
                id={nameField}
                className={DIALOG_FIELD}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </SettingsField>

            {showBaseAddress && (
              <SettingsField
                label={t('providers.dialogs.baseAddressLabel')}
                hint={t('providers.dialogs.baseAddressHint')}
                htmlFor={baseAddressField}
              >
                <input
                  id={baseAddressField}
                  className={DIALOG_MONO_FIELD}
                  value={baseAddress}
                  spellCheck={false}
                  placeholder={
                    sharedEndpointsBaseAddress(provider.endpoints) ?? 'http://127.0.0.1:8000'
                  }
                  onChange={(e) => handleBaseAddressChange(e.target.value)}
                />
              </SettingsField>
            )}

            <SettingsField
              label={t('providers.add.endpointsLabel')}
              hint={t('providers.add.endpointsHint')}
            >
              <div className="kmp-protos">
                {rows.map((row, idx) => (
                  <div key={row.protocol} className="kmp-proto">
                    <SettingSelect
                      label={t('providers.add.protocolLabel')}
                      value={row.protocol}
                      fullWidth
                      options={protocolOptions.map((opt) => ({
                        ...opt,
                        disabled: opt.value !== row.protocol && used.has(opt.value),
                      }))}
                      onChange={(next) => {
                        const nextRows = rows.map((item, i) =>
                          i === idx ? { ...item, protocol: next } : item,
                        )
                        setRows(nextRows)
                        syncBaseFromRows(nextRows)
                      }}
                    />
                    <input
                      className={DIALOG_MONO_FIELD}
                      value={row.url}
                      spellCheck={false}
                      onChange={(e) => {
                        const nextRows = rows.map((item, i) =>
                          i === idx ? { ...item, url: e.target.value } : item,
                        )
                        setRows(nextRows)
                        syncBaseFromRows(nextRows)
                      }}
                    />
                    <button
                      type="button"
                      className="ui-as-icon-btn"
                      aria-label={t('providers.add.removeEndpoint')}
                      disabled={rows.length <= 1}
                      onClick={() => {
                        const nextRows = rows.filter((_, i) => i !== idx)
                        setRows(nextRows)
                        syncBaseFromRows(nextRows)
                      }}
                    >
                      <Icon icon={Cancel01Icon} size={14} />
                    </button>
                  </div>
                ))}
                {nextProto && (
                  <button
                    type="button"
                    className="kmp-add"
                    onClick={() => {
                      const nextRows = [...rows, { protocol: nextProto, url: '' }]
                      setRows(nextRows)
                    }}
                  >
                    <Icon icon={Add01Icon} size={14} />
                    {t('providers.add.addEndpoint')}
                  </button>
                )}
              </div>
            </SettingsField>

            {/* 远程与本机反代均支持选择鉴权方式与自定义请求头。 */}
            <div className="kmp-row2">
              <SettingsField label={t('providers.add.authModeLabel')}>
                <SettingSelect
                  label={t('providers.add.authModeLabel')}
                  value={authKind}
                  fullWidth
                  options={[
                    { value: 'bearer', label: t('providers.add.authBearer') },
                    { value: 'x-api-key', label: t('providers.add.authXApiKey') },
                    { value: 'none', label: t('providers.add.authNone') },
                  ]}
                  onChange={setAuthKind}
                />
              </SettingsField>
              <SettingsField label={t('providers.add.extraHeadersLabel')}>
                <button
                  type="button"
                  className="kmp-add"
                  onClick={() => setHeaders((prev) => [...prev, { name: '', value: '' }])}
                >
                  <Icon icon={Add01Icon} size={14} />
                  {t('providers.add.addHeader')}
                </button>
              </SettingsField>
            </div>

            {headers.length > 0 && (
              <div className="kmp-headers">
                {headers.map((header, idx) => (
                  <div key={idx} className="kmp-header-row">
                    <input
                      className={DIALOG_MONO_FIELD}
                      value={header.name}
                      placeholder={t('providers.add.headerNamePlaceholder')}
                      onChange={(e) =>
                        setHeaders((prev) =>
                          prev.map((h, i) => (i === idx ? { ...h, name: e.target.value } : h)),
                        )
                      }
                    />
                    <input
                      className={DIALOG_MONO_FIELD}
                      value={header.value}
                      placeholder={t('providers.add.headerValuePlaceholder')}
                      onChange={(e) =>
                        setHeaders((prev) =>
                          prev.map((h, i) => (i === idx ? { ...h, value: e.target.value } : h)),
                        )
                      }
                    />
                    <button
                      type="button"
                      className="ui-as-icon-btn"
                      aria-label={t('providers.add.removeEndpoint')}
                      onClick={() => setHeaders((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      <Icon icon={Cancel01Icon} size={14} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {!isLocalTarget && (
              <BalanceSpecFields
                draft={balanceDraft}
                endpoints={currentEndpoints}
                presetReader={presetBalanceReader ?? null}
                onChange={setBalanceDraft}
              />
            )}

            <QuotaSpecFields
              draft={quotaDraft}
              endpoints={currentEndpoints}
              onChange={setQuotaDraft}
            />

            <ControlError error={error} wrap />
          </SettingsDialogBody>
          <SettingsDialogFooter>
            <SetButton onClick={() => onOpenChange(false)} disabled={busy}>
              {t('common:actions.cancel')}
            </SetButton>
            <SetButton type="submit" variant="primary" loading={busy} disabled={!canSubmit}>
              {t('providers.dialogs.save')}
            </SetButton>
          </SettingsDialogFooter>
        </form>
      </SettingsDialogContent>
    </Dialog>
  )
}

export function RemoveProviderConfirmDialog({
  provider,
  open,
  onOpenChange,
  onConfirm,
}: {
  provider: ModelProvider
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: () => Promise<void>
}) {
  const { t } = useTranslation(['settings', 'common'])
  const [busy, setBusy] = useState(false)

  const handleConfirm = async () => {
    setBusy(true)
    try {
      await onConfirm()
      onOpenChange(false)
    } finally {
      setBusy(false)
    }
  }

  return (
    <AlertDialog protected surface="confirm" open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t('providers.detail.remove.confirmTitle', { name: provider.name })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t('providers.detail.remove.description')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy}
            onClick={() => void handleConfirm()}
          >
            {t('providers.detail.remove.confirmAction')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
