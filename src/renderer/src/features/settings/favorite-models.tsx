import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  Add01Icon,
  Delete02Icon,
  DragDropVerticalIcon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  MAX_PINNED_MODELS,
  reorderPinnedModels,
  type AgentStatus,
  type AutoCompactRow,
} from '@shared/agent-host'
import {
  encodeProviderModelChoice,
  formatContextTokens,
  resolveProviderRoute,
  supportsModelProviders,
} from '@shared/agent-providers'
import { canonicalClaudeModel, isSyntheticClaudeGatewayAlias } from '@shared/agents'
import {
  AGY_AUTO_COMPACT_DEFAULT_PERCENT,
  AGY_AUTO_COMPACT_SINCE,
  AGY_AUTO_COMPACT_SPEC,
  hostSupportsAgyAutoCompact,
  takesAutoCompact,
  takesKettuAutoCompact,
  type CompactSpec,
} from '@shared/auto-compact'
import { offeredProviderModels, providerModelsCleared } from '@shared/providers'
import { antigravityAutoCompactThreshold, LIGHT_MODEL_CHARS } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import { CUSTOM_MODEL_TIERS, type CustomModelTier } from '@shared/workflow'
import {
  addWorkflowCustomModel,
  MAX_CUSTOM_MODELS_PER_AGENT,
  removeWorkflowCustomModel,
  setWorkflowCustomModelTier,
  validateCustomModelInput,
} from '@shared/workflow-custom-models'
import { Icon } from '@renderer/components/affect/app-shell'
import { ChooseModelsRows } from '@renderer/components/providers/choose-models'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { listedOrigins, ownModelEnds } from '@renderer/features/agents/model-origins'
import { useModelRefresh } from '@renderer/features/agents/use-model-refresh'
import { useModelsWithheld } from '@renderer/features/agents/use-models-withheld'
import {
  keptAs,
  modelLists,
  nameParts,
  rawChoiceModelId,
  resolveProviderModelName,
  shownValues,
} from '@renderer/features/session/composer/model-list'
import { ModelMark, ProviderModelMark } from '@renderer/features/session/composer/model-mark'
import { isSelect } from '@renderer/features/session/composer/options'
import { SortableGroup, SortableList } from '@renderer/features/sidebar/sortable-list'
import { mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useHostContext, useHostHas, useMaxPinnedModels } from '@renderer/lib/host-features'
import { isWeb } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import {
  optionsFailed,
  optionsLoaded,
  optionsOn,
  readHostAgentOptions,
  useAgentOptionsStore,
} from '@renderer/stores/agent-options'
import {
  clearedBoundProvidersFor,
  officialSourceOff,
  useAgentProviderConfig,
} from '@renderer/stores/agent-providers'
import { useHostScope } from '@renderer/stores/host-scope'
import { ValuePicker } from './auto-compact-rows'
import { useAutoCompactState } from './use-auto-compact'
import {
  ControlError,
  IconAction,
  SetButton,
  SetInput,
  SettingSelect,
  SettingSwitch,
  Skel,
} from './controls'
import { FAVORITE_MODELS_ROW, openHostSettingsRow } from './host-sections'
import { GroupLabel, RowGroup, RowShell } from './rows'
import { useApply } from './use-apply'

interface FavoriteModelItem {
  value: string
  /** Raw model id used to match per-model auto-compact rows (null for provider-prefixed choices). */
  compactKey: string | null
  /** The full model ID, for the row's tooltip. */
  modelId: string
  name: string
  short: string
  /** Under its name: where it comes from and its context length. */
  under: string
  /** The same below a heading that names the source. */
  underHeading: string
  sourceKey: string
  sourceLabel: string
  icon: ReactNode
}

const EMPTY_CUSTOM_MODELS: Partial<Record<AgentId, string[]>> = {}
const EMPTY_CUSTOM_MODEL_TIERS: Record<string, CustomModelTier> = {}
const EMPTY_SAVED_MODELS: readonly string[] = []

