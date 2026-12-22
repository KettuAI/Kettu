// The model providers on an agent's page: every one that is on, with this agent's switch for it.

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  Exchange01Icon,
  File01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import {
  resolveProviderRoute,
  supportsModelProviders,
  type AgentProviderBindingUpdateInput,
  type AgentProvidersConfig,
  type DiscoveredConfigProvider,
} from '@shared/agent-providers'
import { createAndBindAgentProvider } from '@shared/provider-agent-bind'
import {
  freeProviderName,
  type ModelProvider,
  type ProviderImportInput,
  type ProviderImportResult,
} from '@shared/providers'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { joinPlanTier } from '@renderer/features/account/model'
import { usesModelProviders } from '@renderer/features/agents/readiness'
import { Dialog } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import {
  AGENT_OFFICIAL_ROW_ID,
  bindAgentProvidersSelection,
  getAgentProviderConfig,
  loadHostModelProviders,
  patchAgentProviderBinding,
  refreshHostProviderModels,
  reloadAgentProviderConfig,
  reloadHostProvidersList,
  setAgentOfficialDisabled,
  toggleAgentProvider,
  useAgentProviderConfig,
  useAgentProviderPendingRows,
} from '@renderer/stores/agent-providers'
import { useHostScope } from '@renderer/stores/host-scope'
import { ensureProtocolBridge } from '@renderer/stores/protocol-bridge'
import {
  loadHostProviders,
  useHostProviders,
  useProvidersActions,
} from '@renderer/stores/providers'
import { VENDORS } from './agent-helpers'
import { AgentProviderRow } from './agent-provider-row'
import { ControlError, Pill, SetButton, SettingSwitch, Skel } from './controls'
import { openHostSettingsItem } from './host-sections'
import { AddProviderDialog, type AddProviderStart } from './providers/add-provider-dialog'
import { enabledModelsCount, formatNameList, protocolShortName } from './providers/helpers'
import { GroupLabel, Notice } from './rows'
import {
  DIALOG_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from './settings-dialog'
import { attachAgentProvidersGlide } from './settings-glide'

/** The line in place of the card for a harness that cannot take a model API, with its reason. */
function ModelApiReasonLine({ status }: { status: AgentStatus }) {
  const { t } = useTranslation('settings')
  if (!status.modelApiReason) return null
  return (
    <section className="k-group" aria-label={t('agents.modelProviders.title')}>
      <GroupLabel group={{ id: 'model-api', label: t('agents.modelProviders.title') }} />
      <p className="k-reading">
        {t(
          `agents.modelApiReasons.${status.modelApiReason}` as 'agents.modelApiReasons.vendor-gateway',
          {
            name: status.name,
            vendor: VENDORS[status.harnessId] ?? status.harnessName,
          },
        )}
      </p>
    </section>
  )
}

export function AgentModelProvidersSection({ status }: { status: AgentStatus }) {
  const { t } = useTranslation(['settings', 'common'])
  const { hostId, request } = useHostScope()
  const sources = useAgentProviderConfig(hostId, status.id)
  const { config } = sources
  // One that is off everywhere is on the providers page only.
  const providers = useMemo(
    () => sources.providers.filter((provider) => !provider.disabled),
    [sources.providers],
  )
  const pendingRows = useAgentProviderPendingRows(hostId, status.id)
  const libraryState = useHostProviders(hostId)
  const providerActions = useProvidersActions()

  const [discovered, setDiscovered] = useState<DiscoveredConfigProvider[]>([])
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [addState, setAddState] = useState<{ open: boolean; start: AddProviderStart }>({
    open: false,
    start: { kind: 'pick' },
  })
  const [importing, setImporting] = useState<DiscoveredConfigProvider | null>(null)
  const [error, setError] = useState<string | null>(null)

  const isRowBusy = (rowId: string) => (pendingRows[rowId] ?? 0) > 0

  const supported = supportsModelProviders(status.harnessId)
  const mountedRef = useRef(true)
  const discoverSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      discoverSeqRef.current += 1
    }
  }, [])

  useEffect(() => {
    if (!supported) return
    if (!libraryState.loaded && !libraryState.loading) {
      void loadHostProviders({ hostId, request })
    }
  }, [hostId, libraryState.loaded, libraryState.loading, request, supported])

  const boundProviderIdsKey = useMemo(
    () => config.bindings.map((b) => b.providerId).join(','),
    [config.bindings],
  )

  useEffect(() => {
    if (!supported || !boundProviderIdsKey) return
    void refreshHostProviderModels(hostId, boundProviderIdsKey.split(','))
  }, [hostId, supported, boundProviderIdsKey])

  const refreshDiscovered = useCallback(async () => {
    const seq = ++discoverSeqRef.current
    if (!supported) {
      if (mountedRef.current) setDiscovered([])
      return
    }
    try {
      const list = await request('providers.discover', { agentId: status.id })
      if (mountedRef.current && discoverSeqRef.current === seq) setDiscovered(list)
    } catch {
      if (mountedRef.current && discoverSeqRef.current === seq) setDiscovered([])
    }
  }, [request, status.id, supported])

  useEffect(() => {
    let active = true
    const seq = ++discoverSeqRef.current
    if (!supported) return
    void request('providers.discover', { agentId: status.id })
      .then((list) => {
        if (active && mountedRef.current && discoverSeqRef.current === seq) setDiscovered(list)
      })
      .catch(() => {
        if (active && mountedRef.current && discoverSeqRef.current === seq) setDiscovered([])
      })
    return () => {
      active = false
      discoverSeqRef.current += 1
    }
  }, [hostId, request, status.id, supported, config.bindings.length])

  const bindingById = useMemo(
    () => new Map(config.bindings.map((b) => [b.providerId, b])),
    [config.bindings],
  )

  const presets = useMemo(() => libraryState.presets?.presets ?? [], [libraryState.presets])
  const openAdd = (start: AddProviderStart = { kind: 'pick' }) => {
    if (!libraryState.presets && !libraryState.loading) {
      void loadHostProviders({ hostId, request })
    }
    setAddState({ open: true, start })
  }

  const announceAdded = (provider: ModelProvider) =>
    toast(
      t('providers.toast.providerAdded', {
        name: provider.name,
        count: enabledModelsCount(provider.models),
      }),
    )

  // The converter is downloaded the first time a provider that needs it is turned on.
  const ensureBridgeFor = (provider: ModelProvider, next: AgentProvidersConfig) => {
    const binding = next.bindings.find((b) => b.providerId === provider.id) ?? null
    if (binding && resolveProviderRoute(status.harnessId, provider, binding).kind === 'convert') {
      ensureProtocolBridge(hostId)
    }
  }

  const toggleOfficial = async (nextOn: boolean) => {
    setError(null)
    try {
      await setAgentOfficialDisabled(hostId, status.id, !nextOn, request)
    } catch (e: unknown) {
      setError(errorMessage(e))
    }
  }

  const toggleProvider = async (provider: ModelProvider, nextOn: boolean) => {
    setError(null)
    try {
      const next = await toggleAgentProvider(hostId, status.id, provider.id, nextOn, request)
      if (nextOn) ensureBridgeFor(provider, next)
    } catch (e: unknown) {
      setError(errorMessage(e))
    }
  }

  const patchBinding = async (
    provider: ModelProvider,
    patch: Omit<AgentProviderBindingUpdateInput, 'providerId'>,
  ) => {
    setError(null)
    try {
      const next = await patchAgentProviderBinding(hostId, status.id, provider.id, patch, request)
      if (patch.convert === true) ensureBridgeFor(provider, next)
    } catch (e: unknown) {
      setError(errorMessage(e))
    }
  }

  const anyNeedsConversion = useMemo(
    () =>
      supported &&
      providers.some((p) => {
        const route = resolveProviderRoute(status.harnessId, p, bindingById.get(p.id) ?? null)
        return (
          route.kind === 'convert' ||
          (route.kind === 'unavailable' && route.reason === 'conversion-disabled')
        )
      }),
    [bindingById, providers, status.harnessId, supported],
  )

  if (!supported) return status.modelApiReason ? <ModelApiReasonLine status={status} /> : null

  const officialDisabled = config.officialDisabled === true
  const isOfficialOpen = expandedId === AGENT_OFFICIAL_ROW_ID
  const isNativeProviders = usesModelProviders(status)
  const accountLabel =
    status.account && status.account.kind !== 'none' ? status.account.label.trim() : ''
  const accountEmail =
    status.account && status.account.kind !== 'none' ? (status.account.email?.trim() ?? '') : ''
  const officialNeedsSignIn =
    !isNativeProviders && status.signIn === 'required' && !accountLabel && !accountEmail
  const nativeProviderNames =
    status.providers
      ?.filter((p) => p.accounts.length > 0)
      .map((p) => p.name)
      .filter(Boolean) ??
    status.modelProviders?.map((p) => p.id).filter(Boolean) ??
    []
  const officialTitle = t(
    isNativeProviders
      ? 'agents.modelProviders.officialRow.nativeTitle'
      : 'agents.modelProviders.officialRow.officialTitle',
  )
  const officialBadge = t(
    isNativeProviders
      ? 'agents.modelProviders.officialRow.nativeBadge'
      : 'agents.modelProviders.officialRow.officialBadge',
  )
  const officialSummary = officialDisabled
    ? t(
        isNativeProviders
          ? 'agents.modelProviders.officialRow.disabledNativeSubtitle'
          : 'agents.modelProviders.officialRow.disabledSubtitle',
      )
    : isNativeProviders
      ? nativeProviderNames.length > 0
        ? nativeProviderNames.join(' · ')
        : t('agents.modelProviders.officialRow.nativeActiveSubtitle')
      : officialNeedsSignIn
        ? t('agents.modelProviders.officialRow.signedOutSubtitle')
        : [accountLabel ? joinPlanTier(accountLabel, status.account?.tier) : '', accountEmail]
            .filter(Boolean)
            .join(' · ') || t('agents.modelProviders.officialRow.signedInSubtitle')

  if (!sources.loaded) {
    return (
      <section className="kmp-sec" aria-label={t('agents.modelProviders.title')}>
        <div className="kmp-sec__h">
          <h2>{t('agents.modelProviders.title')}</h2>
        </div>
        {sources.error && !sources.loading ? (
          <Notice
            variant={sources.unsupported ? 'info' : 'error'}
            title={t('agents.modelProviders.readFailed.title')}
            action={
              <SetButton
                size="sm"
                onClick={() => void loadHostModelProviders(hostId, { force: true })}
              >
                {t('common:actions.retry')}
              </SetButton>
            }
          >
            {sources.unsupported ? t('agents.modelProviders.readFailed.tooOld') : sources.error}
          </Notice>
        ) : (
          <div className="kmp-card" role="status" aria-label={t('agents.modelProviders.reading')}>
            {[officialTitle, null, null].map((title, row) => (
              <div key={row} className="kmp-arow">
                <div className="kmp-arow__main kmp-arow__main--compact">
                  <Skel shape="mark" />
                  {title ? <b>{title}</b> : <Skel width={120} />}
                  <span className="kmp-arow__models">
                    {title && t('agents.modelProviders.reading')}
                  </span>
                  <span className="kmp-arow__end">
                    <Skel shape="switch" />
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    )
  }

  const officialRow = (
    <div
      key={AGENT_OFFICIAL_ROW_ID}
      className="kmp-arow"
      data-open={isOfficialOpen ? '' : undefined}
      data-off={officialDisabled ? '' : undefined}
    >
      <div
        className="kmp-arow__main"
        role="button"
        tabIndex={0}
        aria-expanded={isOfficialOpen}
        onClick={() =>
          setExpandedId((cur) => (cur === AGENT_OFFICIAL_ROW_ID ? null : AGENT_OFFICIAL_ROW_ID))
        }
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            setExpandedId((cur) => (cur === AGENT_OFFICIAL_ROW_ID ? null : AGENT_OFFICIAL_ROW_ID))
          }
        }}
      >
        <span className="kmp-arow__chev" aria-hidden="true">
          <Icon icon={isOfficialOpen ? ArrowDown01Icon : ArrowRight01Icon} size={13} />
        </span>
        <span className="kmp-arow__mark" aria-hidden="true">
          <AgentMark agent={status.id} size={20} hostId={hostId} />
        </span>
        <b>{officialTitle}</b>
        <span className="kmp-tag">{officialBadge}</span>
        <span className="kmp-arow__models" title={officialSummary}>
          {officialSummary}
        </span>
        <span className="kmp-arow__end" onClick={(e) => e.stopPropagation()}>
          {!officialDisabled && officialNeedsSignIn && (
            <Pill tone="attention">{t('agents.modelProviders.officialRow.notSignedInPill')}</Pill>
          )}
          <SettingSwitch
            label={officialTitle}
            checked={!officialDisabled}
            disabled={isRowBusy(AGENT_OFFICIAL_ROW_ID)}
            onChange={(next) => void toggleOfficial(next)}
          />
        </span>
      </div>
      {isOfficialOpen && (
        <div className="kmp-adv kmp-official-adv">
          <p>
            {t(
              isNativeProviders
                ? 'agents.modelProviders.officialRow.nativeExplain'
                : 'agents.modelProviders.officialRow.officialExplain',
            )}
          </p>
        </div>
      )}
    </div>
  )

  return (
    <>
      <section className="kmp-sec" aria-label={t('agents.modelProviders.title')}>
        <div className="kmp-sec__h">
          <h2>
            {t('agents.modelProviders.title')}
            <small>{t('agents.modelProviders.sectionSubtitle', { agent: status.name })}</small>
          </h2>
          <SetButton
            variant="ghost"
            size="sm"
            onClick={() => openHostSettingsItem(hostId, 'providers', null)}
          >
            {t('agents.modelProviders.manageLibrary')}
          </SetButton>
        </div>

        <ControlError error={error} wrap />

        {discovered.length > 0 && (
          <div className="kmp-note">
            <Icon icon={File01Icon} size={15} />
            <span className="kmp-note__t">
              {t('providers.discovered.agentStrip', {
                count: discovered.length,
                names: formatNameList([
                  ...new Set(discovered.map((d) => d.matchedPresetName || d.hostLabel)),
                ]),
              })}
            </span>
            <SetButton size="sm" onClick={() => setImporting(discovered[0]!)}>
              {t('providers.discovered.importButton')}
            </SetButton>
          </div>
        )}

        <div ref={attachAgentProvidersGlide} className="kmp-card kmp-glide">
          {officialRow}
          {providers.map((provider) => (
            <AgentProviderRow
              key={provider.id}
              status={status}
              provider={provider}
              binding={bindingById.get(provider.id) ?? null}
              hostId={hostId}
              open={expandedId === provider.id}
              busy={isRowBusy(provider.id)}
              onOpenChange={(open) => setExpandedId(open ? provider.id : null)}
              onToggle={(on) => void toggleProvider(provider, on)}
              onPatch={(patch) => void patchBinding(provider, patch)}
            />
          ))}
        </div>

        {providers.length === 0 && (
          <p className="kmp-agent-foot">
            <span>
              {t('agents.modelProviders.emptyLead')}
              <button type="button" className="kmp-link" onClick={() => openAdd()}>
                {t('agents.modelProviders.emptyAdd')}
              </button>
              {t('agents.modelProviders.emptyTail')}
            </span>
          </p>
        )}
        {anyNeedsConversion && (
          <p className="kmp-agent-foot">
            <Icon icon={Exchange01Icon} size={12} />
            {t('agents.modelProviders.conversionFootnote', { agent: status.name })}
          </p>
        )}
      </section>

      <AddProviderDialog
        open={addState.open}
        start={addState.start}
        presets={presets}
        existingProviders={sources.providers}
        fromAgentId={status.id}
        fromAgentOfficialOption={
          officialDisabled
            ? null
            : {
                isNativeProviders,
                defaultChecked: !isNativeProviders && status.signIn === 'required',
              }
        }
        onOpenChange={(next) => setAddState((prev) => ({ ...prev, open: next }))}
        onTest={providerActions.test}
        onCreate={async (input, opts) => {
          const added = await createAndBindAgentProvider(
            {
              createProvider: providerActions.createProvider,
              reloadProviders: () => reloadHostProvidersList(hostId),
              getBindings: () => getAgentProviderConfig(hostId, status.id).bindings,
              setSelected: (selections) =>
                bindAgentProvidersSelection(hostId, status.id, selections, request),
              applyAgentConfig: () => {},
              ensureBridge: ensureBridgeFor,
              disableOfficial: () => setAgentOfficialDisabled(hostId, status.id, true, request),
              reloadAgentConfig: () => reloadAgentProviderConfig(hostId, status.id),
            },
            {
              input,
              disableOfficial: opts?.disableOfficial === true,
              createdProvider: opts?.createdProvider ?? null,
            },
          )
          if (mountedRef.current) announceAdded(added)
          void providerActions
            .test({
              providerId: added.id,
              ...(input.balanceSpec !== undefined ? { balanceSpec: input.balanceSpec } : {}),
            })
            .then(() => providerActions.refresh())
            .catch(() => {})
          return added
        }}
      />

      {importing && (
        <ImportConfigProviderDialog
          open
          targetHostId={hostId}
          onOpenChange={(open) => {
            if (!open) setImporting(null)
          }}
          agentName={status.name}
          entry={importing}
          onImported={(provider) => {
            void reloadHostProvidersList(hostId)
            void reloadAgentProviderConfig(hostId, status.id)
            if (!mountedRef.current) return
            setImporting(null)
            announceAdded(provider)
            void refreshDiscovered()
          }}
        />
      )}
    </>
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
  targetHostId,
  onImport,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  agentName: string
  entry: DiscoveredConfigProvider
  onImported: (provider: ModelProvider) => void
  /** Host the discovered entry belongs to; prevents submitting to a different host after switch/fallback. */
  targetHostId?: string | null
  /** Optional host-guarded import executor; defaults to `providers.import` on the current host scope. */
  onImport?: (input: ProviderImportInput) => Promise<ProviderImportResult>
}) {
  const { t } = useTranslation(['settings', 'common'])
  const { hostId, request } = useHostScope()
  const [openedHostId] = useState<string | null>(() =>
    targetHostId !== undefined ? targetHostId : hostId,
  )
  const expectedHostId = targetHostId !== undefined ? targetHostId : openedHostId
  const targetMatches = hostId === expectedHostId
  const liveHostIdRef = useRef<string | null>(hostId)
  const mountedRef = useRef(true)
  const nameId = useId()
  const { providers } = useHostProviders(hostId)
  const defaultName =
    entry.matchedProviderName ??
    freeProviderName(entry.matchedPresetName ?? entry.configKey ?? entry.hostLabel, providers)
  const [name, setName] = useState(defaultName)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useLayoutEffect(() => {
    liveHostIdRef.current = hostId
  }, [hostId])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const handleImport = async (): Promise<void> => {
    if (!targetMatches || liveHostIdRef.current !== expectedHostId) {
      onOpenChange(false)
      return
    }
    setError(null)
    setSaving(true)
    try {
      const payload: ProviderImportInput = {
        agentId: entry.agentId,
        discoveredId: entry.id,
        name: name.trim() || defaultName,
        bindAgent: true,
      }
      const result = onImport ? await onImport(payload) : await request('providers.import', payload)
      onImported(result.provider)
    } catch (e: unknown) {
      if (mountedRef.current && liveHostIdRef.current === expectedHostId) {
        setError(errorMessage(e))
      }
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }

  const displayPath = compactHomePath(entry.sourceFile, entry.sourceFileName)
  const description = entry.matchedPresetName
    ? t('providers.discovered.dialog.descriptionRecognized', {
        agent: agentName,
        path: displayPath,
        preset: entry.matchedPresetName,
      })
    : t('providers.discovered.dialog.descriptionGeneric', {
        agent: agentName,
        path: displayPath,
      })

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
    <Dialog open={open && targetMatches} onOpenChange={onOpenChange}>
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
              <dd>{protocolShortName(entry.protocol)}</dd>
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
