// Shared family-row model picker: one row per family, color-only selection chips (no checkmarks),
// folding for large catalogs and multi-vendor aggregators, search + All/Selected/New tabs, hover details.

import { useMemo, useState, type ReactNode } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  PencilEdit02Icon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ProviderModel } from '@shared/providers'
import { resolveModelRowAction } from '@shared/provider-model-display'
import { Icon } from '@renderer/components/affect/app-shell'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import {
  filterProviderModels,
  formatContextWindow,
  formatModelPriceAmount,
  groupModelsByVendor,
  groupModelsIntoFamilies,
  type ModelChipItem,
  type ModelFamilyGroup,
  type ModelPickerFilterTab,
  type ModelVendorGroup,
} from './helpers'

const DEFAULT_VISIBLE_FAMILIES = 7
const DEFAULT_VISIBLE_VENDORS = 7
const DEFAULT_VENDOR_VISIBLE_FAMILIES = 3

export interface ModelFamilyPickerProps {
  models: readonly ProviderModel[]
  defaultBrandKey?: string | null
  compact?: boolean
  showLegend?: boolean
  /** Always show toolbar (filter + tabs) even for medium lists; auto-shown when models > 6. */
  showToolbar?: boolean
  query?: string
  onQueryChange?: (query: string) => void
  tab?: ModelPickerFilterTab
  onTabChange?: (tab: ModelPickerFilterTab) => void
  onToggleModel: (modelId: string, nextEnabled: boolean) => void
  onBatchSetEnabled: (modelIds: readonly string[], nextEnabled: boolean) => void
  onBatchInvert?: (modelIds: readonly string[]) => void
  /** Optional hook to edit context length / metadata on a model (e.g., unknown context dot). */
  onEditModel?: (model: ProviderModel) => void
}

function highlightMatch(label: string, query: string): ReactNode {
  if (!query) return label
  const idx = label.toLowerCase().indexOf(query.toLowerCase())
  if (idx < 0) return label
  return (
    <>
      {label.slice(0, idx)}
      <mark>{label.slice(idx, idx + query.length)}</mark>
      {label.slice(idx + query.length)}
    </>
  )
}

