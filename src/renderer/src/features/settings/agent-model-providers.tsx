// 智能体详情页 › 模型服务商：从服务商库勾选或就地新建服务商、配置每智能体模型角色与终端配置直写、设置新会话默认来源、导入配置文件只读发现条目。

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Add01Icon, CheckmarkCircle02Icon, File01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import {
  checkHarnessProviderCompatibility,
  CONTEXT_WINDOW_PRESETS,
  formatContextTokens,
  formatProviderBalance,
  isProviderUnreachable,
  supportsModelProviders,
  type AgentDefaultProviderChoice,
  type AgentProviderBinding,
  type AgentProviderSelectionInput,
  type DiscoveredConfigProvider,
} from '@shared/agent-providers'
import type { ModelProvider, ProviderProtocol } from '@shared/providers'
import type { HarnessId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Dialog } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import {
  openProvidersSettings,
  reloadAgentProviderConfig,
  reloadHostProvidersList,
  setAgentProviderConfig,
  useAgentProviderConfig,
} from '@renderer/stores/agent-providers'
import { useHostScope } from '@renderer/stores/host-scope'
import {
  loadHostProviders,
  useHostProviders,
  useProvidersActions,
} from '@renderer/stores/providers'
import { ControlError, DangerButton, SetButton, SettingSelect, SettingSwitch } from './controls'
import { EmptyRow, GroupLabel, RowFrame, RowGroup, RowShell, RowText, Thing } from './rows'
import { AddProviderDialog } from './providers/add-provider-dialog'
import { presetDisplayName } from './providers/helpers'
import {
  DIALOG_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from './settings-dialog'

const FOLLOW_MAIN = '__follow_main__'
const CONTEXT_AUTO = '__context_auto__'
const DEFAULT_OFFICIAL = '__official__'

function protocolDisplayName(protocol: ProviderProtocol): string {
  switch (protocol) {
    case 'anthropic':
      return 'Anthropic'
    case 'chat':
      return 'OpenAI Chat'
    case 'responses':
      return 'OpenAI Responses'
  }
}

function terminalConfigFileLabel(harnessId: HarnessId): string {
  switch (harnessId) {
    case 'claude-code':
      return '~/.claude/settings.json'
    case 'codex':
      return '~/.codex/config.toml'
    case 'opencode':
      return '~/.config/opencode/opencode.json'
    case 'pi':
      return '~/.pi/agent/models.json'
    default:
      return ''
  }
}

function selectableModelsFor(provider: ModelProvider, currentModel?: string | null): string[] {
  const enabled = provider.models.filter((m) => m.enabled).map((m) => m.id)
  const base = enabled.length > 0 ? enabled : provider.models.map((m) => m.id)
  const list = [...base]
  if (currentModel && !list.includes(currentModel)) {
    list.unshift(currentModel)
  }
  return list
}

function modelLabelOf(provider: ModelProvider, modelId: string): string {
  const found = provider.models.find((m) => m.id === modelId)
  if (!found || !found.name || found.name === found.id) return modelId
  return found.name
}

type SettingsT = ReturnType<typeof useTranslation<'settings'>>['t']

function bindingSummary(binding: AgentProviderBinding, t: SettingsT): string {
  const parts: string[] = []
  if (binding.mainModel) parts.push(binding.mainModel)
  if (binding.fastModel && binding.fastModel !== binding.mainModel) {
    parts.push(t('agents.modelProviders.fastTag', { model: binding.fastModel }))
  }
  if (binding.terminal?.enabled) {
    parts.push(t('agents.modelProviders.terminalDirectShort'))
  }
  return parts.join(' · ')
}

interface PickDraft {
  checked: boolean
  mainModel: string
  fastModel: string | null
}

function buildInitialPickDrafts(
  providers: readonly ModelProvider[],
  bindings: readonly AgentProviderBinding[],
  overrides?: Record<string, PickDraft> | null,
): Record<string, PickDraft> {
  const byId = new Map(bindings.map((b) => [b.providerId, b]))
  const initial: Record<string, PickDraft> = {}
  for (const provider of providers) {
    const override = overrides?.[provider.id]
    if (override) {
      initial[provider.id] = override
      continue
    }
    const existing = byId.get(provider.id)
    const models = selectableModelsFor(provider, existing?.mainModel)
    initial[provider.id] = {
      checked: !!existing,
      mainModel: existing?.mainModel ?? models[0] ?? '',
      fastModel: existing?.fastModel ?? null,
    }
  }
  return initial
}

export function AgentModelProvidersSection({ status }: { status: AgentStatus }) {
  const { t } = useTranslation('settings')
  const { hostId, request } = useHostScope()
  const { providers, config } = useAgentProviderConfig(hostId, status.id)
  const libraryState = useHostProviders(hostId)
  const providerActions = useProvidersActions()
  const [discovered, setDiscovered] = useState<DiscoveredConfigProvider[]>([])
  const [pickOpen, setPickOpen] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  // 在“选择服务商”弹窗内就地新建服务商时暂存勾选草稿，建完自动勾选并回到选择弹窗。
  const [pendingPickDrafts, setPendingPickDrafts] = useState<Record<string, PickDraft> | null>(null)
  const [reopenPickAfterAdd, setReopenPickAfterAdd] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [importing, setImporting] = useState<DiscoveredConfigProvider | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [savingDefault, setSavingDefault] = useState(false)
  const pickTriggerRef = useRef<HTMLButtonElement>(null)

  const supported = supportsModelProviders(status.harnessId)

  const refreshDiscovered = useCallback(async () => {
    if (!supported) {
      setDiscovered([])
      return
    }
    try {
      const list = await request('providers.discover', { agentId: status.id })
      setDiscovered(list)
    } catch {
      setDiscovered([])
    }
  }, [request, status.id, supported])

  useEffect(() => {
    let active = true
    if (!supported) return
    void request('providers.discover', { agentId: status.id })
      .then((list) => {
        if (active) setDiscovered(list)
      })
      .catch(() => {
        if (active) setDiscovered([])
      })
    return () => {
      active = false
    }
  }, [hostId, request, status.id, supported, config.bindings.length])

  const openInlineAdd = useCallback(
    (fromPick: boolean, currentDrafts?: Record<string, PickDraft>) => {
      if (!libraryState.presets && !libraryState.loading) {
        void loadHostProviders({ hostId, request })
      }
      setPendingPickDrafts(currentDrafts ?? null)
      setReopenPickAfterAdd(fromPick)
      setPickOpen(false)
      setAddOpen(true)
    },
    [hostId, libraryState.loading, libraryState.presets, request],
  )

  const visibleDiscovered = supported ? discovered : []

  const providerById = useMemo(
    () => new Map(providers.map((provider) => [provider.id, provider])),
    [providers],
  )

  const boundRows = useMemo(
    () =>
      config.bindings
        .map((binding) => {
          const provider = providerById.get(binding.providerId)
          return provider ? { binding, provider } : null
        })
        .filter(
          (row): row is { binding: AgentProviderBinding; provider: ModelProvider } => row !== null,
        ),
    [config.bindings, providerById],
  )

  if (!supported) return null

  const editingRow = editingId
    ? (boundRows.find((row) => row.binding.providerId === editingId) ?? null)
    : null

  const officialLabel =
    status.account && status.account.kind !== 'none' && status.account.label
      ? t('agents.modelProviders.officialWithPlan', { plan: status.account.label })
      : t('agents.modelProviders.officialDefault')

  const defaultSel = config.defaultSelection
  const defaultValue =
    defaultSel?.kind === 'provider' &&
    boundRows.some((row) => row.binding.providerId === defaultSel.providerId)
      ? `provider:${defaultSel.providerId}`
      : DEFAULT_OFFICIAL

  const defaultOptions = [
    { value: DEFAULT_OFFICIAL, label: officialLabel },
    ...boundRows.map(({ binding, provider }) => ({
      value: `provider:${binding.providerId}`,
      label: binding.mainModel ? `${provider.name} · ${binding.mainModel}` : provider.name,
      icon: (
        <ProviderMark
          name={provider.name}
          icon={provider.icon}
          presetId={provider.presetId}
          local={provider.isLocal}
          size={16}
        />
      ),
    })),
  ]

  const handleDefaultChange = async (value: string): Promise<void> => {
    setError(null)
    setSavingDefault(true)
    try {
      let choice: AgentDefaultProviderChoice | null
      if (value === DEFAULT_OFFICIAL) {
        choice = { kind: 'official' }
      } else if (value.startsWith('provider:')) {
        const providerId = value.slice('provider:'.length)
        const binding = config.bindings.find((b) => b.providerId === providerId)
        choice = { kind: 'provider', providerId, model: binding?.mainModel ?? null }
      } else {
        choice = null
      }
      const next = await request('agentProviders.setDefault', { agentId: status.id, choice })
      setAgentProviderConfig(hostId, status.id, next)
    } catch (e: unknown) {
      setError(errorMessage(e))
    } finally {
      setSavingDefault(false)
    }
  }

  return (
    <>
      <section className="k-group" aria-label={t('agents.modelProviders.title')}>
        <GroupLabel
          group={{
            id: 'model-providers',
            label: t('agents.modelProviders.title'),
            actions: (
              <SetButton
                ref={pickTriggerRef}
                icon={<Icon icon={Add01Icon} size={14} />}
                onClick={() => {
                  setPendingPickDrafts(null)
                  setPickOpen(true)
                }}
              >
                {t('agents.modelProviders.pickButton')}
              </SetButton>
            ),
          }}
        />
        {error && (
          <p className="ui-sg-hint k-error" data-wrap="">
            {error}
          </p>
        )}
        <RowGroup>
          {boundRows.length === 0 ? (
            <RowShell>
              <EmptyRow
                title={t('agents.modelProviders.emptyTitle')}
                hint={t(
                  providers.length > 0
                    ? 'agents.modelProviders.emptyHintPick'
                    : 'agents.modelProviders.emptyHintLibrary',
                )}
                action={
                  providers.length === 0 ? (
                    <SetButton
                      icon={<Icon icon={Add01Icon} size={14} />}
                      onClick={() => openInlineAdd(true)}
                    >
                      {t('agents.modelProviders.addNewProvider')}
                    </SetButton>
                  ) : undefined
                }
              />
            </RowShell>
          ) : (
            <>
              {boundRows.map(({ binding, provider }) => {
                const unreachable = isProviderUnreachable(provider)
                const balance = unreachable ? null : formatProviderBalance(provider.balance)
                const summary = bindingSummary(binding, t)
                return (
                  <RowShell key={provider.id}>
                    <div className="ui-sg-row">
                      <Thing
                        mark={
                          <ProviderMark
                            name={provider.name}
                            icon={provider.icon}
                            presetId={provider.presetId}
                            local={provider.isLocal}
                            size={24}
                          />
                        }
                        name={provider.name}
                      >
                        {summary && <small>{summary}</small>}
                      </Thing>
                      <span className="ui-sg-control">
                        {unreachable ? (
                          <span className="kmp-balance kmp-warn">
                            {t('agents.modelProviders.notRunning')}
                          </span>
                        ) : balance ? (
                          <span className="kmp-balance k-num">{balance}</span>
                        ) : null}
                        <SetButton onClick={() => setEditingId(provider.id)}>
                          {t('agents.modelProviders.configure')}
                        </SetButton>
                      </span>
                    </div>
                  </RowShell>
                )
              })}
              <RowFrame
                text={
                  <RowText
                    name={t('agents.modelProviders.defaultLabel')}
                    description={t('agents.modelProviders.defaultHint')}
                  />
                }
              >
                <SettingSelect
                  label={t('agents.modelProviders.defaultLabel')}
                  value={defaultValue}
                  disabled={savingDefault}
                  options={defaultOptions}
                  onChange={(next) => void handleDefaultChange(next)}
                />
              </RowFrame>
            </>
          )}
        </RowGroup>
      </section>

      {visibleDiscovered.length > 0 && (
        <section className="k-group" aria-label={t('agents.modelProviders.discoveredTitle')}>
          <GroupLabel
            group={{
              id: 'discovered-providers',
              label: t('agents.modelProviders.discoveredTitle'),
              description: t('providers.discovered.description'),
            }}
          />
          <RowGroup>
            {visibleDiscovered.map((entry) => {
              const titleName =
                entry.matchedProviderName ?? entry.matchedPresetName ?? entry.hostLabel
              return (
                <RowShell key={entry.id}>
                  <div className="ui-sg-row kmp-found">
                    <Icon icon={File01Icon} size={16} />
                    <span className="ui-sg-label">
                      <b>
                        {entry.sourceFileName} · {titleName}
                      </b>
                      <small>
                        {t('agents.modelProviders.discoveredDetailPrefix')}{' '}
                        <code>{entry.endpointField}</code>{' '}
                        {t('agents.modelProviders.discoveredDetailPointsTo')}{' '}
                        <code>{entry.hostLabel}</code>
                        {entry.model ? (
                          <>
                            {' · '}
                            <code>{entry.model}</code>
                          </>
                        ) : null}
                      </small>
                    </span>
                    <span className="ui-sg-control">
                      <SetButton onClick={() => setImporting(entry)}>
                        {t('agents.modelProviders.importButton')}
                      </SetButton>
                    </span>
                  </div>
                </RowShell>
              )
            })}
          </RowGroup>
        </section>
      )}

      {pickOpen && (
        <PickProvidersDialog
          open
          onOpenChange={(next) => {
            setPickOpen(next)
            if (!next) setPendingPickDrafts(null)
          }}
          status={status}
          providers={providers}
          bindings={config.bindings}
          initialOverrides={pendingPickDrafts}
          onRequestAdd={(drafts) => openInlineAdd(true, drafts)}
          onSaved={(next) => {
            setPendingPickDrafts(null)
            setAgentProviderConfig(hostId, status.id, next)
            void refreshDiscovered()
          }}
        />
      )}

      <AddProviderDialog
        open={addOpen}
        start={{ kind: 'pick' }}
        presets={libraryState.presets?.presets ?? []}
        onOpenChange={(next) => {
          setAddOpen(next)
          if (!next && reopenPickAfterAdd) {
            setReopenPickAfterAdd(false)
            setPickOpen(true)
          }
        }}
        onTest={providerActions.test}
        onCreate={async (input) => {
          const created = await providerActions.createProvider(input)
          toast(t('providers.toast.providerAdded'))
          await reloadHostProvidersList(hostId)
          // 新建完成后若与当前智能体协议兼容，自动预勾选以便用户一步确认保存。
          const compat = checkHarnessProviderCompatibility(status.harnessId, created.endpoints)
          if (compat.compatible) {
            const models = selectableModelsFor(created)
            setPendingPickDrafts((prev) => ({
              ...(prev ?? {}),
              [created.id]: {
                checked: true,
                mainModel: models[0] ?? '',
                fastModel: null,
              },
            }))
          }
          setReopenPickAfterAdd(true)
          return created
        }}
      />

      {editingRow && (
        <ProviderBindingDialog
          open
          onOpenChange={(open) => {
            if (!open) setEditingId(null)
          }}
          status={status}
          provider={editingRow.provider}
          binding={editingRow.binding}
          onSaved={(next) => {
            setAgentProviderConfig(hostId, status.id, next)
            setEditingId(null)
            void refreshDiscovered()
          }}
        />
      )}

      {importing && (
        <ImportConfigProviderDialog
          open
          onOpenChange={(open) => {
            if (!open) setImporting(null)
          }}
          agentName={status.name}
          entry={importing}
          onImported={() => {
            setImporting(null)
            void reloadHostProvidersList(hostId)
            void reloadAgentProviderConfig(hostId, status.id)
            void refreshDiscovered()
          }}
        />
      )}
    </>
  )
}

function PickProvidersDialog({
  open,
  onOpenChange,
  status,
  providers,
  bindings,
  initialOverrides,
  onRequestAdd,
  onSaved,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  status: AgentStatus
  providers: ModelProvider[]
  bindings: AgentProviderBinding[]
  initialOverrides?: Record<string, PickDraft> | null
  onRequestAdd: (currentDrafts: Record<string, PickDraft>) => void
  onSaved: (config: ReturnType<typeof useAgentProviderConfig>['config']) => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const { request } = useHostScope()
  const [drafts, setDrafts] = useState<Record<string, PickDraft>>(() =>
    buildInitialPickDrafts(providers, bindings, initialOverrides),
  )
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const orderedProviders = useMemo(() => {
    const compat: ModelProvider[] = []
    const incompat: ModelProvider[] = []
    for (const provider of providers) {
      const check = checkHarnessProviderCompatibility(status.harnessId, provider.endpoints)
      if (check.compatible) compat.push(provider)
      else incompat.push(provider)
    }
    return [...compat, ...incompat]
  }, [providers, status.harnessId])

  const handleSave = async (): Promise<void> => {
    setError(null)
    setSaving(true)
    try {
      const existingById = new Map(bindings.map((b) => [b.providerId, b]))
      const selections: AgentProviderSelectionInput[] = []
      for (const provider of orderedProviders) {
        const compat = checkHarnessProviderCompatibility(status.harnessId, provider.endpoints)
        if (!compat.compatible) continue
        const draft = drafts[provider.id]
        if (!draft?.checked) continue
        const existing = existingById.get(provider.id)
        selections.push({
          providerId: provider.id,
          mainModel: draft.mainModel || existing?.mainModel || '',
          fastModel: draft.fastModel,
          subagentModel: existing?.subagentModel ?? null,
          contextWindow: existing?.contextWindow ?? null,
        })
      }
      const next = await request('agentProviders.setSelected', {
        agentId: status.id,
        selections,
      })
      onSaved(next)
      onOpenChange(false)
    } catch (e: unknown) {
      setError(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent className="sm:max-w-135">
        <SettingsDialogHeader title={t('agents.modelProviders.pickTitle', { name: status.name })}>
          {t('agents.modelProviders.pickDescription')}
        </SettingsDialogHeader>
        <SettingsDialogBody className="grid gap-2.5">
          {orderedProviders.length === 0 ? (
            <p className="ui-sg-hint">{t('agents.modelProviders.libraryEmpty')}</p>
          ) : (
            orderedProviders.map((provider) => {
              const compat = checkHarnessProviderCompatibility(status.harnessId, provider.endpoints)
              const draft = drafts[provider.id] ?? {
                checked: false,
                mainModel: '',
                fastModel: null,
              }
              const models = selectableModelsFor(provider, draft.mainModel)
              const balance = formatProviderBalance(provider.balance)
              const unreachable = isProviderUnreachable(provider)
              const subline = compat.compatible
                ? [
                    provider.isLocal
                      ? t('agents.modelProviders.localTag')
                      : protocolDisplayName(compat.protocol),
                    models.length > 0
                      ? t('agents.modelProviders.modelCount', { count: models.length })
                      : null,
                    unreachable ? t('agents.modelProviders.notRunning') : balance,
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : incompatibleReason(
                    status.name,
                    compat.supportedProtocols,
                    compat.availableProtocols,
                    t as SettingsT,
                  )

              return (
                <div
                  key={provider.id}
                  className="kettu-sd__choice kmp-agent"
                  data-checked={(compat.compatible && draft.checked) || undefined}
                  data-off={!compat.compatible || undefined}
                >
                  <label>
                    {compat.compatible ? (
                      <Checkbox
                        checked={draft.checked}
                        onCheckedChange={(checked) => {
                          setDrafts((prev) => ({
                            ...prev,
                            [provider.id]: {
                              checked: checked === true,
                              mainModel: draft.mainModel || models[0] || '',
                              fastModel: draft.fastModel,
                            },
                          }))
                        }}
                      />
                    ) : (
                      <span className="kmp-nocheck" aria-hidden />
                    )}
                    <ProviderMark
                      name={provider.name}
                      icon={provider.icon}
                      presetId={provider.presetId}
                      local={provider.isLocal}
                      plain={!compat.compatible}
                      size={24}
                    />
                    <span className="ui-sg-label">
                      <b>{provider.name}</b>
                      <small>{subline}</small>
                    </span>
                  </label>
                  {compat.compatible && draft.checked && models.length > 0 && (
                    <div className="kettu-sd__choice-extra">
                      <div className="kmp-row2">
                        <SettingsField label={t('agents.modelProviders.mainModel')}>
                          <SettingSelect
                            fullWidth
                            label={t('agents.modelProviders.mainModel')}
                            value={draft.mainModel || models[0]!}
                            options={models.map((id) => ({
                              value: id,
                              label: modelLabelOf(provider, id),
                            }))}
                            onChange={(next) =>
                              setDrafts((prev) => ({
                                ...prev,
                                [provider.id]: { ...draft, mainModel: next },
                              }))
                            }
                          />
                        </SettingsField>
                        <SettingsField label={t('agents.modelProviders.fastModel')}>
                          <SettingSelect
                            fullWidth
                            label={t('agents.modelProviders.fastModel')}
                            value={draft.fastModel ?? FOLLOW_MAIN}
                            options={[
                              {
                                value: FOLLOW_MAIN,
                                label: t('agents.modelProviders.followMain'),
                              },
                              ...models.map((id) => ({
                                value: id,
                                label: modelLabelOf(provider, id),
                              })),
                            ]}
                            onChange={(next) =>
                              setDrafts((prev) => ({
                                ...prev,
                                [provider.id]: {
                                  ...draft,
                                  fastModel: next === FOLLOW_MAIN ? null : next,
                                },
                              }))
                            }
                          />
                        </SettingsField>
                      </div>
                    </div>
                  )}
                </div>
              )
            })
          )}

          {/* 支持在智能体页就地新建模型服务商，无需跳转丢失上下文（#4569）。 */}
          <button type="button" className="kmp-add" onClick={() => onRequestAdd(drafts)}>
            <Icon icon={Add01Icon} size={14} />
            {t('agents.modelProviders.addNewProvider')}
          </button>

          <ControlError error={error} wrap />
        </SettingsDialogBody>
        <SettingsDialogFooter
          start={
            <button
              type="button"
              className="k-link text-xs"
              onClick={() => {
                onOpenChange(false)
                openProvidersSettings()
              }}
            >
              {t('agents.modelProviders.manageLibrary')}
            </button>
          }
        >
          <SetButton variant="ghost" disabled={saving} onClick={() => onOpenChange(false)}>
            {t('common:actions.cancel')}
          </SetButton>
          <SetButton variant="primary" loading={saving} onClick={() => void handleSave()}>
            {t('agents.modelProviders.save')}
          </SetButton>
        </SettingsDialogFooter>
      </SettingsDialogContent>
    </Dialog>
  )
}

function incompatibleReason(
  agentName: string,
  supported: readonly ProviderProtocol[],
  available: readonly ProviderProtocol[],
  t: SettingsT,
): string {
  const needs = supported.map(protocolDisplayName).join(' / ')
  if (available.length === 0) {
    return t('agents.modelProviders.incompatNoEndpoint', { name: agentName, needs })
  }
  const has = available.map(protocolDisplayName).join(' / ')
  return t('agents.modelProviders.incompatProtocol', { name: agentName, needs, has })
}

function ProviderBindingDialog({
  open,
  onOpenChange,
  status,
  provider,
  binding,
  onSaved,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  status: AgentStatus
  provider: ModelProvider
  binding: AgentProviderBinding
  onSaved: (config: ReturnType<typeof useAgentProviderConfig>['config']) => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const { request } = useHostScope()
  const [mainModel, setMainModel] = useState(binding.mainModel)
  const [fastModel, setFastModel] = useState<string>(binding.fastModel ?? FOLLOW_MAIN)
  const [subagentModel, setSubagentModel] = useState<string>(binding.subagentModel ?? FOLLOW_MAIN)
  const [contextWindow, setContextWindow] = useState<string>(
    binding.contextWindow ? String(binding.contextWindow) : CONTEXT_AUTO,
  )
  const [terminalEnabled, setTerminalEnabled] = useState(binding.terminal?.enabled === true)
  const [saving, setSaving] = useState(false)
  const [disconnecting, setDisconnecting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const compat = checkHarnessProviderCompatibility(status.harnessId, provider.endpoints)
  const models = useMemo(() => selectableModelsFor(provider, mainModel), [provider, mainModel])
  const contextOptions = useMemo(() => {
    const presetSet = new Set<number>(CONTEXT_WINDOW_PRESETS)
    if (binding.contextWindow && binding.contextWindow > 0) {
      presetSet.add(binding.contextWindow)
    }
    const sorted = [...presetSet].sort((a, b) => a - b)
    return [
      { value: CONTEXT_AUTO, label: t('agents.modelProviders.contextAuto') },
      ...sorted.map((tokens) => ({
        value: String(tokens),
        label: formatContextTokens(tokens),
      })),
    ]
  }, [binding.contextWindow, t])

  const configFile = terminalConfigFileLabel(status.harnessId)

  const handleSave = async (): Promise<void> => {
    setError(null)
    setSaving(true)
    try {
      const parsedContext =
        contextWindow === CONTEXT_AUTO ? null : Number.parseInt(contextWindow, 10)
      const next = await request('agentProviders.updateBinding', {
        agentId: status.id,
        binding: {
          providerId: provider.id,
          mainModel,
          fastModel: fastModel === FOLLOW_MAIN ? null : fastModel,
          subagentModel: subagentModel === FOLLOW_MAIN ? null : subagentModel,
          contextWindow:
            parsedContext !== null && Number.isFinite(parsedContext) && parsedContext > 0
              ? parsedContext
              : null,
          terminal: {
            enabled: terminalEnabled,
          },
        },
      })
      onSaved(next)
    } catch (e: unknown) {
      setError(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  const handleDisconnect = async (): Promise<void> => {
    setError(null)
    setDisconnecting(true)
    try {
      const next = await request('agentProviders.disconnect', {
        agentId: status.id,
        providerId: provider.id,
      })
      onSaved(next)
    } catch (e: unknown) {
      setError(errorMessage(e))
    } finally {
      setDisconnecting(false)
    }
  }

  const modelOptions = models.map((id) => ({
    value: id,
    label: modelLabelOf(provider, id),
  }))
  const followOptions = [
    { value: FOLLOW_MAIN, label: t('agents.modelProviders.followMain') },
    ...modelOptions,
  ]

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent className="sm:max-w-135">
        <SettingsDialogHeader title={`${status.name} · ${provider.name}`}>
          {compat.compatible
            ? t('agents.modelProviders.bindingDescription', {
                protocol: protocolDisplayName(compat.protocol),
              })
            : t('agents.modelProviders.bindingDescriptionGeneric')}
        </SettingsDialogHeader>
        <SettingsDialogBody className="grid gap-3.5">
          <div className="kmp-row2">
            <SettingsField label={t('agents.modelProviders.mainModel')}>
              <SettingSelect
                fullWidth
                label={t('agents.modelProviders.mainModel')}
                value={mainModel}
                options={modelOptions}
                onChange={setMainModel}
              />
            </SettingsField>
            <SettingsField label={t('agents.modelProviders.fastModel')}>
              <SettingSelect
                fullWidth
                label={t('agents.modelProviders.fastModel')}
                value={fastModel}
                options={followOptions}
                onChange={setFastModel}
              />
            </SettingsField>
            <SettingsField label={t('agents.modelProviders.subagentModel')}>
              <SettingSelect
                fullWidth
                label={t('agents.modelProviders.subagentModel')}
                value={subagentModel}
                options={followOptions}
                onChange={setSubagentModel}
              />
            </SettingsField>
            <SettingsField label={t('agents.modelProviders.contextWindow')}>
              <SettingSelect
                fullWidth
                label={t('agents.modelProviders.contextWindow')}
                value={contextWindow}
                options={contextOptions}
                onChange={setContextWindow}
              />
            </SettingsField>
          </div>

          <div className="kettu-sd__choice kmp-term" data-checked={terminalEnabled || undefined}>
            <label>
              <span className="ui-sg-label">
                <b>{t('agents.modelProviders.terminalTitle')}</b>
                <small>
                  {t('agents.modelProviders.terminalDescBefore')}
                  {configFile ? (
                    <>
                      {' '}
                      <code>{configFile}</code>{' '}
                    </>
                  ) : (
                    ' '
                  )}
                  {t('agents.modelProviders.terminalDescAfter')}
                </small>
              </span>
              <SettingSwitch
                label={t('agents.modelProviders.terminalTitle')}
                checked={terminalEnabled}
                onChange={setTerminalEnabled}
              />
            </label>
            {terminalEnabled && (
              <p className="kmp-term__hint">{t('agents.modelProviders.terminalDirectHint')}</p>
            )}
          </div>

          <ControlError error={error} wrap />
        </SettingsDialogBody>
        <SettingsDialogFooter
          start={
            <DangerButton
              busy={disconnecting}
              disabled={saving}
              onClick={() => void handleDisconnect()}
            >
              {t('agents.modelProviders.disconnect', { name: status.name })}
            </DangerButton>
          }
        >
          <SetButton
            variant="ghost"
            disabled={saving || disconnecting}
            onClick={() => onOpenChange(false)}
          >
            {t('common:actions.cancel')}
          </SetButton>
          <SetButton
            variant="primary"
            loading={saving}
            disabled={disconnecting}
            onClick={() => void handleSave()}
          >
            {t('agents.modelProviders.save')}
          </SetButton>
        </SettingsDialogFooter>
      </SettingsDialogContent>
    </Dialog>
  )
}

function compactHomePath(filePath: string, fallback: string): string {
  const match = /^(?:\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)([\\/].+)$/.exec(
    filePath,
  )
  if (match) return `~${match[1].replace(/\\/g, '/')}`
  return fallback
}

export function ImportConfigProviderDialog({
  open,
  onOpenChange,
  agentName,
  entry,
  onImported,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  agentName: string
  entry: DiscoveredConfigProvider
  onImported: (provider: ModelProvider) => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const { request } = useHostScope()
  const nameId = useId()
  const localizedPresetName =
    entry.matchedPresetId && entry.matchedPresetName
      ? presetDisplayName({ id: entry.matchedPresetId, name: entry.matchedPresetName }, (k) =>
          t(k as 'providers.presetNames.zhipu'),
        )
      : entry.matchedPresetName
  const defaultName =
    entry.matchedProviderName ?? localizedPresetName ?? entry.configKey ?? entry.hostLabel
  const [name, setName] = useState(defaultName)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleImport = async (): Promise<void> => {
    setError(null)
    setSaving(true)
    try {
      const result = await request('providers.import', {
        agentId: entry.agentId,
        discoveredId: entry.id,
        name: name.trim() || defaultName,
        bindAgent: true,
      })
      onImported(result.provider)
    } catch (e: unknown) {
      setError(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  const displayPath = compactHomePath(entry.sourceFile, entry.sourceFileName)
  const description = localizedPresetName
    ? t('providers.discovered.dialog.descriptionRecognized', {
        agent: agentName,
        path: displayPath,
        preset: localizedPresetName,
      })
    : t('providers.discovered.dialog.descriptionGeneric', {
        agent: agentName,
        path: displayPath,
      })

  // 无论远程服务商还是本机反代，只要检测到密钥就完整展示末 4 位与来源字段。
  const keySummary = entry.keyFound
    ? entry.keyLast4
      ? entry.keyField
        ? t('providers.discovered.dialog.keyFound', {
            last4: entry.keyLast4,
            env: entry.keyField,
          })
        : t('providers.discovered.dialog.keyFoundNoEnv', { last4: entry.keyLast4 })
      : t('providers.discovered.dialog.keyFoundShort')
    : entry.isLocal
      ? t('agents.modelProviders.importLocalNoKey')
      : t('providers.discovered.dialog.keyMissing')

  const modelSummary = entry.model
    ? entry.modelField
      ? t('providers.discovered.dialog.modelWithField', {
          model: entry.model,
          field: entry.modelField,
        })
      : entry.fastModel && entry.fastModel !== entry.model
        ? `${entry.model} · ${entry.fastModel}`
        : entry.model
    : null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent className="sm:max-w-135">
        <SettingsDialogHeader title={t('providers.discovered.dialog.title')}>
          {description}
        </SettingsDialogHeader>
        <SettingsDialogBody className="grid gap-3.5">
          <dl className="kettu-sd__facts kmp-facts">
            <div className="kettu-sd__fact">
              <dt>{t('providers.discovered.dialog.address')}</dt>
              <dd data-selectable="" className="k-mono">
                {entry.baseUrl}
              </dd>
            </div>
            <div className="kettu-sd__fact">
              <dt>{t('providers.discovered.dialog.key')}</dt>
              <dd>{keySummary}</dd>
            </div>
            <div className="kettu-sd__fact">
              <dt>{t('agents.modelProviders.factProtocol')}</dt>
              <dd>{protocolDisplayName(entry.protocol)}</dd>
            </div>
            {modelSummary && (
              <div className="kettu-sd__fact">
                <dt>{t('providers.discovered.dialog.model')}</dt>
                <dd className="k-mono">{modelSummary}</dd>
              </div>
            )}
          </dl>

          {entry.matchedProviderId ? (
            <div className="kmp-result" data-tone="ok">
              <Icon icon={CheckmarkCircle02Icon} size={16} />
              <span>
                <b>
                  {t('agents.modelProviders.importMatchedTitle', {
                    name: entry.matchedProviderName ?? defaultName,
                  })}
                </b>
                <small>{t('agents.modelProviders.importMatchedHint')}</small>
              </span>
            </div>
          ) : (
            <SettingsField label={t('providers.discovered.dialog.nameLabel')} htmlFor={nameId}>
              <input
                id={nameId}
                type="text"
                className={DIALOG_FIELD}
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </SettingsField>
          )}

          <p className="text-xs leading-relaxed text-secondary">
            {t('providers.discovered.dialog.readOnlyNote')}
          </p>

          <ControlError error={error} wrap />
        </SettingsDialogBody>
        <SettingsDialogFooter>
          <SetButton variant="ghost" disabled={saving} onClick={() => onOpenChange(false)}>
            {t('common:actions.cancel')}
          </SetButton>
          <SetButton
            variant="primary"
            loading={saving}
            disabled={!entry.matchedProviderId && !name.trim()}
            onClick={() => void handleImport()}
          >
            {t('providers.discovered.dialog.confirm')}
          </SetButton>
        </SettingsDialogFooter>
      </SettingsDialogContent>
    </Dialog>
  )
}
