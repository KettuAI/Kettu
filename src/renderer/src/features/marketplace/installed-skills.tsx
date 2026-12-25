// Marketplace › Installed › Skills: a list with who can use each skill, search, Publisher and
// Group by menus for people with dozens, a 30-day unused hint with one-step Turn all off, and
// "Found elsewhere" last: what the agents keep in their own folders, ready to import.

import { useMemo, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  Clock01Icon,
  FolderSyncIcon,
  InformationCircleIcon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { SKILL_SCENARIO_ORDER } from '@shared/marketplace-discover'
import { displayTitle, type MarketSkill } from '@shared/marketplace'
import { Dropdown, EmptyState, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { pageGlide } from '@renderer/lib/row-glide'
import {
  importExternalSkillAction,
  setSkillOn,
  setSkillsOnBatch,
  updateCommunitySkill,
  updateManagedSkill,
} from './actions'
import { useAgentName } from './hooks'
import {
  collectExternalSkills,
  formatSourceList,
  type ExternalSkillCandidate,
} from './import-model'
import { isForChosenBots } from '@shared/bot-tools'
import { BotsWhoUse } from './bot-access'
import { InstalledRow, InstalledTable, RowStatus, WhoCanUse } from './installed-rows'
import {
  SKILL_USE_DOT_VAR,
  formatShortCalendarDate,
  type EnrichedInstalledSkill,
  type InstalledSkillUseGroup,
  type SkillGroupBy,
} from './installed-skills-model'
import {
  LocalSkillPreviewDialog,
  SkillConflictDialog,
  type SkillConflictState,
} from './local-skill-dialog'
import { syncLocalSkills } from './local-skill-sync'
import { LocalSkillSyncDialog } from './local-skill-sync-dialog'
import { PublisherField } from './market-card'
import { keptItemKey, matchesText } from './model'
import { usePluginItemOff } from './plugin-hooks'
import { skillSubject } from './tile-art'
import { ItemTile } from './tiles'

// A group's own row folds it, so the fill covers it as well as the skills under it.
const glideGroup = pageGlide('.mk4-grp__h, .mk5-row')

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

  const usageText = (() => {
    const { usage } = item
    if (usage.kind === 'used' || usage.kind === 'stale') {
      if (usage.lastUsedAt === null) return null
      return t('v5.installed.skills.usedOn', {
        date: formatShortCalendarDate(usage.lastUsedAt, now, locale, todayLabel, yesterdayLabel),
      })
    }
    if (usage.kind === 'never_stale' || usage.kind === 'never_fresh') {
      return t('installedView.skillsTab.notUsedYet')
    }
    return null
  })()

  const handleUpdate = () =>
    void (item.skill.source === 'kettu'
      ? updateCommunitySkill(scope, item.skill)
      : updateManagedSkill(scope, item.skill))

  const sourceChanged = item.source?.state === 'changed'
  const status = sourceChanged ? (
    <RowStatus tone={item.source?.problem ? 'warn' : 'update'}>
      {t(item.source?.problem ? 'skills.source.blocked' : 'skills.source.changed')}
    </RowStatus>
  ) : !item.skill.on ? (
    <RowStatus tone="off">
      {item.usage.kind === 'off' && item.usage.disabledAt !== null
        ? t('installedView.skillsTab.offSince', {
            date: formatShortCalendarDate(
              item.usage.disabledAt,
              now,
              locale,
              todayLabel,
              yesterdayLabel,
            ),
          })
        : t('installedView.off')}
    </RowStatus>
  ) : item.source?.state === 'missing' || item.source?.state === 'unreadable' ? (
    <RowStatus tone="warn">{t(`skills.source.${item.source.state}`)}</RowStatus>
  ) : item.hasUpdate || item.updating ? (
    <RowStatus tone="update">{t('v5.installed.updateAvailable')}</RowStatus>
  ) : (
    <RowStatus tone="ok">{usageText ?? t('v5.installed.ok')}</RowStatus>
  )

  return (
    <InstalledRow
      item={{
        kind: 'skill',
        name: item.title,
        publisher: item.publisherName,
        verified: item.publisherVerified,
      }}
      onOpen={open}
      off={!item.skill.on}
      tile={<ItemTile subject={item.tileSubject} />}
      name={
        <>
          {item.title}
          {item.isPublishedByYou && (
            <span className="mk4-sr__lbl">{t('installedView.skillsTab.publishedBadge')}</span>
          )}
        </>
      }
      author={
        item.isYou ? (
          item.publisherName
        ) : (
          <PublisherField name={item.publisherName} verified={item.publisherVerified} size={11} />
        )
      }
      middle={
        isForChosenBots(item.skill) ? (
          <BotsWhoUse kind="skill" item={item.skill} />
        ) : (
          <WhoCanUse agents={item.skill.agents} />
        )
      }
      status={status}
      step={
        sourceChanged ? (
          <Button
            size="sm"
            variant="ghost"
            loading={item.updating}
            disabled={offline}
            onClick={() => void syncLocalSkills(scope, [item.skill])}
          >
            {t('skills.source.sync')}
          </Button>
        ) : item.hasUpdate || item.updating ? (
          <Button
            size="sm"
            variant="ghost"
            loading={item.updating}
            disabled={offline}
            onClick={handleUpdate}
          >
            {t('v5.installed.steps.update')}
          </Button>
        ) : null
      }
      end={
        <SettingSwitch
          label={t('listing.switch', { name: item.title })}
          checked={item.skill.on}
          disabled={pluginOff || offline}
          onChange={(on) => void setSkillOn(scope, item.skill.id, on)}
        />
      }
    />
  )
}

/**
 * Installed › Skills › Found elsewhere: skills the agents keep in their own folders. Importing
 * one gives it to every agent; when the import finds a skill it would replace, it compares first.
 */
function FoundElsewhere({
  kept,
  onImportAll,
}: {
  kept: readonly MarketSkill[]
  onImportAll: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const agentName = useAgentName()
  const skillsData = scope.useMarketplaceStore((s) => s.skills)
  const [conflict, setConflict] = useState<SkillConflictState | null>(null)
  const [conflictFolder, setConflictFolder] = useState<string | null>(null)
  const [busyFolder, setBusyFolder] = useState<string | null>(null)
  const [previewFolders, setPreviewFolders] = useState<readonly string[]>([])

  const found = useMemo(() => collectExternalSkills(skillsData?.own, kept), [skillsData, kept])

  if (found.length === 0) return null

  const importOne = async (item: ExternalSkillCandidate) => {
    if (busyFolder) return
    if (item.installName !== item.name) {
      // It goes in under another name than the one shown, which the preview says first.
      setPreviewFolders([item.folder])
      return
    }
    setBusyFolder(item.folder)
    try {
      const res = await importExternalSkillAction(scope, { path: item.folder, conflict: 'check' })
      if (res?.status === 'conflict') {
        setConflictFolder(item.folder)
        setConflict({ existing: res.existing, incoming: res.incoming })
      }
    } finally {
      setBusyFolder(null)
    }
  }

  return (
    <section className="mk5-found">
      <div className="mk4-gh">
        <h2>{t('v5.installed.skills.foundElsewhere')}</h2>
        <span className="mk4-gh__n">{found.length}</span>
        <span className="mk4-gh__sub">{t('v5.installed.skills.foundElsewhereSub')}</span>
        <span className="mk4-gh__end">
          <Button size="sm" variant="ghost" disabled={offline} onClick={onImportAll}>
            {t('v5.installed.skills.importAll')}
          </Button>
        </span>
      </div>
      <InstalledTable middle={t('v5.installed.columns.whoCanUse')}>
        {found.map((item) => {
          const names = formatSourceList(
            item.agents.map((id) => agentName(id)),
            currentLocale(),
          )
          return (
            <InstalledRow
              key={item.path}
              item={{ kind: 'skill', name: item.name, publisher: item.folderShort }}
              onOpen={() => void scope.api.showItem(item.path)}
              tile={<ItemTile subject={skillSubject(item.name)} />}
              name={item.name}
              author={item.folderShort}
              middle={
                <span className="mk5-who">
                  <span className="mk5-who__marks" aria-hidden="true">
                    {item.agents.slice(0, 3).map((id) => (
                      <AgentMark key={id} agent={id} size={14} hostId={scope.hostId} dot={null} />
                    ))}
                  </span>
                  <span>{t('v5.installed.skills.onlyAgents', { agents: names })}</span>
                </span>
              }
              status={<RowStatus tone="info">{t('v5.installed.skills.importGivesAll')}</RowStatus>}
              end={
                <Button
                  size="sm"
                  variant="secondary"
                  loading={busyFolder === item.folder}
                  disabled={offline}
                  onClick={() => void importOne(item)}
                >
                  {t('v5.installed.skills.import')}
                </Button>
              }
            />
          )
        })}
      </InstalledTable>
      <LocalSkillPreviewDialog folders={previewFolders} onClose={() => setPreviewFolders([])} />
      <SkillConflictDialog
        conflict={conflict}
        onClose={() => {
          setConflict(null)
          setConflictFolder(null)
        }}
        onResolve={async (strategy) => {
          if (!conflictFolder) return
          await importExternalSkillAction(scope, { path: conflictFolder, conflict: strategy })
        }}
      />
    </section>
  )
}

export function InstalledSkillsTab({
  items,
  unusedCount,
  now,
  onOpenDiscover,
  onOpenImport,
}: {
  items: readonly EnrichedInstalledSkill[]
  unusedCount: number
  now: number
  onOpenDiscover: () => void
  /** Imports everything the agents keep themselves. */
  onOpenImport: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const [search, setSearch] = useState('')
  const [publisherFilter, setPublisherFilter] = useState('all')
  const [groupBy, setGroupBy] = useState<SkillGroupBy>('none')
  const [savedGroupBy, setSavedGroupBy] = useState<SkillGroupBy>('none')
  const kept = useMemo(() => items.map((item) => item.skill), [items])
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
          [
            item.title,
            displayTitle(item.skill.name),
            item.skill.name,
            item.skill.displayName,
            item.summary,
            item.skill.description,
            item.publisherName,
            item.skill.origin,
          ],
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

  const found = <FoundElsewhere kept={kept} onImportAll={onOpenImport} />

  if (items.length === 0) {
    return (
      <div className="mk4-skills-tab">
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
        {found}
      </div>
    )
  }

  const changed = items.filter((item) => item.source?.state === 'changed')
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

      {changed.length > 0 && (
        <div className="mk4-hint" role="status">
          <Icon icon={FolderSyncIcon} size={16} />
          <span className="mk4-hint__tx">
            <b>{t('skills.source.hintLead', { count: changed.length })}</b>{' '}
            {t('skills.source.hintBody')}
          </span>
          <Button
            size="sm"
            variant="ghost"
            loading={changed.every((item) => item.updating)}
            disabled={offline}
            onClick={() =>
              void syncLocalSkills(
                scope,
                changed.map((item) => item.skill),
              )
            }
          >
            {t('skills.source.syncAll')}
          </Button>
        </div>
      )}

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
            <InstalledTable middle={t('v5.installed.columns.whoCanUse')}>
              {flatRows.map((item) => (
                <SkillRow key={item.skill.id} item={item} now={now} />
              ))}
            </InstalledTable>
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
        <InstalledTable middle={t('v5.installed.columns.whoCanUse')}>
          {flatRows.map((item) => (
            <SkillRow key={item.skill.id} item={item} now={now} />
          ))}
        </InstalledTable>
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
              <div
                key={group.id}
                ref={glideGroup}
                className="mk4-grp"
                data-open={open ? '' : undefined}
              >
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
      {found}
      <LocalSkillSyncDialog />
    </div>
  )
}