export function ModelFamilyPicker({
  models,
  defaultBrandKey = null,
  compact = false,
  showLegend = false,
  showToolbar,
  query: controlledQuery,
  onQueryChange,
  tab: controlledTab,
  onTabChange,
  onToggleModel,
  onBatchSetEnabled,
  onBatchInvert,
  onEditModel,
}: ModelFamilyPickerProps) {
  const { t } = useTranslation('settings')
  const [uncontrolledQuery, setUncontrolledQuery] = useState('')
  const [uncontrolledTab, setUncontrolledTab] = useState<ModelPickerFilterTab>('all')
  const query = controlledQuery ?? uncontrolledQuery
  const setQuery = onQueryChange ?? setUncontrolledQuery
  const tab = controlledTab ?? uncontrolledTab
  const setTab = onTabChange ?? setUncontrolledTab
  const [expandedAllFamilies, setExpandedAllFamilies] = useState(false)
  const [expandedAllVendors, setExpandedAllVendors] = useState(false)
  const [vendorOpenMap, setVendorOpenMap] = useState<Record<string, boolean>>({})
  const [vendorExpandedFamilies, setVendorExpandedFamilies] = useState<Record<string, boolean>>({})
  const [hovered, setHovered] = useState<{ item: ModelChipItem; top: number; left: number } | null>(
    null,
  )

  const totalCount = models.length
  const selectedCount = useMemo(() => models.filter((m) => m.enabled).length, [models])
  const newCount = useMemo(() => models.filter((m) => m.isNew).length, [models])
  const effectiveTab: ModelPickerFilterTab = tab === 'new' && newCount === 0 ? 'all' : tab
  const trimmedQuery = query.trim()

  const filteredModels = useMemo(
    () => filterProviderModels(models, trimmedQuery, effectiveTab),
    [models, effectiveTab, trimmedQuery],
  )

  const vendorGroups = useMemo(
    () => (trimmedQuery ? null : groupModelsByVendor(filteredModels, defaultBrandKey)),
    [filteredModels, defaultBrandKey, trimmedQuery],
  )
  const flatFamilies = useMemo(
    () => (vendorGroups ? [] : groupModelsIntoFamilies(filteredModels, defaultBrandKey)),
    [filteredModels, defaultBrandKey, vendorGroups],
  )

  const needsToolbar = showToolbar ?? totalCount > 6

  const toggleFamily = (family: ModelFamilyGroup) => {
    const allSelected = family.items.every((i) => i.model.enabled)
    onBatchSetEnabled(
      family.items.map((i) => i.model.id),
      !allSelected,
    )
  }

  const showChipTooltip = (item: ModelChipItem, el: HTMLElement) => {
    const body = el.closest('.kmp-m3-body')
    if (!body) return
    const bRect = body.getBoundingClientRect()
    const cRect = el.getBoundingClientRect()
    setHovered({
      item,
      top: cRect.bottom - bRect.top + 6,
      left: Math.min(Math.max(8, cRect.left - bRect.left), Math.max(8, bRect.width - 250)),
    })
  }

  const renderChip = (item: ModelChipItem) => {
    const { model } = item
    const rowAction = resolveModelRowAction(model, Boolean(onEditModel))
    const showCtxInline = !compact && rowAction.contextLabel !== null
    const showPriceInline = rowAction.priceLabel !== null && (!compact || rowAction.showEditAction)
    const modelLabel = model.name || model.id

    if (!rowAction.showEditAction) {
      const dot = model.isNew ? 'new' : model.contextWindow === null ? 'unknown' : ''
      return (
        <button
          key={model.id}
          type="button"
          className="kmp-chip"
          aria-pressed={model.enabled}
          onClick={() => onToggleModel(model.id, !model.enabled)}
          onMouseEnter={(e) => showChipTooltip(item, e.currentTarget)}
          onMouseLeave={() =>
            setHovered((prev) => (prev?.item.model.id === model.id ? null : prev))
          }
        >
          <span>{highlightMatch(item.variant, trimmedQuery)}</span>
          {showPriceInline && <span className="kmp-chip__price">{rowAction.priceLabel}</span>}
          {dot && <i data-dot={dot} aria-hidden="true" />}
        </button>
      )
    }

    const isFillCtx = rowAction.editKind === 'fill-context'
    const editAriaLabel = isFillCtx
      ? t('providers.detail.models.fillContextModel', { model: modelLabel })
      : t('providers.detail.models.editModel', { model: modelLabel })
    const editTitle = isFillCtx
      ? t('providers.detail.models.fillContext')
      : t('providers.detail.models.edit')

    return (
      <span
        key={model.id}
        className="kmp-chip-group"
        data-selected={model.enabled ? '' : undefined}
        onMouseEnter={(e) => showChipTooltip(item, e.currentTarget)}
        onMouseLeave={() => setHovered((prev) => (prev?.item.model.id === model.id ? null : prev))}
      >
        <button
          type="button"
          className="kmp-chip"
          aria-pressed={model.enabled}
          onClick={() => onToggleModel(model.id, !model.enabled)}
          onContextMenu={(e) => {
            if (!onEditModel) return
            e.preventDefault()
            onEditModel(model)
          }}
        >
          <span>{highlightMatch(item.variant, trimmedQuery)}</span>
          {(showCtxInline || showPriceInline) && (
            <span className="kmp-chip__meta">
              {showCtxInline && <span className="kmp-chip__ctx">{rowAction.contextLabel}</span>}
              {showCtxInline && showPriceInline && (
                <span className="kmp-chip__sep" aria-hidden="true">
                  ·
                </span>
              )}
              {showPriceInline && <span className="kmp-chip__price">{rowAction.priceLabel}</span>}
            </span>
          )}
          {model.isNew && <i data-dot="new" aria-hidden="true" />}
        </button>
        <button
          type="button"
          className="kmp-chip__edit"
          data-fill-ctx={isFillCtx ? '' : undefined}
          aria-label={editAriaLabel}
          title={editTitle}
          onClick={() => onEditModel?.(model)}
        >
          {isFillCtx ? (
            <>
              <i data-dot="unknown" aria-hidden="true" />
              <span>{t('providers.detail.models.fillContext')}</span>
            </>
          ) : (
            <Icon icon={PencilEdit02Icon} size={11} />
          )}
        </button>
      </span>
    )
  }

  const renderFamilyRow = (family: ModelFamilyGroup, hideBrand = false) => {
    const n = family.items.length
    const k = family.items.filter((i) => i.model.enabled).length
    return (
      <div key={family.key} className="kmp-fam">
        <button
          type="button"
          className="kmp-fam__name"
          data-all={k === n && n > 0 ? '' : undefined}
          data-some={k > 0 && k < n ? '' : undefined}
          title={t('providers.models.toggleFamilyHint', { family: family.name })}
          onClick={() => toggleFamily(family)}
        >
          {!hideBrand && family.brandKey && (
            <ProviderMark id={family.brandKey} size={14} boxSize={16} />
          )}
          <span>{family.name}</span>
        </button>
        <div className="kmp-fam__chips">{family.items.map(renderChip)}</div>
        <span className="kmp-fam__n">{k > 0 ? `${k}/${n}` : n}</span>
      </div>
    )
  }

  const isVendorOpen = (v: ModelVendorGroup, idx: number): boolean => {
    if (v.key in vendorOpenMap) return vendorOpenMap[v.key]!
    return v.selectedCount > 0 && idx < 2
  }

  const renderVendorSection = (v: ModelVendorGroup, idx: number) => {
    const open = isVendorOpen(v, idx)
    const showAllFams = Boolean(vendorExpandedFamilies[v.key]) || trimmedQuery.length > 0
    const visibleFams = showAllFams
      ? v.families
      : v.families.slice(0, DEFAULT_VENDOR_VISIBLE_FAMILIES)
    const hiddenFams = v.families.length - visibleFams.length
    const hiddenModelCount = v.families
      .slice(visibleFams.length)
      .reduce((acc, fam) => acc + fam.items.length, 0)

    return (
      <div key={v.key} className="kmp-vendor" data-open={open ? '' : undefined}>
        <button
          type="button"
          className="kmp-vendor__h"
          onClick={() => setVendorOpenMap((prev) => ({ ...prev, [v.key]: !open }))}
        >
          <Icon icon={open ? ArrowDown01Icon : ArrowRight01Icon} size={12} />
          <ProviderMark id={v.brandKey ?? v.key} name={v.name} size={16} boxSize={16} />
          <b>{v.name}</b>
          <span className="kmp-vendor__n">
            {v.selectedCount > 0 ? (
              <>
                <em>{v.selectedCount}</em> / {v.totalCount}
              </>
            ) : (
              v.totalCount
            )}
          </span>
        </button>
        {open && (
          <div className="kmp-vendor__b" data-mixed={!v.brandKey ? '' : undefined}>
            {visibleFams.map((fam) => renderFamilyRow(fam, Boolean(v.brandKey)))}
            {hiddenFams > 0 && (
              <button
                type="button"
                className="kmp-more"
                onClick={() => setVendorExpandedFamilies((prev) => ({ ...prev, [v.key]: true }))}
              >
                <Icon icon={ArrowDown01Icon} size={12} />
                {t('providers.models.olderFamiliesShort', {
                  families: hiddenFams,
                  models: hiddenModelCount,
                })}
              </button>
            )}
          </div>
        )}
      </div>
    )
  }

  const visibleFlatFamilies =
    expandedAllFamilies || trimmedQuery.length > 0 || effectiveTab !== 'all'
      ? flatFamilies
      : flatFamilies.slice(0, DEFAULT_VISIBLE_FAMILIES)
  const hiddenFlatFamilies = flatFamilies.length - visibleFlatFamilies.length
  const hiddenFlatModels = flatFamilies
    .slice(visibleFlatFamilies.length)
    .reduce((acc, fam) => acc + fam.items.length, 0)

  const visibleVendors = vendorGroups
    ? expandedAllVendors || effectiveTab !== 'all'
      ? vendorGroups
      : vendorGroups.slice(0, DEFAULT_VISIBLE_VENDORS)
    : []
  const hiddenVendors = vendorGroups ? vendorGroups.length - visibleVendors.length : 0
  const hiddenVendorModels = vendorGroups
    ? vendorGroups.slice(visibleVendors.length).reduce((acc, v) => acc + v.totalCount, 0)
    : 0

  const allFilteredSelected = filteredModels.length > 0 && filteredModels.every((m) => m.enabled)

  return (
    <div className={compact ? 'kmp-m3 kmp-m3--compact' : 'kmp-m3'}>
      {needsToolbar && (
        <div className="kmp-m3-bar">
          <label className="kmp-m3-search">
            <Icon icon={Search01Icon} size={13} />
            <input
              type="text"
              value={query}
              placeholder={t('providers.models.filterPlaceholder', { count: totalCount })}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <div className="kmp-m3-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTab === 'all'}
              onClick={() => setTab('all')}
            >
              {t('providers.models.tabAll')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTab === 'sel'}
              onClick={() => setTab('sel')}
            >
              {t('providers.models.tabSelected')} <small>{selectedCount}</small>
            </button>
            {newCount > 0 && (
              <button
                type="button"
                role="tab"
                aria-selected={effectiveTab === 'new'}
                onClick={() => setTab('new')}
              >
                {t('providers.models.tabNew')} <small>{newCount}</small>
              </button>
            )}
          </div>
        </div>
      )}

      <div className="kmp-m3-body">
        {filteredModels.length === 0 ? (
          <p className="kmp-m3-empty">
            {models.length === 0
              ? t('providers.detail.models.empty')
              : t('providers.models.noMatches')}
          </p>
        ) : vendorGroups ? (
          <>
            {visibleVendors.map((v, idx) => renderVendorSection(v, idx))}
            {hiddenVendors > 0 && (
              <button
                type="button"
                className="kmp-more kmp-more--vendors"
                onClick={() => setExpandedAllVendors(true)}
              >
                <Icon icon={ArrowDown01Icon} size={12} />
                {t('providers.models.moreVendors', {
                  vendors: hiddenVendors,
                  models: hiddenVendorModels,
                })}
              </button>
            )}
          </>
        ) : (
          <>
            {visibleFlatFamilies.map((fam) => renderFamilyRow(fam, false))}
            {hiddenFlatFamilies > 0 && (
              <button
                type="button"
                className="kmp-more"
                onClick={() => setExpandedAllFamilies(true)}
              >
                <Icon icon={ArrowDown01Icon} size={12} />
                {t('providers.models.olderFamilies', {
                  families: hiddenFlatFamilies,
                  models: hiddenFlatModels,
                })}
              </button>
            )}
          </>
        )}

        {trimmedQuery && filteredModels.length > 0 && (
          <p className="kmp-m3-count">
            {t('providers.models.matchCount', { count: filteredModels.length })}
            {' · '}
            <button
              type="button"
              onClick={() =>
                onBatchSetEnabled(
                  filteredModels.map((m) => m.id),
                  !allFilteredSelected,
                )
              }
            >
              {allFilteredSelected
                ? t('providers.models.clearAllFiltered', { count: filteredModels.length })
                : t('providers.models.selectAllFiltered', { count: filteredModels.length })}
            </button>
            {onBatchInvert && (
              <>
                {' · '}
                <button
                  type="button"
                  onClick={() => onBatchInvert(filteredModels.map((m) => m.id))}
                >
                  {t('providers.models.invertShort')}
                </button>
              </>
            )}
          </p>
        )}

        {hovered && (
          <div className="kmp-tip" style={{ top: hovered.top, left: hovered.left }} role="tooltip">
            <b>
              {hovered.item.model.name ||
                (hovered.item.variant === hovered.item.family
                  ? hovered.item.family
                  : `${hovered.item.family} ${hovered.item.variant}`)}
            </b>
            <span className="k-mono">{hovered.item.model.id}</span>
            <span>
              {hovered.item.model.contextWindow !== null
                ? t('providers.detail.models.contextKnown', {
                    size: formatContextWindow(hovered.item.model.contextWindow),
                  })
                : t('providers.detail.models.contextUnknown')}
              {hovered.item.model.price
                ? ` · ${t('providers.detail.models.pricing', {
                    input: formatModelPriceAmount(
                      hovered.item.model.price.input,
                      hovered.item.model.price.currency,
                    ),
                    output: formatModelPriceAmount(
                      hovered.item.model.price.output,
                      hovered.item.model.price.currency,
                    ),
                  })}`
                : ''}
            </span>
            <span className="kmp-tip__k">
              {hovered.item.model.enabled
                ? t('providers.models.tipClickRemove')
                : t('providers.models.tipClickAdd')}
              {onEditModel ? ` · ${t('providers.models.tipEditAction')}` : ''}
            </span>
          </div>
        )}
      </div>

      {showLegend && models.length > 0 && (
        <div className="kmp-m3-legend">
          <span>
            <span className="kmp-chip" aria-pressed="true">
              {t('providers.models.legendSelectedChip')}
            </span>
            {t('providers.models.legendInMenu')}
          </span>
          <span>
            <i data-dot="new" aria-hidden="true" />
            {t('providers.models.legendNew')}
          </span>
          <span>
            <i data-dot="unknown" aria-hidden="true" />
            {t('providers.models.legendUnknownContext')}
          </span>
          {onEditModel && (
            <span>
              <Icon icon={PencilEdit02Icon} size={11} />
              {t('providers.models.legendEditModel')}
            </span>
          )}
        </div>
      )}
    </div>
  )
}
