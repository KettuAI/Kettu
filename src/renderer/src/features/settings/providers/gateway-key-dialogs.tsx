import { useId, useMemo, useState, type FormEvent } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import {
  GATEWAY_KEY_MIN_LENGTH,
  type GatewayKeyCreateInput,
  type GatewayKeyCreateResult,
  type GatewayKeyInfo,
  type GatewayKeyUpdatePatch,
} from '@shared/gateway'
import { providerProtocols, type ModelProvider, type ProviderProtocol } from '@shared/providers'
import { monthDay } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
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
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Dialog } from '@renderer/components/ui/dialog'
import { RadioGroup } from '@renderer/components/ui/radio-group'
import {
  CONFIRM,
  CommandLine,
  ControlError,
  DangerButton,
  Segmented,
  SetButton,
  SettingSelect,
} from '../controls'
import {
  Choice,
  DIALOG_FIELD,
  DIALOG_MONO_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from '../settings-dialog'
import { CodeSnippet } from './code-snippet'
import {
  buildUsageSnippet,
  computeExpiryTimestamp,
  currencySymbolPrefix,
  expiryDateInputValue,
  formatCurrencyAmount,
  formatExpiryOptionDate,
  formatNameList,
  inferCapCurrency,
  pickExampleModel,
  validateSelfKey,
  type ExpiryChoice,
} from './helpers'
import { ProviderMark } from './provider-mark'

function protocolShortLabel(
  protocol: ProviderProtocol,
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
): string {
  if (protocol === 'anthropic') return t('providers.protocols.anthropic')
  if (protocol === 'chat') return t('providers.protocols.chat')
  return t('providers.protocols.responses')
}

function providerScopeMeta(
  provider: ModelProvider,
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
): string {
  if (provider.isLocal) return t('providers.keys.dialog.providerLocalMeta')
  if (provider.balance && provider.balance.total !== null) {
    const upper = provider.balance.currency.toUpperCase()
    const currencyName =
      upper === 'CNY'
        ? t('providers.detail.usage.unitCny')
        : upper === 'USD'
          ? t('providers.detail.usage.unitUsd')
          : provider.balance.currency
    return t('providers.keys.dialog.providerBalanceMeta', {
      currency: currencyName,
      balance: formatCurrencyAmount(provider.balance.total, provider.balance.currency),
    })
  }
  const protos = providerProtocols(provider)
  if (protos.length === 1 && protos[0] === 'responses') {
    return t('providers.keys.dialog.providerResponsesOnlyMeta')
  }
  const labels = protos.map((p) => protocolShortLabel(p, t)).join(' · ')
  return t('providers.keys.dialog.providerNoBalanceMeta', { protocols: labels || '—' })
}

export function GatewayKeyFormDialog({
  open,
  editingKey,
  providers,
  onOpenChange,
  onCreate,
  onUpdate,
  onRequestRevoke,
}: {
  open: boolean
  editingKey: GatewayKeyInfo | null
  providers: readonly ModelProvider[]
  onOpenChange: (open: boolean) => void
  onCreate: (input: GatewayKeyCreateInput) => Promise<GatewayKeyCreateResult>
  onUpdate: (patch: GatewayKeyUpdatePatch) => Promise<GatewayKeyInfo>
  onRequestRevoke?: (key: GatewayKeyInfo) => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const formId = useId()
  const nameId = useId()
  const selfKeyId = useId()
  const capId = useId()
  const customDateId = useId()

  const isEdit = editingKey !== null
  const [name, setName] = useState(editingKey?.name ?? '')
  const [scopeMode, setScopeMode] = useState<'all' | 'some'>(
    editingKey && editingKey.providers !== null ? 'some' : 'all',
  )
  const [selectedIds, setSelectedIds] = useState<string[]>(() => {
    if (editingKey?.providers) return [...editingKey.providers]
    return providers[0] ? [providers[0].id] : []
  })
  const [keyMode, setKeyMode] = useState<'generated' | 'self'>('generated')
  const [rawKey, setRawKey] = useState('')
  const [capInput, setCapInput] = useState(
    editingKey?.monthlyCap ? String(editingKey.monthlyCap.amount) : '',
  )
  const [expiryChoice, setExpiryChoice] = useState<ExpiryChoice>(() => {
    if (!editingKey) return '90d'
    return editingKey.expiresAt === null ? 'never' : 'custom'
  })
  const [customDate, setCustomDate] = useState(() =>
    expiryDateInputValue(editingKey?.expiresAt ?? null),
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const resetKey = `${open ? '1' : '0'}:${editingKey?.id ?? 'new'}`
  const [seenReset, setSeenReset] = useState(resetKey)
  if (seenReset !== resetKey) {
    setSeenReset(resetKey)
    if (open) {
      setName(editingKey?.name ?? '')
      setScopeMode(editingKey && editingKey.providers !== null ? 'some' : 'all')
      setSelectedIds(
        editingKey?.providers ? [...editingKey.providers] : providers[0] ? [providers[0].id] : [],
      )
      setKeyMode('generated')
      setRawKey('')
      setCapInput(editingKey?.monthlyCap ? String(editingKey.monthlyCap.amount) : '')
      setExpiryChoice(!editingKey ? '90d' : editingKey.expiresAt === null ? 'never' : 'custom')
      setCustomDate(expiryDateInputValue(editingKey?.expiresAt ?? null))
      setError(null)
    }
  }

  const effectiveScopeIds = scopeMode === 'all' ? null : selectedIds
  const capCurrency = useMemo(
    () => editingKey?.monthlyCap?.currency ?? inferCapCurrency(effectiveScopeIds, providers),
    [editingKey, effectiveScopeIds, providers],
  )
  const capPrefix = currencySymbolPrefix(capCurrency)

  const now = useNow()
  const expiryOptions = useMemo(
    () => [
      { value: 'never' as const, label: t('providers.keys.dialog.expiryNever') },
      {
        value: '30d' as const,
        label: t('providers.keys.dialog.expiry30d', { date: formatExpiryOptionDate(30, now) }),
      },
      {
        value: '90d' as const,
        label: t('providers.keys.dialog.expiry90d', { date: formatExpiryOptionDate(90, now) }),
      },
      { value: 'custom' as const, label: t('providers.keys.dialog.expiryCustom') },
    ],
    [now, t],
  )

  const toggleProvider = (id: string, checked: boolean) => {
    setSelectedIds((prev) =>
      checked ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((item) => item !== id),
    )
  }

  const parsedCap = capInput.trim() === '' ? null : Number(capInput.trim())
  const capValid = parsedCap === null || (Number.isFinite(parsedCap) && parsedCap > 0)
  const selfKeyOk = isEdit || keyMode !== 'self' || validateSelfKey(rawKey)
  const scopeOk = scopeMode === 'all' || selectedIds.length > 0
  const dateOk = expiryChoice !== 'custom' || customDate.trim().length > 0
  const canSubmit = !busy && name.trim().length > 0 && scopeOk && selfKeyOk && capValid && dateOk

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!canSubmit) return
    setBusy(true)
    setError(null)
    try {
      const monthlyCap = parsedCap !== null ? { amount: parsedCap, currency: capCurrency } : null
      const expiresAt = computeExpiryTimestamp(expiryChoice, customDate)
      if (editingKey) {
        await onUpdate({
          id: editingKey.id,
          name: name.trim(),
          providers: effectiveScopeIds,
          monthlyCap,
          expiresAt,
        })
        onOpenChange(false)
      } else {
        await onCreate({
          name: name.trim(),
          providers: effectiveScopeIds,
          monthlyCap,
          expiresAt,
          secret: keyMode === 'self' ? rawKey.trim() : null,
        })
        onOpenChange(false)
      }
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
          title={t(isEdit ? 'providers.keys.dialog.editTitle' : 'providers.keys.dialog.newTitle')}
        >
          {t(
            isEdit
              ? 'providers.keys.dialog.editDescription'
              : 'providers.keys.dialog.newDescription',
          )}
        </SettingsDialogHeader>
        <form id={formId} onSubmit={(e) => void submit(e)}>
          <SettingsDialogBody>
            <SettingsField
              label={t('providers.keys.dialog.nameLabel')}
              htmlFor={nameId}
              hint={t('providers.keys.dialog.nameHint')}
            >
              <input
                id={nameId}
                className={DIALOG_FIELD}
                value={name}
                placeholder={t('providers.keys.dialog.namePlaceholder')}
                autoFocus
                onChange={(e) => setName(e.target.value)}
              />
            </SettingsField>

            <SettingsField label={t('providers.keys.dialog.providersLabel')}>
              <RadioGroup
                value={scopeMode}
                onValueChange={(next) => setScopeMode(next === 'some' ? 'some' : 'all')}
                className="kettu-sd__choices"
                aria-label={t('providers.keys.dialog.providersLabel')}
              >
                <Choice
                  value="all"
                  checked={scopeMode === 'all'}
                  title={t('providers.keys.dialog.allProvidersTitle')}
                  description={t('providers.keys.dialog.allProvidersDesc')}
                />
                <Choice
                  value="some"
                  checked={scopeMode === 'some'}
                  title={t('providers.keys.dialog.someProvidersTitle')}
                  description={t('providers.keys.dialog.someProvidersDesc')}
                  extra={
                    scopeMode === 'some' && providers.length > 0 ? (
                      <div className="kettu-sd__list kp-picks">
                        {providers.map((provider) => {
                          const checked = selectedIds.includes(provider.id)
                          return (
                            <label key={provider.id} className="kettu-sd__row kp-pick">
                              <Checkbox
                                checked={checked}
                                onCheckedChange={(next) =>
                                  toggleProvider(provider.id, next === true)
                                }
                              />
                              <ProviderMark
                                id={provider.icon || provider.presetId || provider.id}
                                isLocal={provider.isLocal}
                                size={18}
                                boxSize={22}
                              />
                              <span className="ui-sg-label">
                                <b>{provider.name}</b>
                                <small>{providerScopeMeta(provider, t)}</small>
                              </span>
                            </label>
                          )
                        })}
                      </div>
                    ) : undefined
                  }
                />
              </RadioGroup>
            </SettingsField>

            {!isEdit && (
              <SettingsField
                label={t('providers.keys.dialog.keyLabel')}
                hint={t('providers.keys.dialog.keyHint')}
              >
                <RadioGroup
                  value={keyMode}
                  onValueChange={(next) => setKeyMode(next === 'self' ? 'self' : 'generated')}
                  className="kettu-sd__choices"
                  aria-label={t('providers.keys.dialog.keyLabel')}
                >
                  <Choice
                    value="generated"
                    checked={keyMode === 'generated'}
                    title={t('providers.keys.dialog.autoTitle')}
                    description={t('providers.keys.dialog.autoDesc')}
                  />
                  <Choice
                    value="self"
                    checked={keyMode === 'self'}
                    title={t('providers.keys.dialog.selfTitle')}
                    description={t('providers.keys.dialog.selfDesc')}
                    extra={
                      keyMode === 'self' ? (
                        <div>
                          <input
                            id={selfKeyId}
                            type="password"
                            autoComplete="new-password"
                            spellCheck={false}
                            className={DIALOG_MONO_FIELD}
                            value={rawKey}
                            placeholder={t('providers.keys.dialog.selfPlaceholder')}
                            aria-invalid={rawKey.length > 0 && !selfKeyOk}
                            onChange={(e) => setRawKey(e.target.value)}
                          />
                          {rawKey.length > 0 && !selfKeyOk && (
                            <span className="kettu-sd__hint kp-warn">
                              {t('providers.keys.dialog.selfTooShort', {
                                min: GATEWAY_KEY_MIN_LENGTH,
                              })}
                            </span>
                          )}
                        </div>
                      ) : undefined
                    }
                  />
                </RadioGroup>
              </SettingsField>
            )}

            <div className="kp-row2">
              <SettingsField
                label={t('providers.keys.dialog.capLabel')}
                htmlFor={capId}
                hint={t('providers.keys.dialog.capHint')}
              >
                <div className="kp-cap-box">
                  <span className="kp-cap-prefix" aria-hidden>
                    {capPrefix}
                  </span>
                  <input
                    id={capId}
                    type="number"
                    min="0"
                    step="any"
                    className={DIALOG_MONO_FIELD}
                    value={capInput}
                    placeholder={t('providers.keys.dialog.capPlaceholder')}
                    aria-invalid={!capValid}
                    onChange={(e) => setCapInput(e.target.value)}
                  />
                </div>
              </SettingsField>

              <SettingsField
                label={t('providers.keys.dialog.expiryLabel')}
                hint={t('providers.keys.dialog.expiryHint')}
              >
                <SettingSelect
                  label={t('providers.keys.dialog.expiryLabel')}
                  value={expiryChoice}
                  options={expiryOptions}
                  fullWidth
                  onChange={setExpiryChoice}
                />
                {expiryChoice === 'custom' && (
                  <input
                    id={customDateId}
                    type="date"
                    className={DIALOG_MONO_FIELD}
                    value={customDate}
                    onChange={(e) => setCustomDate(e.target.value)}
                  />
                )}
              </SettingsField>
            </div>

            <ControlError error={error} wrap />
          </SettingsDialogBody>

          <SettingsDialogFooter
            start={
              isEdit && editingKey && onRequestRevoke ? (
                <DangerButton
                  onClick={() => {
                    onOpenChange(false)
                    onRequestRevoke(editingKey)
                  }}
                >
                  {t('providers.keys.dialog.revokeAction')}
                </DangerButton>
              ) : !isEdit ? (
                <span role="status" className="kettu-sd__status">
                  {t(
                    keyMode === 'self'
                      ? 'providers.keys.dialog.statusSelf'
                      : 'providers.keys.dialog.statusAuto',
                  )}
                </span>
              ) : undefined
            }
          >
            <SetButton onClick={() => onOpenChange(false)} disabled={busy}>
              {t('common:actions.cancel')}
            </SetButton>
            <SetButton type="submit" variant="primary" loading={busy} disabled={!canSubmit}>
              {t(isEdit ? 'providers.keys.dialog.save' : 'providers.keys.dialog.create')}
            </SetButton>
          </SettingsDialogFooter>
        </form>
      </SettingsDialogContent>
    </Dialog>
  )
}

export function GatewayKeyCreatedDialog({
  created,
  gatewayAddress,
  providers,
  onClose,
}: {
  created: GatewayKeyCreateResult | null
  gatewayAddress: string
  providers: readonly ModelProvider[]
  onClose: () => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const [snippetTab, setSnippetTab] = useState<'anthropic' | 'openai'>('anthropic')

  const key = created?.key ?? null
  const secret = created?.secret ?? ''
  const gatewayUrl = gatewayAddress.startsWith('http') ? gatewayAddress : `http://${gatewayAddress}`

  const example = useMemo(
    () => pickExampleModel(key?.providers ?? null, providers),
    [key, providers],
  )
  const qualifiedModel = `${example.providerId}/${example.modelId}`

  const scopeSummary = useMemo(() => {
    if (!key) return ''
    const parts: string[] = []
    if (key.providers === null) {
      parts.push(t('providers.keys.scopeAll'))
    } else {
      const names = key.providers.map((id) => providers.find((p) => p.id === id)?.name ?? id)
      parts.push(formatNameList(names))
    }
    if (key.monthlyCap) {
      parts.push(
        t('providers.keys.capOnly', {
          cap: formatCurrencyAmount(key.monthlyCap.amount, key.monthlyCap.currency),
        }),
      )
    }
    if (key.expiresAt !== null) {
      parts.push(t('providers.keys.created.expiresOn', { date: monthDay(key.expiresAt) }))
    }
    return parts.join(' · ')
  }, [key, providers, t])

  const snippetLines = useMemo(
    () =>
      buildUsageSnippet(snippetTab, {
        gatewayUrl,
        secret,
        qualifiedModel,
        comment: t(
          snippetTab === 'anthropic'
            ? 'providers.keys.created.snippetAnthropicComment'
            : 'providers.keys.created.snippetOpenAiComment',
        ),
      }),
    [snippetTab, gatewayUrl, secret, qualifiedModel, t],
  )

  return (
    <Dialog open={created !== null} onOpenChange={(next) => !next && onClose()}>
      <SettingsDialogContent className="sm:max-w-135">
        <SettingsDialogHeader title={t('providers.keys.created.title')}>
          {t('providers.keys.created.description')}
        </SettingsDialogHeader>
        <SettingsDialogBody>
          {key && (
            <>
              <SettingsField label={t('providers.keys.created.keyField', { name: key.name })}>
                <CommandLine command={secret} label={t('common:actions.copy')} />
              </SettingsField>

              <dl className="kettu-sd__facts kp-facts">
                <div className="kettu-sd__fact">
                  <dt>{t('providers.keys.created.addressLabel')}</dt>
                  <dd className="k-mono" data-selectable="">
                    {gatewayUrl}
                  </dd>
                </div>
                <div className="kettu-sd__fact">
                  <dt>{t('providers.keys.created.scopeLabel')}</dt>
                  <dd>{scopeSummary}</dd>
                </div>
                <div className="kettu-sd__fact">
                  <dt>{t('providers.keys.created.modelNameLabel')}</dt>
                  <dd>
                    <span>
                      {example.singleProvider ? (
                        <Trans
                          ns="settings"
                          i18nKey="providers.keys.created.modelNameHintSingle"
                          values={{ qualified: qualifiedModel, bare: example.modelId }}
                          components={{
                            qualified: <span className="k-mono" />,
                            bare: <span className="k-mono" />,
                          }}
                        />
                      ) : (
                        <Trans
                          ns="settings"
                          i18nKey="providers.keys.created.modelNameHintMulti"
                          values={{ qualified: qualifiedModel }}
                          components={{ qualified: <span className="k-mono" /> }}
                        />
                      )}
                    </span>
                  </dd>
                </div>
              </dl>

              <div className="kp-howto">
                <div className="kp-howto__head">
                  <span className="kettu-sd__label">{t('providers.keys.created.howToUse')}</span>
                  <Segmented
                    size="sm"
                    label={t('providers.keys.created.howToUse')}
                    value={snippetTab}
                    options={[
                      { value: 'anthropic', label: t('providers.keys.created.tabAnthropic') },
                      { value: 'openai', label: t('providers.keys.created.tabOpenAi') },
                    ]}
                    onChange={setSnippetTab}
                  />
                </div>
                <CodeSnippet language="bash" lines={snippetLines} />
              </div>
            </>
          )}
        </SettingsDialogBody>
        <SettingsDialogFooter
          start={
            <span role="status" className="kettu-sd__status">
              {t('providers.keys.created.status')}
            </span>
          }
        >
          <SetButton variant="primary" onClick={onClose}>
            {t('providers.keys.created.done')}
          </SetButton>
        </SettingsDialogFooter>
      </SettingsDialogContent>
    </Dialog>
  )
}

export function RevokeKeyConfirmDialog({
  target,
  onClose,
  onConfirm,
}: {
  target: GatewayKeyInfo | null
  onClose: () => void
  onConfirm: (keyId: string) => Promise<void>
}) {
  const { t } = useTranslation(['settings', 'common'])
  const { hostId } = useHostScope()
  const [busy, setBusy] = useState(false)

  const handleConfirm = async () => {
    if (!target) return
    setBusy(true)
    try {
      await onConfirm(target.id)
      onClose()
    } finally {
      setBusy(false)
    }
  }

  const managedAgentName = target?.managedForAgentId
    ? agentName(target.managedForAgentId, hostId)
    : null

  return (
    <AlertDialog open={target !== null} onOpenChange={(next) => !next && onClose()}>
      <AlertDialogContent className={CONFIRM}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t('providers.keys.revokeConfirm.title', { name: target?.name ?? '' })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {managedAgentName
              ? t('providers.keys.revokeConfirm.terminalDescription', {
                  agent: managedAgentName,
                })
              : t('providers.keys.revokeConfirm.description')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy}
            onClick={() => void handleConfirm()}
          >
            {t('providers.keys.revokeConfirm.confirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
