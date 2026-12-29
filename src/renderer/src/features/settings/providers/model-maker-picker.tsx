// A provider's models as chips under who made them. Ticked and new ones lead their maker and stay
// where they are while the list is open, so nothing moves under the pointer.

import { useState, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowDown01Icon, ArrowRight01Icon, Search01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { formatContextWindowCompact, formatInlineModelPrice } from '@shared/provider-model-display'
import { isModelMissingUpstream, type ProviderModel } from '@shared/providers'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import { useProviderModelFacts } from '@renderer/stores/provider-model-facts'
import { filterProviderModels, type ModelPickerFilterTab } from './helpers'
import { useModelHoverCard, type ModelHoverCard } from './model-hover-card'
import { shownModelFacts } from './shown-model-facts'
import { groupModelsByMaker, type ModelMaker } from './model-makers'
import { attachModelListGlide } from './providers-glide'

/** From this many models on, the list has a search field. */
const SEARCH_FROM = 13
/** With more makers than this, the ones without a ticked or new model fold into one row. */
const FOLD_MAKERS_FROM = 13

interface Lead {
  seen: ReadonlySet<string>
  ids: ReadonlySet<string>
}

const NO_LEAD: Lead = { seen: new Set(), ids: new Set() }

/** `before` with the models that came since: those ticked or new join the ones that lead. */
function leadWith(before: Lead, models: readonly ProviderModel[]): Lead {
  const added = models.filter((model) => !before.seen.has(model.id))
  if (added.length === 0) return before
  const leading = added.filter((model) => model.enabled || model.isNew).map((model) => model.id)
  return {
    seen: new Set([...before.seen, ...added.map((model) => model.id)]),
    ids: new Set([...before.ids, ...leading]),
  }
}

function useLead(models: readonly ProviderModel[]): ReadonlySet<string> {
  const [lead, setLead] = useState(() => leadWith(NO_LEAD, models))
  const next = leadWith(lead, models)
  if (next !== lead) setLead(next)
  return next.ids
}

function flip(set: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(set)
  if (!next.delete(key)) next.add(key)
  return next
}

function ModelChip({
  model,
  disabled,
  hover,
  onToggle,
}: {
  model: ProviderModel
  disabled: boolean
  hover: ModelHoverCard
  onToggle: (modelId: string, enabled: boolean) => void
}) {
  const { t } = useTranslation('settings')
  const facts = useProviderModelFacts()
  const gone = isModelMissingUpstream(model)
  const { price, listPrice } = shownModelFacts(model)
  const priceText = facts.price ? formatInlineModelPrice(price) : null
  const meta = gone
    ? []
    : [
        facts.context ? formatContextWindowCompact(model.contextWindow) : null,
        priceText && listPrice ? `≈ ${priceText}` : priceText,
      ].filter(Boolean)
  return (
    <button
      type="button"
      className="kmp-chip"
      aria-pressed={model.enabled}
      data-gone={gone ? '' : undefined}
      disabled={disabled}
      {...hover.chipProps(model)}
      onClick={() => onToggle(model.id, !model.enabled)}
    >
      <span>{model.name || model.id}</span>
      {model.isNew && <span className="kmp-new">{t('providers.models.new')}</span>}
      {meta.length > 0 && <span className="kmp-chip__meta">{meta.join(' · ')}</span>}
    </button>
  )
}

export interface ModelMakerPickerProps {
  models: readonly ProviderModel[]
  /** While adding: fewer models per maker, and a list that scrolls inside the dialog. */
  adding?: boolean
  disabled?: boolean
  onToggle: (modelId: string, enabled: boolean) => void
  onSetMany: (modelIds: readonly string[], enabled: boolean) => void
  onEdit?: (model: ProviderModel) => void
  /** Offered for a search that finds nothing. */
  onAddId?: (modelId: string) => void
  /** Rows under the models. */
  children?: ReactNode
}

export function ModelMakerPicker({
  models,
  adding = false,
  disabled = false,
  onToggle,
  onSetMany,
  onEdit,
  onAddId,
  children,
}: ModelMakerPickerProps) {
  const { t } = useTranslation('settings')
  const lead = useLead(models)
  const hover = useModelHoverCard(models, onEdit)
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState<ModelPickerFilterTab>('all')
  // Ticked when the tab opened: they stay listed when unticked there.
  const [heldInMenu, setHeldInMenu] = useState<ReadonlySet<string>>(new Set())
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set())
  const [full, setFull] = useState<ReadonlySet<string>>(new Set())
  const [allMakers, setAllMakers] = useState(false)

  const perMaker = adding ? 3 : 6
  const searchable = models.length >= SEARCH_FROM
  const search = query.trim()
  const newCount = models.filter((model) => model.isNew).length
  const inMenu = models.filter((model) => model.enabled).length
  const showsNew = newCount > 0 && newCount < models.length
  const shownTab = search || (tab === 'new' && !showsNew) ? 'all' : tab
  // Fewer models than that keep the bar while a filter is on, or nothing could turn it off.
  const showsBar = searchable || search !== '' || shownTab !== 'all'
  // A search or a tab lists all it finds, with nothing folded.
  const flat = search !== '' || shownTab !== 'all'
  const listed =
    shownTab === 'sel'
      ? models.filter((model) => model.enabled || heldInMenu.has(model.id))
      : filterProviderModels(models, search, shownTab)
  // The last model in the menu went away. A tab opened with none says so instead.
  if (tab === 'sel' && heldInMenu.size > 0 && listed.length === 0) setTab('all')

  const makers = groupModelsByMaker(models)
  const ofMaker = new Map(makers.map((maker) => [maker.key, maker]))
  const groups = flat ? groupModelsByMaker(listed) : makers
  const single = makers.length === 1
  const leads = (maker: ModelMaker) => maker.models.some((model) => lead.has(model.id))
  const quiet =
    flat || allMakers || single || (!adding && makers.length < FOLD_MAKERS_FROM)
      ? []
      : groups.filter((maker) => !leads(maker))
  const folded: ReadonlySet<ModelMaker> = new Set(
    quiet.length > 1 && (!adding || searchable) ? quiet : [],
  )

  const chips = (list: readonly ProviderModel[]) =>
    list.map((model) => (
      <ModelChip
        key={model.id}
        model={model}
        disabled={disabled}
        hover={hover}
        onToggle={onToggle}
      />
    ))

  /** The leading models first; the rest beyond `least` behind a button. */
  const shortened = (key: string, list: readonly ProviderModel[], least: number) => {
    const front = list.filter((model) => lead.has(model.id))
    const sorted = [...front, ...list.filter((model) => !lead.has(model.id))]
    const limit = Math.max(least, front.length)
    const long = sorted.length > limit + 1
    const open = full.has(key)
    return (
      <>
        {chips(long && !open ? sorted.slice(0, limit) : sorted)}
        {long && (
          <button
            type="button"
            className="kmp-chips__more"
            onClick={() => setFull((set) => flip(set, key))}
          >
            {open
              ? t('providers.models.fewer')
              : t('providers.models.moreModels', { count: sorted.length - limit })}
          </button>
        )}
      </>
    )
  }

  const renderMaker = (maker: ModelMaker) => {
    const all = ofMaker.get(maker.key)?.models ?? maker.models
    const on = all.filter((model) => model.enabled).length
    const name = maker.name ?? t('providers.models.otherMakers')
    const open = flat || leads(maker) !== toggled.has(maker.key)
    const everyOn = on === all.length
    const count =
      search !== '' ? (
        t('providers.models.matches', { count: maker.models.length })
      ) : on > 0 && shownTab !== 'new' ? (
        <>
          <em>{on}</em> / {all.length}
        </>
      ) : (
        maker.models.length
      )
    return (
      <div key={maker.key} className="kmp-vendor">
        <div className="kmp-vendor__h" data-fold={flat ? undefined : ''}>
          {!flat && (
            <button
              type="button"
              className="kmp-vendor__toggle"
              aria-label={name}
              aria-expanded={open}
              onClick={() => {
                hover.close()
                setToggled((set) => flip(set, maker.key))
              }}
            />
          )}
          {!flat && <Icon icon={open ? ArrowDown01Icon : ArrowRight01Icon} size={13} />}
          {maker.brandKey && (
            <ProviderMark id={maker.brandKey} name={name} size={16} boxSize={16} />
          )}
          <b>{name}</b>
          <span className="kmp-vendor__n">
            {open && !flat && (
              <button
                type="button"
                className="kmp-vendor__all"
                disabled={disabled}
                onClick={() =>
                  onSetMany(
                    all.map((model) => model.id),
                    !everyOn,
                  )
                }
              >
                {everyOn ? t('providers.models.selectNone') : t('providers.models.selectAll')}
              </button>
            )}
            <span>{count}</span>
          </span>
        </div>
        {open && (
          <div className="kmp-chips" data-flat={flat ? '' : undefined}>
            {flat ? chips(maker.models) : shortened(maker.key, maker.models, perMaker)}
          </div>
        )}
      </div>
    )
  }

  const openTab = (next: ModelPickerFilterTab) => {
    hover.close()
    if (next === 'sel') {
      setHeldInMenu(new Set(models.filter((model) => model.enabled).map((model) => model.id)))
    }
    setQuery('')
    setTab(next)
  }

  const tabs: { id: ModelPickerFilterTab; label: string; count: number }[] = [
    { id: 'all', label: t('providers.models.tabAll'), count: models.length },
    { id: 'sel', label: t('providers.models.tabInMenu'), count: inMenu },
    ...(showsNew
      ? [{ id: 'new' as const, label: t('providers.models.new'), count: newCount }]
      : []),
  ]

  const empty =
    models.length === 0 ? (
      t('providers.models.empty')
    ) : search ? (
      <>
        {t('providers.models.notFound', { query: search })}
        {onAddId && (
          <button type="button" className="kmp-link" onClick={() => onAddId(search)}>
            {t('providers.models.addFound')}
          </button>
        )}
      </>
    ) : (
      t('providers.models.noneInMenu')
    )

  return (
    <div ref={attachModelListGlide} className="kmp-models kmp-glide">
      {showsBar && (
        <div className="kmp-m3-bar">
          <label className="kmp-m3-search">
            <Icon icon={Search01Icon} size={13} />
            <input
              type="text"
              value={query}
              spellCheck={false}
              placeholder={t('providers.models.search', { count: models.length })}
              onChange={(event) => {
                hover.close()
                setQuery(event.target.value)
              }}
              onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                if (event.key !== 'Escape' || !query) return
                event.stopPropagation()
                setQuery('')
              }}
            />
          </label>
          {!adding && (
            <SegmentedControl
              kind="tabs"
              variant="tray"
              size="sm"
              className="kmp-m3-tabs ui-segc--row"
              value={shownTab}
              onChange={openTab}
              options={tabs.map(({ id, label, count }) => ({ value: id, label, count }))}
            />
          )}
        </div>
      )}
      <div className={adding && showsBar ? 'kmp-models__scroll' : undefined}>
        {listed.length === 0 ? (
          <p className="kmp-models__empty">{empty}</p>
        ) : single && !flat ? (
          <div className="kmp-chips" data-single="">
            {shortened(makers[0]!.key, models, adding ? 12 : 24)}
          </div>
        ) : (
          <>
            {groups.filter((maker) => !folded.has(maker)).map(renderMaker)}
            {folded.size > 0 && (
              <div className="kmp-vendor">
                <div className="kmp-vendor__h" data-fold="">
                  <button
                    type="button"
                    className="kmp-vendor__toggle"
                    aria-label={t('providers.models.moreMakers', { count: folded.size })}
                    aria-expanded={false}
                    onClick={() => setAllMakers(true)}
                  />
                  <Icon icon={ArrowRight01Icon} size={13} />
                  <b>{t('providers.models.moreMakers', { count: folded.size })}</b>
                  <span className="kmp-vendor__n">
                    <span>{quiet.reduce((sum, maker) => sum + maker.models.length, 0)}</span>
                  </span>
                </div>
              </div>
            )}
          </>
        )}
      </div>
      {children}
      {hover.card}
    </div>
  )
}