const DEFERRED_MODEL_ROW_CLASS =
  'k-row shrink-0 [contain-intrinsic-size:auto_48px] [content-visibility:auto] focus-within:[content-visibility:visible] hover:[content-visibility:visible]'

const JUST_NOW_MS = 60_000

/** Why whole vendors are missing from the agent's models, with the way to its proxy. */
function WithheldNote({ status }: { status: AgentStatus }) {
  const { t } = useTranslation('composer')
  const { hostId } = useHostScope()
  if (!useModelsWithheld(hostId, status)) return null
  return (
    <p className="k-models-full pt-1.5">
      {t('agentPicker.withheld.hint', { agent: status.harnessName })}{' '}
      <button
        type="button"
        className="k-link"
        onClick={() => openHostSettingsRow(hostId, 'agents', status.id, 'proxy')}
      >
        {t('agentPicker.withheld.open')}
      </button>
    </p>
  )
}

/** Reads the agent's own models again, and says when they were read. */
function ReadModelsAgain({ status, readAt }: { status: AgentStatus; readAt: number | undefined }) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const now = useNow()
  const models = useModelRefresh(hostId, status)
  if (!models) return null
  const read = !readAt
    ? null
    : now - readAt < JUST_NOW_MS
      ? t('providers.models.updatedNow')
      : t('providers.models.updatedAgo', { ago: mediumAgo(readAt, now) })
  return (
    <IconAction
      label={[t('providers.models.update'), read].filter(Boolean).join(' · ')}
      icon={RefreshIcon}
      busy={models.phase === 'turning'}
      onClick={models.refresh}
    />
  )
}

/**
 * Unified Settings › Agents › [Agent] › Models table:
 * combines Menu home pinning/reordering , per-model Auto-compact window pickers, and
 * user-added custom/relay model IDs inside one card.
 */
