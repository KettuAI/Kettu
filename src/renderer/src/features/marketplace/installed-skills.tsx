// Marketplace › Installed › Skills: built for users with dozens of installed Skills.
// Groups by use in folding cards with compact 1-line rows, search, Publisher and Group by menus,
// a 30-day unused hint, removable "Not used in 30 days" filter chip, and one-step Turn all off.

import { useMemo, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  Clock01Icon,
  InformationCircleIcon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { SKILL_SCENARIO_ORDER } from '@shared/marketplace-discover'
import { Dropdown, EmptyState, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { setSkillOn, setSkillsOnBatch, updateCommunitySkill, updateManagedSkill } from './actions'
import { GetPill } from './discover-views'
import { cardKeyDown } from './installed-common'
import {
  SKILL_USE_DOT_VAR,
  formatShortCalendarDate,
  type EnrichedInstalledSkill,
  type InstalledSkillUseGroup,
  type SkillGroupBy,
} from './installed-skills-model'
import { PublisherField } from './market-card'
import { keptItemKey, matchesText } from './model'
import { usePluginItemOff } from './plugin-hooks'
import { ItemTile } from './tiles'

interface SkillGroupBucket {
  id: string
  label: string
  dotVar?: string
  items: EnrichedInstalledSkill[]
}

function sortByRecentUse(a: EnrichedInstalledSkill, b: EnrichedInstalledSkill): number {
  if (a.skill.on !== b.skill.on) return a.skill.on ? -1 : 1
  const aAt = a.usage.lastUsedAt ?? -1
  const bAt = b.usage.lastUsedAt ?? -1
  if (aAt !== bAt) return bAt - aAt
  return a.title.localeCompare(b.title)
}

function sortByOldestUnused(a: EnrichedInstalledSkill, b: EnrichedInstalledSkill): number {
  const aHas = a.usage.lastUsedAt !== null
  const bHas = b.usage.lastUsedAt !== null
  if (aHas !== bHas) return aHas ? -1 : 1
  if (aHas && bHas && a.usage.lastUsedAt !== b.usage.lastUsedAt) {
    return a.usage.lastUsedAt! - b.usage.lastUsedAt!
  }
  return a.title.localeCompare(b.title)
}

function SkillRow({ item, now }: { item: EnrichedInstalledSkill; now: number }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const locale = currentLocale()
  const pluginOff = usePluginItemOff(item.skill.id)
  const open = () =>
    openMarketplace({
      item: keptItemKey('skill', item.skill.id),
      tab: 'installed',
      subtab: 'skills',
    })

  const todayLabel = t('installedView.skillsTab.today')
  const yesterdayLabel = t('installedView.skillsTab.yesterday')

  const usageNode = (() => {
    const { usage } = item
    if (usage.kind === 'unknown') return null
    if (usage.kind === 'off') {
      if (usage.disabledAt !== null) {
        const date = formatShortCalendarDate(
          usage.disabledAt,
          now,
          locale,
          todayLabel,
          yesterdayLabel,
        )
        return <span>{t('installedView.skillsTab.offSince', { date })}</span>
      }
      return <span>{t('installedView.off')}</span>
    }
    if (usage.kind === 'used' && usage.lastUsedAt !== null) {
      return (
        <span>
          {formatShortCalendarDate(usage.lastUsedAt, now, locale, todayLabel, yesterdayLabel)}
        </span>
      )
    }
    if (usage.kind === 'stale' && usage.lastUsedAt !== null) {
      return (
        <>
          <Icon icon={Clock01Icon} size={12} />
          <span>
            {formatShortCalendarDate(usage.lastUsedAt, now, locale, todayLabel, yesterdayLabel)}
          </span>
        </>
      )
    }
    if (usage.kind === 'never_stale') {
      return (
        <>
          <Icon icon={Clock01Icon} size={12} />
          <span>{t('installedView.skillsTab.notUsedYet')}</span>
        </>
      )
    }
    if (usage.kind === 'never_fresh') {
      return <span>{t('installedView.skillsTab.notUsedYet')}</span>
    }
    return null
  })()

  const isStale = item.usage.kind === 'stale' || item.usage.kind === 'never_stale'

  const handleUpdate = () =>
    void (item.skill.source === 'kettu'
      ? updateCommunitySkill(scope, item.skill)
      : updateManagedSkill(scope, item.skill))

  return (
    <div
      className="mk4-sr"
      data-off={!item.skill.on ? '' : undefined}
      role="link"
      tabIndex={0}
      onClick={open}
      onKeyDown={cardKeyDown(open)}
    >
      <ItemTile subject={item.tileSubject} />
      <div className="mk4-sr__n">
        <b>
          <span>{item.title}</span>
          {item.isPublishedByYou && (
            <span className="mk4-sr__lbl">{t('installedView.skillsTab.publishedBadge')}</span>
          )}
        </b>
        <span className="mk4-sr__by">
          {item.isYou ? (
            <span className="mk4-pub">{item.publisherName}</span>
          ) : (
            <PublisherField name={item.publisherName} verified={item.publisherVerified} size={11} />
          )}
        </span>
      </div>
      <div className="mk4-sr__d">{item.summary}</div>
      <div className="mk4-sr__u" data-old={isStale ? '' : undefined}>
        {usageNode}
      </div>
      <div
        className="mk4-r__end"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {(item.updating || item.hasUpdate) && (
          <GetPill
            state={item.updating ? 'busy' : 'update'}
            label={item.updating ? '' : t('workflow.update.button')}
            ariaLabel={`${t('workflow.update.button')} ${item.title}`}
            disabled={offline}
            onClick={handleUpdate}
          />
        )}
        <SettingSwitch
          label={t('listing.switch', { name: item.title })}
          checked={item.skill.on}
          disabled={pluginOff || offline}
          onChange={(on) => void setSkillOn(scope, item.skill.id, on)}
        />
        <span className="mk4-r__chev" aria-hidden="true">
          <Icon icon={ArrowRight01Icon} size={15} />
        </span>
      </div>
    </div>
  )
}

export function InstalledSkillsTab({
  items,
  unusedCount,
  now,
  onOpenDiscover,
}: {
  items: readonly EnrichedInstalledSkill[]
  unusedCount: number
  now: number
  onOpenDiscover: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [search, setSearch] = useState('')
  const [publisherFilter, setPublisherFilter] = useState('all')
  const [groupBy, setGroupBy] = useState<SkillGroupBy>('use')
  const [savedGroupBy, setSavedGroupBy] = useState<SkillGroupBy>('use')
  const [unusedOnly, setUnusedOnly] = useState(false)
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({})
  const [turningAllOff, setTurningAllOff] = useState(false)

  const q = search.trim()

  const publishers = useMemo(() => {
    const map = new Map<string, string>()
    for (const item of items) {
      if (!map.has(item.publisherKey)) map.set(item.publisherKey, item.publisherName)
    }
    return [...map.entries()].sort(([, a], [, b]) => a.localeCompare(b))
  }, [items])

  const effectivePublisher =
    publisherFilter === 'all' || publishers.some(([key]) => key === publisherFilter)
      ? publisherFilter
      : 'all'

  const filtered = useMemo(() => {
    return items.filter((item) => {
      if (unusedOnly && !item.usage.unusedIn30Days) return false
      if (effectivePublisher !== 'all' && item.publisherKey !== effectivePublisher) return false
      if (
        q &&
        !matchesText(
          [item.title, item.skill.name, item.summary, item.publisherName, item.skill.origin],
          q,
        )
      ) {
        return false
      }
      return true
    })
  }, [items, unusedOnly, effectivePublisher, q])

  const groups = useMemo<SkillGroupBucket[]>(() => {
    if (groupBy === 'none' || unusedOnly) return []

    if (groupBy === 'use') {
      const byUse = new Map<InstalledSkillUseGroup, EnrichedInstalledSkill[]>()
      for (const item of filtered) {
        const list = byUse.get(item.useGroup) ?? []
        list.push(item)
        byUse.set(item.useGroup, list)
      }
      const order: InstalledSkillUseGroup[] = [...SKILL_SCENARIO_ORDER, 'other']
      const out: SkillGroupBucket[] = []
      for (const id of order) {
        const list = byUse.get(id)
        if (!list || list.length === 0) continue
        list.sort(sortByRecentUse)
        out.push({
          id: `use:${id}`,
          label:
            id === 'other'
              ? t('installedView.skillsTab.otherGroup')
              : t(`skillsPage.scenarios.${id}` as 'skillsPage.scenarios.docs'),
          dotVar: SKILL_USE_DOT_VAR[id],
          items: list,
        })
      }
      return out
    }

    const byPub = new Map<string, { label: string; list: EnrichedInstalledSkill[] }>()
    for (const item of filtered) {
      const bucket = byPub.get(item.publisherKey)
      if (bucket) bucket.list.push(item)
      else byPub.set(item.publisherKey, { label: item.publisherName, list: [item] })
    }
    return [...byPub.entries()]
      .sort(([, a], [, b]) => b.list.length - a.list.length || a.label.localeCompare(b.label))
      .map(([key, bucket]) => {
        bucket.list.sort(sortByRecentUse)
        return {
          id: `pub:${key}`,
          label: bucket.label,
          items: bucket.list,
        }
      })
  }, [filtered, groupBy, unusedOnly, t])

  // Keep the page compact when the user has many Skills: open the first groups up to ~12 visible
  // rows and fold the rest by default. Searching expands every matching group automatically.
  const defaultOpenIds = useMemo(() => {
    const open = new Set<string>()
    if (q || filtered.length < 12) {
      for (const g of groups) open.add(g.id)
      return open
    }
    let rows = 0
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i]!
      if (i === 0 || (i < 2 && rows + g.items.length <= 14)) {
        open.add(g.id)
        rows += g.items.length
      }
    }
    return open
  }, [groups, filtered.length, q])

  const isGroupOpen = (id: string) => (q ? true : (expandedOverrides[id] ?? defaultOpenIds.has(id)))

  const toggleGroup = (id: string) => {
    const currentlyOpen = isGroupOpen(id)
    setExpandedOverrides((prev) => ({ ...prev, [id]: !currentlyOpen }))
  }

  const enterUnusedFilter = () => {
    setSavedGroupBy(groupBy)
    setUnusedOnly(true)
    setGroupBy('none')
  }

  const exitUnusedFilter = () => {
    setUnusedOnly(false)
    setGroupBy(savedGroupBy === 'none' ? 'use' : savedGroupBy)
  }

  const handleGroupByChange = (next: SkillGroupBy) => {
    setGroupBy(next)
    if (!unusedOnly) setSavedGroupBy(next)
    setExpandedOverrides({})
  }

  const flatRows = useMemo(() => {
    const copy = [...filtered]
    copy.sort(unusedOnly ? sortByOldestUnused : sortByRecentUse)
    return copy
  }, [filtered, unusedOnly])

  const handleTurnAllOff = async () => {
    const ids = flatRows.filter((item) => item.skill.on).map((item) => item.skill.id)
    if (ids.length === 0 || turningAllOff) return
    setTurningAllOff(true)
    try {
      const ok = await setSkillsOnBatch(scope, ids, false)
      if (ok) exitUnusedFilter()
    } finally {
      setTurningAllOff(false)
    }
  }

  const activePublisherLabel =
    effectivePublisher === 'all'
      ? t('page.tabs.all')
      : (publishers.find(([key]) => key === effectivePublisher)?.[1] ?? t('page.tabs.all'))

  const groupByLabel = t(
    `installedView.skillsTab.groupBy.${groupBy}` as 'installedView.skillsTab.groupBy.use',
  )

  if (items.length === 0) {
    return (
      <div className="mk4-tab-empty">
        <EmptyState
          title={t('installedView.skillsTab.emptyTitle')}
          text={t('installedView.skillsTab.emptyBody')}
          action={
            <Button size="sm" variant="primary" onClick={onOpenDiscover}>
              {t('redesign.empty.browseDiscover')}
            </Button>
          }
        />
      </div>
    )
  }

  const showUnusedHint = !unusedOnly && unusedCount > 0 && !q && effectivePublisher === 'all'

  return (
    <div className="mk4-skills-tab">
      <div className="mk4-tools">
        <label className="mk4-find" data-filled={q ? '' : undefined}>
          <Icon icon={Search01Icon} size={15} />
          <input
            type="search"
            value={search}
            placeholder={t('installedView.skillsTab.searchPlaceholder')}
            aria-label={t('installedView.skillsTab.searchPlaceholder')}
            onChange={(event) => setSearch(event.target.value)}
          />
          {search && (
            <button
              type="button"
              className="mk4-search__clear"
              aria-label={t('common:actions.close', { defaultValue: 'Clear' })}
              onClick={() => setSearch('')}
            >
              <Icon icon={Cancel01Icon} size={11} />
            </button>
          )}
        </label>

        {unusedOnly && (
          <button
            type="button"
            className="mx-fchip mk4-unused-chip"
            aria-pressed="true"
            onClick={exitUnusedFilter}
          >
            <span>{t('installedView.skillsTab.notUsedIn30Days')}</span>
            <small>{filtered.length}</small>
            <Icon icon={Cancel01Icon} size={12} />
          </button>
        )}

        <span className="mk4-tools__sp" />

        {publishers.length > 1 && (
          <Dropdown
            align="end"
            items={[
              {
                label: t('page.tabs.all'),
                checked: effectivePublisher === 'all',
                onSelect: () => setPublisherFilter('all'),
              },
              ...publishers.map(([key, name]) => ({
                label: name,
                checked: effectivePublisher === key,
                onSelect: () => setPublisherFilter(key),
              })),
            ]}
            trigger={({ open, toggle }) => (
              <button
                type="button"
                className="mx-drop"
                aria-expanded={open}
                aria-haspopup="menu"
                onClick={toggle}
              >
                <span>{t('installedView.skillsTab.publisherLabel')}</span>{' '}
                <b>{activePublisherLabel}</b>
                <Icon icon={ArrowDown01Icon} size={14} />
              </button>
            )}
          />
        )}

        <Dropdown
          align="end"
          items={(['use', 'publisher', 'none'] as const).map((mode) => ({
            label: t(
              `installedView.skillsTab.groupBy.${mode}` as 'installedView.skillsTab.groupBy.use',
            ),
            checked: groupBy === mode,
            onSelect: () => handleGroupByChange(mode),
          }))}
          trigger={({ open, toggle }) => (
            <button
              type="button"
              className="mx-drop"
              aria-expanded={open}
              aria-haspopup="menu"
              onClick={toggle}
            >
              <span>{t('installedView.skillsTab.groupByLabel')}</span> <b>{groupByLabel}</b>
              <Icon icon={ArrowDown01Icon} size={14} />
            </button>
          )}
        />
      </div>

      {showUnusedHint && (
        <div className="mk4-hint" role="status">
          <Icon icon={Clock01Icon} size={16} />
          <span className="mk4-hint__tx">
            <b>{t('installedView.skillsTab.unusedHintLead', { count: unusedCount })}</b>{' '}
            {t('installedView.skillsTab.unusedHintBody')}
          </span>
          <Button size="sm" variant="ghost" onClick={enterUnusedFilter}>
            {t('installedView.skillsTab.showThem')}
          </Button>
        </div>
      )}

      {unusedOnly ? (
        <>
          <div className="mk4-gh mk4-skills-unused-head">
            <h2>{t('installedView.skillsTab.notUsedIn30Days')}</h2>
            <span className="mk4-gh__n">{flatRows.length}</span>
            {flatRows.length > 0 && (
              <span className="mk4-gh__end">
                <Button
                  size="sm"
                  variant="secondary"
                  loading={turningAllOff}
                  disabled={turningAllOff}
                  onClick={() => void handleTurnAllOff()}
                >
                  {t('installedView.skillsTab.turnAllOff', { count: flatRows.length })}
                </Button>
              </span>
            )}
          </div>
          {flatRows.length > 0 ? (
            <div className="mk4-grp" data-open="" data-flat="">
              {flatRows.map((item) => (
                <SkillRow key={item.skill.id} item={item} now={now} />
              ))}
            </div>
          ) : (
            <p className="mx-side-caption">{t('installedView.skillsTab.emptyUnused')}</p>
          )}
          <p className="mk4-note">
            <Icon icon={InformationCircleIcon} size={13} />
            <span>{t('installedView.skillsTab.offNote')}</span>
          </p>
        </>
      ) : filtered.length === 0 ? (
        <p className="mx-side-caption" style={{ marginTop: 18 }}>
          {t('installedView.noMatchingItems', { query: q || activePublisherLabel })}
        </p>
      ) : groupBy === 'none' ? (
        <div className="mk4-grp" data-open="" data-flat="" style={{ marginTop: 14 }}>
          {flatRows.map((item) => (
            <SkillRow key={item.skill.id} item={item} now={now} />
          ))}
        </div>
      ) : (
        <div className="mk4-grps">
          {groups.map((group) => {
            const open = isGroupOpen(group.id)
            const updatingCount = group.items.filter((i) => i.updating).length
            const offCount = group.items.filter((i) => !i.skill.on).length
            const statusText =
              updatingCount > 0
                ? t('installedView.skillsTab.groupStatus.updating', { count: updatingCount })
                : offCount === group.items.length
                  ? t('installedView.skillsTab.groupStatus.allOff')
                  : offCount > 0
                    ? t('installedView.skillsTab.groupStatus.offCount', { count: offCount })
                    : !open
                      ? t('installedView.skillsTab.groupStatus.allOn')
                      : ''
            return (
              <div key={group.id} className="mk4-grp" data-open={open ? '' : undefined}>
                <button
                  type="button"
                  className="mk4-grp__h"
                  aria-expanded={open}
                  onClick={() => toggleGroup(group.id)}
                >
                  <Icon icon={open ? ArrowDown01Icon : ArrowRight01Icon} size={14} />
                  {group.dotVar && (
                    <i
                      className="mk4-grp__dot"
                      style={{ background: group.dotVar }}
                      aria-hidden="true"
                    />
                  )}
                  <b>{group.label}</b>
                  <span className="mk4-grp__n">{group.items.length}</span>
                  <span className="mk4-grp__st">
                    {!open && (
                      <span className="mk4-stack" aria-hidden="true">
                        {group.items.slice(0, 4).map((item) => (
                          <ItemTile key={item.skill.id} subject={item.tileSubject} />
                        ))}
                      </span>
                    )}
                    {statusText && <span>{statusText}</span>}
                  </span>
                </button>
                {open &&
                  group.items.map((item) => <SkillRow key={item.skill.id} item={item} now={now} />)}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
