// 添加纯静态模型服务商向导弹窗（选择预设或自定义，支持本机反代鉴权方式与自定义请求头）。

import { useId, useMemo, useState } from 'react'
import {
  Add01Icon,
  Alert02Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  PROVIDER_PROTOCOLS,
  isLocalEndpoints,
  type ModelProvider,
  type ProviderAuthKind,
  type ProviderCreateInput,
  type ProviderDiscoveredModel,
  type ProviderEndpoints,
  type ProviderModel,
  type ProviderPreset,
  type ProviderPresetModel,
  type ProviderProtocol,
  type ProviderTestInput,
  type ProviderTestResult,
} from '@shared/providers'
import { Icon } from '@renderer/components/affect/app-shell'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Dialog } from '@renderer/components/ui/dialog'
import { errorMessage } from '@renderer/lib/host'
import { ControlError, FindField, Pill, SetButton, SettingSelect } from '../controls'
import {
  DIALOG_FIELD,
  DIALOG_MONO_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from '../settings-dialog'
import {
  CONTEXT_WINDOW_PRESETS,
  endpointsProtocols,
  formatContextWindow,
  headersToRecord,
  keyUrlHost,
  presetDisplayName,
} from './helpers'
import { ProviderMark } from './provider-mark'
import './providers.css'

export type AddProviderStart =
  { kind: 'pick' } | { kind: 'preset'; preset: ProviderPreset } | { kind: 'custom' }

interface EndpointRowDraft {
  uid: number
  protocol: ProviderProtocol
  url: string
}

let nextUid = 1

function endpointRowsFromPreset(endpoints: ProviderEndpoints): EndpointRowDraft[] {
  const protos = endpointsProtocols(endpoints)
  if (protos.length === 0) {
    return [{ uid: nextUid++, protocol: 'chat', url: '' }]
  }
  return protos.map((protocol) => ({
    uid: nextUid++,
    protocol,
    url: endpoints[protocol] ?? '',
  }))
}

function endpointsFromRows(rows: readonly EndpointRowDraft[]): ProviderEndpoints {
  const out: ProviderEndpoints = {}
  for (const row of rows) {
    const trimmed = row.url.trim()
    if (trimmed) out[row.protocol] = trimmed
  }
  return out
}

function presetModelsToModels(models: readonly ProviderPresetModel[]): ProviderModel[] {
  return models.map((m) => ({
    id: m.id,
    name: m.name,
    contextWindow: m.contextWindow,
    maxOutputTokens: m.maxOutputTokens,
    reasoning: m.reasoning,
    reasoningLevels: m.reasoningLevels,
    protocols: m.protocols,
    price: m.price,
    enabled: m.recommended !== false,
    recommended: m.recommended,
    source: 'preset',
  }))
}

function mergeDiscoveredModels(
  baseModels: readonly ProviderModel[],
  discovered: readonly ProviderDiscoveredModel[],
): ProviderModel[] {
  if (discovered.length === 0) return baseModels.map((m) => ({ ...m }))
  const byId = new Map<string, ProviderModel>()
  for (const m of baseModels) {
    byId.set(m.id, { ...m })
  }
  for (const m of discovered) {
    const existing = byId.get(m.id)
    if (existing) {
      byId.set(m.id, {
        ...existing,
        contextWindow: existing.contextWindow ?? m.contextWindow,
        maxOutputTokens: existing.maxOutputTokens ?? m.maxOutputTokens,
        reasoning: existing.reasoning ?? m.reasoning,
        reasoningLevels: existing.reasoningLevels ?? m.reasoningLevels,
        protocols: existing.protocols ?? m.protocols,
      })
    } else {
      byId.set(m.id, {
        id: m.id,
        name: m.name,
        contextWindow: m.contextWindow,
        maxOutputTokens: m.maxOutputTokens,
        reasoning: m.reasoning,
        reasoningLevels: m.reasoningLevels,
        protocols: m.protocols,
        price: null,
        enabled: m.contextWindow !== null,
        source: 'synced',
      })
    }
  }
  return [...byId.values()]
}

export function AddProviderDialog({
  open,
  start,
  presets,
  onOpenChange,
  onTest,
  onCreate,
  onCreated,
}: {
  open: boolean
  start: AddProviderStart
  presets: readonly ProviderPreset[]
  onOpenChange: (open: boolean) => void
  onTest: (input: ProviderTestInput) => Promise<ProviderTestResult>
  onCreate: (input: ProviderCreateInput) => Promise<ModelProvider>
  onCreated?: (provider: ModelProvider) => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const keyInputId = useId()
  const nameInputId = useId()

  const [step, setStep] = useState<1 | 2 | 3>(start.kind === 'pick' ? 1 : 2)
  const [preset, setPreset] = useState<ProviderPreset | null>(
    start.kind === 'preset' ? start.preset : null,
  )
  const [search, setSearch] = useState('')
  const [name, setName] = useState(start.kind === 'preset' ? start.preset.name : '')
  const [apiKey, setApiKey] = useState('')
  const [endpointRows, setEndpointRows] = useState<EndpointRowDraft[]>(() =>
    start.kind === 'preset'
      ? endpointRowsFromPreset(start.preset.endpoints)
      : [{ uid: nextUid++, protocol: 'chat', url: '' }],
  )
  const [authKind, setAuthKind] = useState<ProviderAuthKind>(
    start.kind === 'preset' ? start.preset.authKind : 'bearer',
  )
  // 记录用户是否主动改过鉴权方式；未改过时本机地址未填 Key 自动切到免鉴权，填入 Key 自动回到 Bearer。
  const [authTouched, setAuthTouched] = useState(false)
  const [headers, setHeaders] = useState<{ name: string; value: string }[]>([])
  const [testing, setTesting] = useState(false)
  const [probing, setProbing] = useState(false)
  const [probeOk, setProbeOk] = useState(false)
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null)
  const [models, setModels] = useState<ProviderModel[]>(
    start.kind === 'preset' ? presetModelsToModels(start.preset.models) : [],
  )
  const [modelQuery, setModelQuery] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const resetToken = `${open ? '1' : '0'}:${start.kind}:${start.kind === 'preset' ? start.preset.id : ''}`
  const [seenToken, setSeenToken] = useState(resetToken)
  if (seenToken !== resetToken) {
    setSeenToken(resetToken)
    if (open) {
      setStep(start.kind === 'pick' ? 1 : 2)
      setPreset(start.kind === 'preset' ? start.preset : null)
      setSearch('')
      setName(start.kind === 'preset' ? start.preset.name : '')
      setApiKey('')
      setEndpointRows(
        start.kind === 'preset'
          ? endpointRowsFromPreset(start.preset.endpoints)
          : [{ uid: nextUid++, protocol: 'chat', url: '' }],
      )
      setAuthKind(start.kind === 'preset' ? start.preset.authKind : 'bearer')
      setAuthTouched(false)
      setHeaders([])
      setTesting(false)
      setProbing(false)
      setProbeOk(false)
      setTestResult(null)
      setModels(start.kind === 'preset' ? presetModelsToModels(start.preset.models) : [])
      setModelQuery('')
      setSaving(false)
      setError(null)
    }
  }

  const isCustom = preset === null
  const currentEndpoints = useMemo(
    () => (preset ? preset.endpoints : endpointsFromRows(endpointRows)),
    [preset, endpointRows],
  )
  const isLocal = useMemo(() => isLocalEndpoints(currentEndpoints), [currentEndpoints])

  const effectiveAuthKind: ProviderAuthKind = (() => {
    if (preset) return preset.authKind
    if (authTouched) return authKind
    const trimmedKey = apiKey.trim()
    if (isLocal && !trimmedKey) return 'none'
    return authKind === 'none' && trimmedKey ? 'bearer' : authKind
  })()

  const labelOfPreset = (item: ProviderPreset) =>
    presetDisplayName(item, (k) => t(k as 'providers.presetNames.zhipu'))

  const filteredPresets = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return presets
    return presets.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        presetDisplayName(p, (k) => t(k as 'providers.presetNames.zhipu'))
          .toLowerCase()
          .includes(q) ||
        p.id.toLowerCase().includes(q),
    )
  }, [presets, search, t])

  const groupedPresets = useMemo(
    () => ({
      official: filteredPresets.filter((p) => p.category === 'official'),
      codingPlan: filteredPresets.filter((p) => p.category === 'coding_plan'),
      aggregator: filteredPresets.filter((p) => p.category === 'aggregator'),
    }),
    [filteredPresets],
  )

  const selectPreset = (picked: ProviderPreset) => {
    setPreset(picked)
    setName(labelOfPreset(picked))
    setApiKey('')
    setEndpointRows(endpointRowsFromPreset(picked.endpoints))
    setAuthKind(picked.authKind)
    setAuthTouched(false)
    setHeaders([])
    setModels(presetModelsToModels(picked.models))
    setTestResult(null)
    setProbeOk(false)
    setError(null)
    setStep(2)
  }

  const selectCustom = () => {
    setPreset(null)
    setName('')
    setApiKey('')
    setEndpointRows([{ uid: nextUid++, protocol: 'chat', url: '' }])
    setAuthKind('bearer')
    setAuthTouched(false)
    setHeaders([])
    setModels([])
    setTestResult(null)
    setProbeOk(false)
    setError(null)
    setStep(2)
  }

  const buildTestInput = (probeMode: 'models' | 'minimal_request'): ProviderTestInput => {
    const trimmedKey = apiKey.trim()
    return {
      endpoints: currentEndpoints,
      authKind: effectiveAuthKind,
      headers: preset?.headers ?? headersToRecord(headers),
      apiKey: trimmedKey || null,
      probeMode,
    }
  }

  const runTest = async () => {
    setTesting(true)
    setProbeOk(false)
    setError(null)
    try {
      const res = await onTest(buildTestInput('models'))
      setTestResult(res)
      if (res.outcome === 'ok') {
        const base = preset ? presetModelsToModels(preset.models) : models
        setModels(mergeDiscoveredModels(base, res.models))
      }
    } catch (e) {
      setTestResult({
        outcome: 'error',
        isLocal,
        latencyMs: null,
        models: [],
        message: errorMessage(e),
      })
    } finally {
      setTesting(false)
    }
  }

  const runProbe = async () => {
    setProbing(true)
    setError(null)
    try {
      const res = await onTest(buildTestInput('minimal_request'))
      if (res.outcome === 'ok') {
        setProbeOk(true)
      } else {
        setError(res.message ?? t('providers.add.testErrorTitle'))
      }
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setProbing(false)
    }
  }

  const protocolOptions = useMemo(
    () => [
      { value: 'anthropic' as const, label: t('providers.protocols.anthropic') },
      { value: 'chat' as const, label: t('providers.protocols.chat') },
      { value: 'responses' as const, label: t('providers.protocols.responses') },
    ],
    [t],
  )

  const usedProtocols = new Set(endpointRows.map((row) => row.protocol))
  const nextUnusedProtocol = PROVIDER_PROTOCOLS.find((p) => !usedProtocols.has(p))

  const canProceedStep2 = (() => {
    if (testing || probing) return false
    if (isCustom) {
      if (!name.trim()) return false
      if (endpointsProtocols(currentEndpoints).length === 0) return false
      return true
    }
    return apiKey.trim().length > 0
  })()

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase()
    if (!q) return models
    return models.filter((m) => m.id.toLowerCase().includes(q))
  }, [models, modelQuery])

  const trimmedModelQuery = modelQuery.trim()
  const canAddTypedModel =
    trimmedModelQuery.length > 0 &&
    !models.some((m) => m.id.toLowerCase() === trimmedModelQuery.toLowerCase())

  const addTypedModel = () => {
    if (!canAddTypedModel) return
    setModels((prev) => [
      ...prev,
      {
        id: trimmedModelQuery,
        enabled: true,
        contextWindow: null,
        price: null,
        source: 'custom',
      },
    ])
    setModelQuery('')
  }

  const toggleModel = (id: string, checked: boolean) => {
    setModels((prev) => prev.map((m) => (m.id === id ? { ...m, enabled: checked } : m)))
  }

  const setModelContext = (id: string, contextWindow: number) => {
    setModels((prev) =>
      prev.map((m) =>
        m.id === id ? { ...m, contextWindow, enabled: true, userModified: true } : m,
      ),
    )
  }

  const contextOptions = useMemo(
    () =>
      CONTEXT_WINDOW_PRESETS.map((n) => ({
        value: String(n),
        label: formatContextWindow(n),
      })),
    [],
  )

  const finish = async () => {
    setSaving(true)
    setError(null)
    try {
      const trimmedKey = apiKey.trim()
      const created = await onCreate({
        name: (preset ? preset.name : name).trim(),
        icon: preset?.icon,
        presetId: preset?.id ?? null,
        followPresetUpdates: preset !== null,
        endpoints: currentEndpoints,
        authKind: effectiveAuthKind,
        headers: preset?.headers ?? headersToRecord(headers),
        apiKey: trimmedKey || null,
        currency: preset?.currency ?? null,
        balanceSpec: preset?.balance ?? null,
        models,
      })
      onCreated?.(created)
      onOpenChange(false)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  const renderPresetMeta = (item: ProviderPreset) => {
    const parts = endpointsProtocols(item.endpoints).map((p) =>
      p === 'anthropic'
        ? t('providers.protocols.anthropic')
        : p === 'chat'
          ? t('providers.protocols.chat')
          : t('providers.protocols.responses'),
    )
    if (item.isCodingPlan || item.category === 'coding_plan') {
      parts.push(t('providers.add.billedByPlan'))
    } else if (item.balance) {
      parts.push(t('providers.add.canCheckBalance'))
    }
    return parts.join(' · ')
  }

  const stepTitle =
    step === 1
      ? t('providers.add.pickTitle')
      : step === 2
        ? preset
          ? t('providers.add.presetTitle', { name: labelOfPreset(preset) })
          : t('providers.add.customStepTitle')
        : t('providers.add.modelsTitle')

  const stepDesc =
    step === 1
      ? t('providers.add.pickDesc')
      : step === 2
        ? preset
          ? t('providers.add.presetDesc')
          : t('providers.add.customStepDesc')
        : models.length > 0
          ? t('providers.add.modelsDesc', {
              name: preset ? labelOfPreset(preset) : name.trim(),
              count: models.length,
            })
          : t('providers.add.modelsCustomDesc')

  const localContextCounts = useMemo(() => {
    const total = testResult?.models.length ?? 0
    const known = testResult?.models.filter((m) => m.contextWindow !== null).length ?? 0
    return { total, known, missing: total - known }
  }, [testResult])

  const presetKeyHost = keyUrlHost(preset?.keyUrl)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent className="sm:max-w-135">
        <SettingsDialogHeader title={stepTitle}>{stepDesc}</SettingsDialogHeader>

        <SettingsDialogBody>
          {step === 1 && (
            <>
              <FindField
                value={search}
                onChange={setSearch}
                label={t('providers.add.searchPlaceholder')}
                clearLabel={t('page.clearSearch')}
                autoFocus
              />
              <div className="kettu-sd__picklist kmp-list">
                {groupedPresets.official.length > 0 && (
                  <>
                    <p className="kettu-sd__label">{t('providers.add.categoryOfficial')}</p>
                    {groupedPresets.official.map((item) => (
                      <div key={item.id} className="kettu-sd__row">
                        <ProviderMark id={item.icon || item.id} size={20} boxSize={28} />
                        <span className="ui-sg-label k-lines">
                          <b>{labelOfPreset(item)}</b>
                          <small>{renderPresetMeta(item)}</small>
                        </span>
                        <SetButton size="sm" onClick={() => selectPreset(item)}>
                          {t('providers.add.choose')}
                        </SetButton>
                      </div>
                    ))}
                  </>
                )}

                {groupedPresets.codingPlan.length > 0 && (
                  <>
                    <p className="kettu-sd__label kmp-gap">
                      {t('providers.add.categoryCodingPlan')}
                    </p>
                    {groupedPresets.codingPlan.map((item) => (
                      <div key={item.id} className="kettu-sd__row">
                        <ProviderMark id={item.icon || item.id} size={20} boxSize={28} />
                        <span className="ui-sg-label k-lines">
                          <b>{labelOfPreset(item)}</b>
                          <small>{renderPresetMeta(item)}</small>
                        </span>
                        <SetButton size="sm" onClick={() => selectPreset(item)}>
                          {t('providers.add.choose')}
                        </SetButton>
                      </div>
                    ))}
                  </>
                )}

                {groupedPresets.aggregator.length > 0 && (
                  <>
                    <p className="kettu-sd__label kmp-gap">
                      {t('providers.add.categoryAggregator')}
                    </p>
                    {groupedPresets.aggregator.map((item) => (
                      <div key={item.id} className="kettu-sd__row">
                        <ProviderMark id={item.icon || item.id} size={20} boxSize={28} />
                        <span className="ui-sg-label k-lines">
                          <b>{labelOfPreset(item)}</b>
                          <small>{renderPresetMeta(item)}</small>
                        </span>
                        <SetButton size="sm" onClick={() => selectPreset(item)}>
                          {t('providers.add.choose')}
                        </SetButton>
                      </div>
                    ))}
                  </>
                )}

                {filteredPresets.length === 0 && (
                  <p className="kettu-sd__hint">{t('providers.add.noMatch')}</p>
                )}

                <p className="kettu-sd__label kmp-gap">{t('providers.add.categoryOther')}</p>
                <div className="kettu-sd__row">
                  <ProviderMark id="custom" size={20} boxSize={28} />
                  <span className="ui-sg-label k-lines">
                    <b>{t('providers.add.customTitle')}</b>
                    <small>{t('providers.add.customDesc')}</small>
                  </span>
                  <SetButton size="sm" onClick={selectCustom}>
                    {t('providers.add.choose')}
                  </SetButton>
                </div>
              </div>
            </>
          )}

          {step === 2 && preset && (
            <>
              <SettingsField
                label={t('providers.add.apiKeyLabel')}
                htmlFor={keyInputId}
                hint={
                  presetKeyHost ? t('providers.add.apiKeyHint', { host: presetKeyHost }) : undefined
                }
              >
                <div className="kmp-key-input-wrap">
                  <input
                    id={keyInputId}
                    type="password"
                    autoComplete="new-password"
                    spellCheck={false}
                    className={DIALOG_MONO_FIELD}
                    value={apiKey}
                    placeholder={t('providers.add.apiKeyPlaceholder')}
                    autoFocus
                    onChange={(e) => {
                      setApiKey(e.target.value)
                      setTestResult(null)
                    }}
                  />
                  {!testResult && (
                    <SetButton
                      loading={testing}
                      disabled={!apiKey.trim()}
                      onClick={() => void runTest()}
                    >
                      {t('providers.add.testButton')}
                    </SetButton>
                  )}
                </div>
              </SettingsField>

              <dl className="kettu-sd__facts kmp-facts">
                {endpointsProtocols(preset.endpoints).map((proto) => (
                  <div key={proto} className="kettu-sd__fact">
                    <dt>
                      {proto === 'anthropic'
                        ? t('providers.protocols.anthropicFull')
                        : proto === 'chat'
                          ? t('providers.protocols.chatFull')
                          : t('providers.protocols.responsesFull')}
                    </dt>
                    <dd className="k-mono" data-selectable="">
                      {preset.endpoints[proto]}
                    </dd>
                  </div>
                ))}
                <div className="kettu-sd__fact">
                  <dt>{t('providers.add.balanceFactLabel')}</dt>
                  <dd>
                    {t(
                      preset.balance
                        ? 'providers.add.balanceFactSupported'
                        : 'providers.add.balanceFactUnsupported',
                    )}
                  </dd>
                </div>
              </dl>

              {testResult && (
                <TestResultBanner
                  result={testResult}
                  probeOk={probeOk}
                  testing={testing}
                  probing={probing}
                  localCounts={localContextCounts}
                  onRetest={() => void runTest()}
                  onProbe={() => void runProbe()}
                />
              )}
              <ControlError error={error} wrap />
            </>
          )}

          {step === 2 && isCustom && (
            <>
              <SettingsField label={t('providers.add.nameLabel')} htmlFor={nameInputId}>
                <input
                  id={nameInputId}
                  className={DIALOG_FIELD}
                  value={name}
                  placeholder={t('providers.add.namePlaceholder')}
                  autoFocus
                  onChange={(e) => setName(e.target.value)}
                />
              </SettingsField>

              <SettingsField
                label={t('providers.add.endpointsLabel')}
                hint={t(
                  isLocal ? 'providers.add.endpointsLocalHint' : 'providers.add.endpointsHint',
                )}
              >
                <div className="kmp-protos">
                  {endpointRows.map((row) => (
                    <div key={row.uid} className="kmp-proto">
                      <SettingSelect
                        label={t('providers.add.protocolLabel')}
                        value={row.protocol}
                        options={protocolOptions.map((opt) => ({
                          ...opt,
                          disabled: opt.value !== row.protocol && usedProtocols.has(opt.value),
                        }))}
                        fullWidth
                        onChange={(next) => {
                          setEndpointRows((prev) =>
                            prev.map((item) =>
                              item.uid === row.uid ? { ...item, protocol: next } : item,
                            ),
                          )
                          setTestResult(null)
                        }}
                      />
                      <input
                        className={DIALOG_MONO_FIELD}
                        value={row.url}
                        spellCheck={false}
                        placeholder={t('providers.add.endpointPlaceholder')}
                        onChange={(e) => {
                          const nextUrl = e.target.value
                          setEndpointRows((prev) =>
                            prev.map((item) =>
                              item.uid === row.uid ? { ...item, url: nextUrl } : item,
                            ),
                          )
                          setTestResult(null)
                        }}
                      />
                      <button
                        type="button"
                        className="ui-as-icon-btn"
                        aria-label={t('providers.add.removeEndpoint')}
                        disabled={endpointRows.length <= 1}
                        onClick={() => {
                          setEndpointRows((prev) => prev.filter((item) => item.uid !== row.uid))
                          setTestResult(null)
                        }}
                      >
                        <Icon icon={Cancel01Icon} size={14} />
                      </button>
                    </div>
                  ))}
                  {nextUnusedProtocol && (
                    <button
                      type="button"
                      className="kmp-add"
                      onClick={() =>
                        setEndpointRows((prev) => [
                          ...prev,
                          { uid: nextUid++, protocol: nextUnusedProtocol, url: '' },
                        ])
                      }
                    >
                      <Icon icon={Add01Icon} size={14} />
                      {t('providers.add.addEndpoint')}
                    </button>
                  )}
                </div>
              </SettingsField>

              <SettingsField label={t('providers.add.apiKeyLabel')} htmlFor={keyInputId}>
                <div className="kmp-key-input-wrap">
                  <input
                    id={keyInputId}
                    type="password"
                    autoComplete="new-password"
                    spellCheck={false}
                    className={DIALOG_MONO_FIELD}
                    value={apiKey}
                    placeholder={t(
                      isLocal
                        ? 'providers.add.localKeyPlaceholder'
                        : 'providers.add.apiKeyPlaceholder',
                    )}
                    onChange={(e) => {
                      setApiKey(e.target.value)
                      setTestResult(null)
                    }}
                  />
                  {!testResult && (
                    <SetButton
                      loading={testing}
                      disabled={endpointsProtocols(currentEndpoints).length === 0}
                      onClick={() => void runTest()}
                    >
                      {t('providers.add.testButton')}
                    </SetButton>
                  )}
                </div>
              </SettingsField>

              {/* 远程与本机反代（如 Magpie / CLIProxy / Ollama）均开放鉴权方式与自定义请求头。 */}
              <div className="kmp-row2">
                <SettingsField label={t('providers.add.authModeLabel')}>
                  <SettingSelect
                    label={t('providers.add.authModeLabel')}
                    value={effectiveAuthKind}
                    options={[
                      { value: 'bearer', label: t('providers.add.authBearer') },
                      { value: 'x-api-key', label: t('providers.add.authXApiKey') },
                      { value: 'none', label: t('providers.add.authNone') },
                    ]}
                    fullWidth
                    onChange={(next) => {
                      setAuthTouched(true)
                      setAuthKind(next)
                      setTestResult(null)
                    }}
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
                  {headers.map((header, index) => (
                    <div key={index} className="kmp-header-row">
                      <input
                        className={DIALOG_MONO_FIELD}
                        value={header.name}
                        placeholder={t('providers.add.headerNamePlaceholder')}
                        onChange={(e) =>
                          setHeaders((prev) =>
                            prev.map((h, i) => (i === index ? { ...h, name: e.target.value } : h)),
                          )
                        }
                      />
                      <input
                        className={DIALOG_MONO_FIELD}
                        value={header.value}
                        placeholder={t('providers.add.headerValuePlaceholder')}
                        onChange={(e) =>
                          setHeaders((prev) =>
                            prev.map((h, i) => (i === index ? { ...h, value: e.target.value } : h)),
                          )
                        }
                      />
                      <button
                        type="button"
                        className="ui-as-icon-btn"
                        aria-label={t('providers.add.removeEndpoint')}
                        onClick={() => setHeaders((prev) => prev.filter((_, i) => i !== index))}
                      >
                        <Icon icon={Cancel01Icon} size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {testResult && (
                <TestResultBanner
                  result={testResult}
                  probeOk={probeOk}
                  testing={testing}
                  probing={probing}
                  localCounts={localContextCounts}
                  onRetest={() => void runTest()}
                  onProbe={() => void runProbe()}
                />
              )}
              <ControlError error={error} wrap />
            </>
          )}

          {step === 3 && (
            <>
              <FindField
                value={modelQuery}
                onChange={setModelQuery}
                label={t('providers.add.modelsSearchPlaceholder')}
                clearLabel={t('page.clearSearch')}
              />

              {canAddTypedModel && (
                <button type="button" className="kmp-add" onClick={addTypedModel}>
                  <Icon icon={Add01Icon} size={14} />
                  {t('providers.add.addTypedModel', { id: trimmedModelQuery })}
                </button>
              )}

              <div className="kettu-sd__list kmp-picks">
                {filteredModels.map((model) => {
                  const ctxKnown = model.contextWindow !== null
                  const metaParts: string[] = []
                  if (ctxKnown) {
                    metaParts.push(
                      t('providers.detail.models.contextKnown', {
                        size: formatContextWindow(model.contextWindow!),
                      }),
                    )
                  }
                  if (model.reasoning) metaParts.push(t('providers.detail.models.reasoning'))
                  if (model.source === 'preset') {
                    metaParts.push(t('providers.detail.models.sourcePreset'))
                  }
                  const checkId = `kmp-model-pick-${model.id}`
                  return (
                    <div key={model.id} className="kettu-sd__row kmp-pick">
                      <Checkbox
                        id={checkId}
                        checked={model.enabled}
                        onCheckedChange={(next) => toggleModel(model.id, next === true)}
                        aria-label={model.id}
                      />
                      <label htmlFor={checkId} className="ui-sg-label cursor-pointer">
                        <b className="k-mono">{model.id}</b>
                        <small>
                          {ctxKnown ? (
                            metaParts.join(' · ')
                          ) : (
                            <span className="kmp-warn">
                              {t('providers.add.contextUnknownWarning')}
                            </span>
                          )}
                        </small>
                      </label>
                      {model.recommended && <Pill>{t('providers.badges.recommended')}</Pill>}
                      {!ctxKnown && (
                        <SettingSelect
                          label={t('providers.add.pickContext')}
                          className="kmp-select-context"
                          value=""
                          options={[
                            { value: '', label: t('providers.add.pickContext'), disabled: true },
                            ...contextOptions,
                          ]}
                          onChange={(val) => {
                            const num = Number(val)
                            if (Number.isFinite(num) && num > 0) setModelContext(model.id, num)
                          }}
                        />
                      )}
                    </div>
                  )
                })}
              </div>

              <p className="kettu-sd__hint">
                {t('providers.add.nextStepHint', {
                  name: preset ? labelOfPreset(preset) : name.trim(),
                })}
              </p>
              <ControlError error={error} wrap />
            </>
          )}
        </SettingsDialogBody>

        <SettingsDialogFooter
          start={
            <span role="status" className="kettu-sd__status">
              {t('providers.add.stepOf', { step, total: 3 })}
            </span>
          }
        >
          {step === 1 && (
            <SetButton onClick={() => onOpenChange(false)}>{t('common:actions.cancel')}</SetButton>
          )}
          {step === 2 && (
            <>
              <SetButton onClick={() => setStep(1)} disabled={testing || probing}>
                {t('providers.add.back')}
              </SetButton>
              <SetButton
                variant="primary"
                disabled={!canProceedStep2}
                onClick={() => {
                  setError(null)
                  setStep(3)
                }}
              >
                {t('providers.add.next')}
              </SetButton>
            </>
          )}
          {step === 3 && (
            <>
              <SetButton onClick={() => setStep(2)} disabled={saving}>
                {t('providers.add.back')}
              </SetButton>
              <SetButton variant="primary" loading={saving} onClick={() => void finish()}>
                {t('providers.add.finish')}
              </SetButton>
            </>
          )}
        </SettingsDialogFooter>
      </SettingsDialogContent>
    </Dialog>
  )
}

function TestResultBanner({
  result,
  probeOk,
  testing,
  probing,
  localCounts,
  onRetest,
  onProbe,
}: {
  result: ProviderTestResult
  probeOk: boolean
  testing: boolean
  probing: boolean
  localCounts: { total: number; known: number; missing: number }
  onRetest: () => void
  onProbe: () => void
}) {
  const { t } = useTranslation('settings')

  if (result.outcome === 'ok' || probeOk) {
    const title = probeOk
      ? t('providers.add.testProbeOkTitle')
      : result.isLocal
        ? t('providers.add.testOkLocalTitle')
        : t('providers.add.testOkTitle')
    const desc = probeOk
      ? t('providers.add.testProbeOkDesc')
      : result.isLocal
        ? localCounts.missing > 0
          ? t('providers.add.testOkLocalDesc', {
              count: localCounts.total,
              known: localCounts.known,
              missing: localCounts.missing,
            })
          : t('providers.add.testOkLocalAllKnownDesc', { count: localCounts.total })
        : t('providers.add.testOkDesc', { count: result.models.length })

    return (
      <div className="kmp-result" data-tone="ok" role="status">
        <Icon icon={CheckmarkCircle02Icon} size={16} />
        <span>
          <b>{title}</b>
          <small>{desc}</small>
        </span>
        <SetButton variant="ghost" size="sm" loading={testing} onClick={onRetest}>
          {t('providers.add.retestButton')}
        </SetButton>
      </div>
    )
  }

  if (result.outcome === 'no_models_endpoint') {
    return (
      <div className="kmp-result" data-tone="warn" role="status">
        <Icon icon={Alert02Icon} size={16} />
        <span>
          <b>{t('providers.add.testNoModelsTitle')}</b>
          <small>{t('providers.add.testNoModelsDesc')}</small>
        </span>
        <SetButton size="sm" loading={probing} onClick={onProbe}>
          {t('providers.add.sendProbeButton')}
        </SetButton>
      </div>
    )
  }

  return (
    <div className="kmp-result" data-tone="error" role="alert">
      <Icon icon={Alert02Icon} size={16} />
      <span>
        <b>{t('providers.add.testErrorTitle')}</b>
        {result.message && <small>{result.message}</small>}
      </span>
      <SetButton variant="ghost" size="sm" loading={testing} onClick={onRetest}>
        {t('providers.add.retestButton')}
      </SetButton>
    </div>
  )
}