export const FavoriteModelsGroup = memo(
  function FavoriteModelsGroup({ status }: { status: AgentStatus }) {
    const { t } = useTranslation('settings')
    const { hostId, request, useInfoStore, useSettingsStore } = useHostScope()
    const remote = isWeb || hostId !== null
    const onHost = useHostContext()
    const hostName = onHost.host ?? ''
    const hostVersion = useInfoStore((s) => s.info?.version)
    const settable = useHostHas('pinnedModels') === true
    const maxPinned = useMaxPinnedModels()
    const hasHarnessCompact = takesAutoCompact(status.id)
    const hasKettuCompact = takesKettuAutoCompact(status.id)
    const agyCompactSupported = !hasKettuCompact || hostSupportsAgyAutoCompact(hostVersion, remote)
    const hasCompact = hasHarnessCompact || hasKettuCompact
    const compact = useAutoCompactState(status, hasHarnessCompact)
    const agyCompactThreshold = useSettingsStore((s) =>
      hasKettuCompact ? antigravityAutoCompactThreshold(s.settings) : null,
    )
    const claude = status.harnessId === 'claude-code'

    const entry = useAgentOptionsStore((s) => optionsOn(s, hostId)[status.id])
    const loaded = useAgentOptionsStore((s) => optionsLoaded(s, hostId))
    const optionsUnread = useAgentOptionsStore((s) => !entry && optionsFailed(s, hostId))
    const sources = useAgentProviderConfig(hostId, status.id)
    const { providers, config: providerConfig } = sources
    // Which models are offered is not known until the host sent its providers, if it has any.
    const sourcesKnown =
      sources.loaded || sources.unsupported === true || !supportsModelProviders(status.harnessId)
    const officialDisabled = officialSourceOff(sources, status)

    const cleared = clearedBoundProvidersFor(status.harnessId, providerConfig, providers)

    const customModels = useSettingsStore(
      (s) => s.settings.workflow.customModels ?? EMPTY_CUSTOM_MODELS,
    )
    const customModelTiers = useSettingsStore(
      (s) => s.settings.workflow.customModelTiers ?? EMPTY_CUSTOM_MODEL_TIERS,
    )
    const savedCustomIds = customModels[status.id] ?? EMPTY_SAVED_MODELS
    const [applySettings, customError] = useApply()
    const [addingId, setAddingId] = useState(false)
    const [customDraft, setCustomDraft] = useState('')

    useEffect(() => {
      if (hostId === null || loaded) return
      readHostAgentOptions(hostId).catch((e: unknown) =>
        console.warn(`Could not read the agents' models: ${errorMessage(e)}`),
      )
    }, [hostId, loaded])

    const stored = entry?.pinned
    const [sent, setSent] = useState<{
      over: readonly string[] | undefined
      next: string[]
    } | null>(null)
    const [error, setError] = useState<string | null>(null)
    const pinned = sent && sent.over === stored ? sent.next : stored
    const choices = entry?.config.find((o) => o.category === 'model' && isSelect(o))?.choices
    const lists = useMemo(
      () => (choices?.length ? modelLists(choices, undefined) : null),
      [choices],
    )

    // A favorite saved under another value of its model is that model's row.
    const pinnedRows = useMemo(() => shownValues(choices ?? [], pinned ?? []), [choices, pinned])

    const allItems = useMemo<FavoriteModelItem[]>(() => {
      const items: FavoriteModelItem[] = []
      if (!sourcesKnown) return items
      const enabledProviders = supportsModelProviders(status.harnessId)
        ? providerConfig.bindings
            .map((binding) => {
              const provider = providers.find((p) => p.id === binding.providerId)
              if (!provider) return null
              const route = resolveProviderRoute(status.harnessId, provider, binding)
              if (route.kind === 'unavailable' || providerModelsCleared(provider)) return null
              return { provider, binding }
            })
            .filter((item): item is NonNullable<typeof item> => item !== null)
        : []

      const origins = listedOrigins({
        lists: officialDisabled ? null : lists,
        account: status.account,
        ownName: t('agents.modelProviders.officialDefault'),
        bound: enabledProviders,
      })
      const where = (value: string, ends: string) => {
        const origin = origins.get(value)
        return {
          under: [origin?.line, ends].filter(Boolean).join(' · '),
          underHeading: [origin?.upstream, ends].filter(Boolean).join(' · '),
          sourceKey: origin?.sourceId ?? '',
          sourceLabel: origin?.source ?? '',
        }
      }

      if (!officialDisabled && lists) {
        for (const read of lists.all) {
          const { name, short } = nameParts(read)
          const normalizedCompact = claude ? canonicalClaudeModel(read.value) : read.value
          const compactKey =
            claude && isSyntheticClaudeGatewayAlias(normalizedCompact) ? null : normalizedCompact
          items.push({
            value: read.value,
            compactKey,
            modelId: rawChoiceModelId(read.choice),
            name,
            short,
            ...where(read.value, ownModelEnds(read, status.account)),
            icon: <ModelMark read={read} agentId={status.id} />,
          })
        }
      }

      for (const { provider, binding } of enabledProviders) {
        const candidates = offeredProviderModels(provider)
        if (candidates.length === 0 && binding.mainModel?.trim()) {
          candidates.push({
            id: binding.mainModel.trim(),
            name: binding.mainModel.trim(),
            contextWindow: null,
            price: null,
            enabled: true,
            source: 'custom',
          })
        }
        for (const model of candidates) {
          const displayName = resolveProviderModelName(model.id, model.name, lists?.all)
          const ctx = model.contextWindow ? formatContextTokens(model.contextWindow) : ''
          const value = encodeProviderModelChoice(provider.id, model.id)
          items.push({
            value,
            compactKey: null,
            modelId: model.id,
            name: displayName,
            short: displayName,
            ...where(value, ctx),
            icon: (
              <ProviderModelMark
                modelId={model.id}
                modelName={displayName}
                providerName={provider.name}
                providerIcon={provider.icon}
                presetId={provider.presetId}
                isLocal={provider.isLocal}
              />
            ),
          })
        }
      }

      return items
    }, [
      claude,
      lists,
      providerConfig.bindings,
      officialDisabled,
      providers,
      sourcesKnown,
      status.account,
      status.harnessId,
      status.id,
      t,
    ])

    const compactRowByModel = useMemo(() => {
      const map = new Map<string, AutoCompactRow>()
      for (const row of compact.rows) {
        map.set(row.model, row)
      }
      return map
    }, [compact.rows])

    const { favorites, values, others, showSourceHeaders, otherGroups } = useMemo(() => {
      const byValue = new Map(allItems.map((item) => [item.value, item]))
      const nextFavorites = pinnedRows
        .flatMap((v) => byValue.get(v) ?? [])
        .slice(0, MAX_PINNED_MODELS)
      const favoriteSet = new Set(nextFavorites.map((item) => item.value))
      const nextOthers = allItems.filter((item) => !favoriteSet.has(item.value))
      const distinctSources = new Set(allItems.map((item) => item.sourceKey)).size
      const grouped = distinctSources > 1

      const groups: Array<{ key: string; label: string; items: FavoriteModelItem[] }> = []
      if (grouped) {
        const bySource = new Map<
          string,
          { key: string; label: string; items: FavoriteModelItem[] }
        >()
        for (const item of nextOthers) {
          let group = bySource.get(item.sourceKey)
          if (!group) {
            group = { key: item.sourceKey, label: item.sourceLabel, items: [] }
            bySource.set(item.sourceKey, group)
            groups.push(group)
          }
          group.items.push(item)
        }
      }

      return {
        favorites: nextFavorites,
        values: nextFavorites.map((item) => item.value),
        others: nextOthers,
        showSourceHeaders: grouped,
        otherGroups: groups,
      }
    }, [allItems, pinnedRows])

    // The host was read and keeps nothing for the agent yet, so it has no favorite to lose.
    const unkept = loaded && !entry && !optionsUnread
    const latest = useRef({ stored, pinned, values, unkept, choices })
    useLayoutEffect(() => {
      latest.current = { stored, pinned, values, unkept, choices }
    }, [stored, pinned, values, unkept, choices])

    const save = useCallback((next: string[], send: () => Promise<void>) => {
      setError(null)
      setSent({ over: latest.current.stored, next })
      send().catch((e: unknown) => {
        setSent(null)
        setError(errorMessage(e))
      })
    }, [])

    const reset = () =>
      save([], () => request('agents.setPinnedModels', { agentId: status.id, models: [] }))

    const handleToggle = useCallback(
      (value: string, add: boolean) => {
        const { pinned: all = [], choices: offered = [] } = latest.current
        // The favorite may be saved under another value of its model, or under both.
        const saved = keptAs(offered, all, value)
        const current = all.filter((v) => v !== value && !saved.includes(v))
        const next = add ? [...current, value] : current
        const sends = add || saved.length === 0 ? [value] : saved
        // Only the one model is sent, so favorites this list does not show or know of stay.
        save(next, () =>
          latest.current.unkept
            ? request('agents.setPinnedModels', { agentId: status.id, models: next })
            : Promise.all(
                sends.map((model) =>
                  request('agents.pinModel', { agentId: status.id, model, pinned: add }),
                ),
              ).then(() => undefined),
        )
      },
      [request, save, status.id],
    )

    const move = useCallback(
      (_from: number, to: number, value: string) => {
        const { pinned: all = [], values: shown, choices: offered = [] } = latest.current
        if (!shown.includes(value)) return
        const order = shown.filter((v) => v !== value)
        order.splice(to, 0, value)
        const next = reorderPinnedModels(
          all,
          order.flatMap((row) => keptAs(offered, all, row)),
        )
        save(next, () =>
          request('agents.setPinnedModels', { agentId: status.id, models: next, reorder: true }),
        )
      },
      [request, save, status.id],
    )

    const customValidation = validateCustomModelInput(customDraft, savedCustomIds)
    const customInputMessage =
      customValidation.issue === 'duplicate'
        ? t('agents.workflow.customModels.alreadyAdded')
        : customValidation.issue === 'too_long'
          ? t('agents.workflow.customModels.tooLong', { max: LIGHT_MODEL_CHARS })
          : customValidation.issue === 'invalid_chars'
            ? t('agents.workflow.customModels.invalidId')
            : customValidation.issue === 'limit_reached'
              ? t('agents.workflow.customModels.limitReached', {
                  max: MAX_CUSTOM_MODELS_PER_AGENT,
                })
              : null

    const submitCustomId = () => {
      const res = addWorkflowCustomModel(customModels, status.id, customDraft)
      if (!res.added) return
      applySettings({ workflow: { customModels: res.next } })
      setCustomDraft('')
      setAddingId(false)
    }

    const removeCustomId = (model: string) => {
      applySettings({
        workflow: removeWorkflowCustomModel(customModels, customModelTiers, status.id, model),
      })
    }

    const updateCustomTier = (model: string, tier: CustomModelTier | null) => {
      applySettings({
        workflow: {
          customModelTiers: setWorkflowCustomModelTier(customModelTiers, status.id, model, tier),
        },
      })
    }

    const showPinColumn = settable && allItems.length > 0
    const showCustomIds = status.id !== 'fake-agent'
    if (!showPinColumn && !hasCompact && !showCustomIds) return null

    const pinnedCount = pinned?.length ?? 0
    const full = pinnedCount >= maxPinned
    const fullText =
      maxPinned < MAX_PINNED_MODELS
        ? t('agents.favorites.fullOldHost', { count: maxPinned, max: MAX_PINNED_MODELS })
        : t('agents.favorites.full', { count: maxPinned })
    const showCompactCol = hasCompact
    const perModelCompact =
      hasHarnessCompact && compact.perModel && compact.settings !== null && compact.spec !== null
    const compactName = hasKettuCompact ? t('agents.autoCompact.name') : compact.name
    const compactDescription = hasKettuCompact
      ? t('agents.autoCompact.description.kettuIdle')
      : compact.description
    const agyCompactOlderNote =
      hasKettuCompact && !agyCompactSupported
        ? t(hostName ? 'agents.autoCompact.older' : 'agents.autoCompact.olderGeneric', {
            host: hostName,
            version: AGY_AUTO_COMPACT_SINCE,
          })
        : null
    const autoLabel = hasKettuCompact
      ? t('agents.autoCompact.off')
      : t('agents.claudeSettings.auto')
    const sameAsAllLabel =
      compact.settings?.all === null && compact.settings?.allOther === null
        ? t('agents.claudeSettings.auto')
        : t('agents.claudeSettings.compact.sameAsAll')

    const tierOptions: { value: CustomModelTier | ''; label: string }[] = [
      { value: '', label: t('agents.workflow.customModels.tier.unset') },
      ...CUSTOM_MODEL_TIERS.map((tier) => ({
        value: tier,
        label: t(`agents.workflow.customModels.tier.${tier}`),
      })),
    ]

    const groupTitle = showPinColumn ? t('agents.favorites.name') : t('agents.models.group')
    const groupDesc = showPinColumn
      ? t('agents.models.description')
      : hasCompact
        ? compactDescription
        : t('agents.models.customOnlyDescription')

    const renderCompactCell = (compactKey: string | null, labelName: string) => {
      if (!showCompactCol) return null
      if (!perModelCompact || !compactKey || !compact.spec) {
        return (
          <span className="k-models-dash" aria-hidden>
            —
          </span>
        )
      }
      const existing = compactRowByModel.get(compactKey)
      return (
        <ValuePicker
          spec={compact.spec}
          value={existing?.value ?? null}
          other={existing?.other ?? null}
          auto={sameAsAllLabel}
          label={`${compact.name}: ${labelName}`}
          disabled={compact.busy}
          onChange={(value) => compact.write(compactKey, value)}
        />
      )
    }

    return (
      <section className="k-group" aria-label={groupTitle}>
        <div data-setting-row={FAVORITE_MODELS_ROW}>
          <GroupLabel
            group={{
              id: FAVORITE_MODELS_ROW,
              label: groupTitle,
              description: groupDesc,
              ...(showPinColumn && { count: `${pinnedCount} / ${maxPinned}` }),
              actions: (!officialDisabled || showPinColumn) && (
                <>
                  {!officialDisabled && (
                    <ReadModelsAgain status={status} readAt={entry?.observedAt} />
                  )}
                  {showPinColumn && (
                    <SetButton variant="ghost" disabled={pinnedCount === 0} onClick={reset}>
                      {t('agents.favorites.reset')}
                    </SetButton>
                  )}
                </>
              ),
            }}
          />
          {showPinColumn && (
            <p role="status" className="k-models-full">
              {full && fullText}
            </p>
          )}
          {!officialDisabled && <WithheldNote status={status} />}
        </div>
        <RowGroup>
          {(showPinColumn || showCompactCol) && (
            <div
              className="k-models-head"
              data-pin={showPinColumn || undefined}
              data-compact={showCompactCol || undefined}
            >
              <span>{t('agents.models.columns.model')}</span>
              {showPinColumn && <span>{t('agents.models.columns.menuHome')}</span>}
              {showCompactCol && <span>{t('agents.models.columns.autoCompact')}</span>}
            </div>
          )}

          {hasCompact && (
            <RowShell id="auto-compact">
              <div
                className="k-models-row"
                data-pin={showPinColumn || undefined}
                data-compact="true"
              >
                <div className="k-models-row__main">
                  <span aria-hidden className="k-sort-gap" />
                  <span className="ui-sg-label">
                    <b>{t('agents.claudeSettings.compact.all')}</b>
                    <small>{compactDescription}</small>
                    {agyCompactOlderNote && <small>{agyCompactOlderNote}</small>}
                  </span>
                </div>
                {showPinColumn && (
                  <span className="k-models-row__pin">
                    <span className="k-models-dash" aria-hidden>
                      —
                    </span>
                  </span>
                )}
                <span className="k-models-row__compact">
                  {hasKettuCompact ? (
                    <ValuePicker
                      spec={AGY_AUTO_COMPACT_SPEC}
                      value={
                        agyCompactSupported ? agyCompactThreshold : AGY_AUTO_COMPACT_DEFAULT_PERCENT
                      }
                      other={null}
                      auto={autoLabel}
                      label={`${compactName}: ${t('agents.claudeSettings.compact.all')}`}
                      disabled={!agyCompactSupported}
                      onChange={(value) => {
                        if (!agyCompactSupported) return
                        applySettings({
                          agents: {
                            antigravity: { autoCompactThreshold: value === null ? false : value },
                          },
                        })
                      }}
                    />
                  ) : compact.read.state === 'loading' ? (
                    <Skel width={120} shape="field" />
                  ) : compact.settings && compact.spec ? (
                    <ValuePicker
                      spec={compact.spec}
                      value={compact.settings.all}
                      other={compact.settings.allOther}
                      auto={autoLabel}
                      label={`${compactName}: ${t('agents.claudeSettings.compact.all')}`}
                      disabled={compact.busy}
                      onChange={(value) => compact.write(null, value)}
                    />
                  ) : null}
                </span>
              </div>
            </RowShell>
          )}

          {showPinColumn && favorites.length > 0 && (
            <SortableList className="k-sort-rows" onMove={move}>
              {favorites.map((item, index) => (
                <SortableGroup
                  key={item.value}
                  id={item.value}
                  index={index}
                  disabled={false}
                  className="k-sort-row"
                >
                  {(handleRef) => (
                    <RowShell>
                      <ModelLine
                        item={item}
                        on
                        handleRef={handleRef}
                        showCompactCol={showCompactCol}
                        compactCell={renderCompactCell(item.compactKey, item.name)}
                        onToggle={handleToggle}
                      />
                    </RowShell>
                  )}
                </SortableGroup>
              ))}
            </SortableList>
          )}

          {showPinColumn &&
            (showSourceHeaders
              ? otherGroups.map((group) => (
                  <div key={group.key} className="kmp-fav-group">
                    <div className="kmp-fav-group__h">
                      <span>{group.label}</span>
                      <small>{group.items.length}</small>
                    </div>
                    {group.items.map((item) => (
                      <div key={item.value} className={DEFERRED_MODEL_ROW_CLASS}>
                        <ModelLine
                          item={item}
                          headed
                          on={false}
                          full={full}
                          fullText={fullText}
                          showCompactCol={showCompactCol}
                          compactCell={renderCompactCell(item.compactKey, item.name)}
                          onToggle={handleToggle}
                        />
                      </div>
                    ))}
                  </div>
                ))
              : others.map((item) => (
                  <div key={item.value} className={DEFERRED_MODEL_ROW_CLASS}>
                    <ModelLine
                      item={item}
                      on={false}
                      full={full}
                      fullText={fullText}
                      showCompactCol={showCompactCol}
                      compactCell={renderCompactCell(item.compactKey, item.name)}
                      onToggle={handleToggle}
                    />
                  </div>
                )))}

          {savedCustomIds.map((modelId) => {
            const tier = customModelTiers[`${status.id}:${modelId}`] ?? null
            const compactTarget = claude ? canonicalClaudeModel(modelId) : modelId
            const canCompactCustom =
              perModelCompact && !(claude && isSyntheticClaudeGatewayAlias(compactTarget))
            return (
              <RowShell key={`custom:${modelId}`}>
                <div
                  className="k-models-row"
                  data-pin="true"
                  data-custom="true"
                  data-compact={showCompactCol || undefined}
                >
                  <div className="k-models-row__main">
                    <span aria-hidden className="k-sort-gap" />
                    <span className="k-model-id-tag">ID</span>
                    <span className="ui-sg-label">
                      <b className="k-mono" title={modelId}>
                        {modelId}
                      </b>
                    </span>
                  </div>
                  <span className="k-models-row__pin">
                    <SettingSelect<CustomModelTier | ''>
                      label={t('agents.workflow.customModels.tierLabel', { model: modelId })}
                      value={tier ?? ''}
                      options={tierOptions}
                      onChange={(next) => updateCustomTier(modelId, next === '' ? null : next)}
                    />
                  </span>
                  <span className="k-models-row__compact k-models-row__custom-end">
                    {showCompactCol &&
                      (canCompactCustom && compact.spec ? (
                        <CompactCustomPicker
                          spec={compact.spec}
                          row={compactRowByModel.get(compactTarget)}
                          auto={sameAsAllLabel}
                          label={`${compact.name}: ${modelId}`}
                          disabled={compact.busy}
                          onChange={(value) => compact.write(compactTarget, value)}
                        />
                      ) : (
                        <span className="k-models-dash" aria-hidden>
                          —
                        </span>
                      ))}
                    <IconAction
                      label={t('agents.workflow.customModels.remove')}
                      icon={Delete02Icon}
                      danger
                      onClick={() => removeCustomId(modelId)}
                    />
                  </span>
                </div>
              </RowShell>
            )
          })}

          {optionsUnread && !officialDisabled && (
            <RowShell id="models-unread">
              <p role="status" className="k-row-note" data-wrap="">
                {t('agents.models.readFailed')}
              </p>
            </RowShell>
          )}

          {cleared.length > 0 && (
            <RowShell id="cleared-providers">
              <ChooseModelsRows providers={cleared} hostId={hostId} className="py-1.5" />
            </RowShell>
          )}

          {showCustomIds && (
            <RowShell id="workflow-custom-models">
              <div className="k-models-custom-foot">
                <div className="ui-sg-row">
                  <span className="ui-sg-label">
                    <b>{t('agents.models.customIds.name')}</b>
                    <small>{t('agents.models.customIds.description')}</small>
                  </span>
                  <span className="ui-sg-control">
                    {!addingId && (
                      <SetButton
                        variant="secondary"
                        size="sm"
                        icon={<Icon icon={Add01Icon} size={13} />}
                        onClick={() => setAddingId(true)}
                      >
                        {t('agents.models.customIds.addButton')}
                      </SetButton>
                    )}
                  </span>
                </div>
                {addingId && (
                  <form
                    className="k-models-custom-form"
                    onSubmit={(event) => {
                      event.preventDefault()
                      submitCustomId()
                    }}
                  >
                    <SetInput
                      value={customDraft}
                      autoFocus
                      spellCheck={false}
                      autoComplete="off"
                      placeholder={t('agents.workflow.customModels.placeholder')}
                      aria-label={t('agents.workflow.customModels.modelLabel')}
                      className="k-mono k-input--wide"
                      onChange={(event) => setCustomDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          event.preventDefault()
                          setAddingId(false)
                          setCustomDraft('')
                        }
                      }}
                    />
                    <SetButton
                      type="submit"
                      variant="primary"
                      size="sm"
                      disabled={customValidation.issue !== null}
                    >
                      {t('agents.workflow.customModels.add')}
                    </SetButton>
                    <SetButton
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setAddingId(false)
                        setCustomDraft('')
                      }}
                    >
                      {t('remote.relay.own.cancel')}
                    </SetButton>
                  </form>
                )}
                {addingId && customInputMessage && (
                  <p role="status" className="k-models-custom-err">
                    {customInputMessage}
                  </p>
                )}
              </div>
            </RowShell>
          )}
        </RowGroup>
        {(error || compact.note || customError) && (
          <div className="ui-sg-hint">
            <ControlError error={error ?? compact.note ?? customError} wrap />
          </div>
        )}
      </section>
    )
  },
  (prev, next) =>
    prev.status.id === next.status.id &&
    prev.status.harnessId === next.status.harnessId &&
    prev.status.account?.kind === next.status.account?.kind &&
    prev.status.account?.label === next.status.account?.label,
)

function CompactCustomPicker({
  spec,
  row,
  auto,
  label,
  disabled,
  onChange,
}: {
  spec: CompactSpec
  row: AutoCompactRow | undefined
  auto: string
  label: string
  disabled: boolean
  onChange: (value: number | null) => void
}) {
  return (
    <ValuePicker
      spec={spec}
      value={row?.value ?? null}
      other={row?.other ?? null}
      auto={auto}
      label={label}
      disabled={disabled}
      onChange={onChange}
    />
  )
}

/** A model's row inside the Models table: drag handle, icon, name, Menu home switch, auto-compact picker. */
const ModelLine = memo(function ModelLine({
  item,
  headed = false,
  on,
  full = false,
  fullText,
  showCompactCol,
  compactCell,
  handleRef,
  onToggle,
}: {
  item: FavoriteModelItem
  /** Whether it stands below a heading that names its source. */
  headed?: boolean
  on: boolean
  full?: boolean
  fullText?: string
  showCompactCol: boolean
  compactCell: ReactNode
  handleRef?: (element: Element | null) => void
  onToggle: (value: string, add: boolean) => void
}) {
  const { t } = useTranslation('settings')
  const under = headed ? item.underHeading : item.under
  const fullName = [item.under, item.name].filter(Boolean).join(' · ')
  const move = t('agents.favorites.move', { name: fullName })
  const control = (
    <SettingSwitch
      label={fullName}
      checked={on}
      disabled={full}
      onChange={() => onToggle(item.value, !on)}
    />
  )
  return (
    <div className="k-models-row" data-pin="true" data-compact={showCompactCol || undefined}>
      <div className="k-models-row__main">
        {handleRef ? (
          <button
            ref={handleRef}
            type="button"
            className="k-sort-handle"
            aria-label={move}
            title={move}
          >
            <Icon icon={DragDropVerticalIcon} size={16} />
          </button>
        ) : (
          <span aria-hidden className="k-sort-gap" />
        )}
        <span className="k-sort-icon" aria-hidden>
          {item.icon}
        </span>
        <span className="ui-sg-label" title={item.modelId}>
          <b>{item.short}</b>
          {under && <small>{under}</small>}
        </span>
      </div>
      <span className="k-models-row__pin">
        {full ? (
          <Tooltip>
            <TooltipTrigger render={<span className="flex" />}>{control}</TooltipTrigger>
            <TooltipContent>{fullText}</TooltipContent>
          </Tooltip>
        ) : (
          control
        )}
      </span>
      {showCompactCol && <span className="k-models-row__compact">{compactCell}</span>}
    </div>
  )
})
