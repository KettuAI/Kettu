// The skills of Installed. With many of them they can stand in groups, and those nobody used for a
// month can be looked at on their own and turned off together.

import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SKILL_SCENARIO_ORDER } from '@shared/marketplace-discover'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { setSkillsOnBatch } from './actions'
import { HereRow, RowList } from './installed-rows'
import {
  formatShortCalendarDate,
  useEnrichedInstalledSkills,
  type EnrichedInstalledSkill,
  type InstalledSkillUseGroup,
} from './installed-skills-model'
import type { HereThing } from './installed-things'
import type { InstalledWork } from './installed-work'
import { useListMemory } from './list-memory'
import { MarketButton, MarketChoice, MarketPick, Shelf } from './market-ui'

type SkillThing = Extract<HereThing, { is: 'skill' }>
type Grouping = 'none' | 'use' | 'publisher'

/** From this many on, the list can be split into groups. */
const MANY = 12
const GROUPINGS: readonly Grouping[] = ['none', 'use', 'publisher']

/** The ones used longest ago first, those never used last, by name. */
function longestUnusedFirst(a: EnrichedInstalledSkill, b: EnrichedInstalledSkill): number {
  const [at, bt] = [a.usage.lastUsedAt ?? Infinity, b.usage.lastUsedAt ?? Infinity]
  return at === bt ? a.title.localeCompare(b.title) : at - bt
}

export function SkillsList({
  things,
  work,
}: {
  things: readonly SkillThing[]
  work: InstalledWork
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const skills = useMemo(() => things.map((thing) => thing.skill), [things])
  const { items, unusedCount, now } = useEnrichedInstalledSkills(skills)
  const [chosen, setChosen] = useListMemory<Grouping>('installed.skills.group', 'none')
  const [unused, setUnused] = useState(false)
  const [turning, setTurning] = useState(false)
  const byId = new Map(things.map((thing) => [thing.skill.id, thing]))
  const many = things.length >= MANY
  const grouping = many ? chosen : 'none'

  const lastUsed = ({ skill, usage }: EnrichedInstalledSkill): string | null => {
    if (!skill.on) return null
    if (usage.kind === 'never_stale' || usage.kind === 'never_fresh') {
      return t('installedView.skillsTab.notUsedYet')
    }
    return usage.lastUsedAt === null
      ? null
      : t('v5.installed.skills.usedOn', {
          date: formatShortCalendarDate(
            usage.lastUsedAt,
            now,
            currentLocale(),
            t('installedView.skillsTab.today'),
            t('installedView.skillsTab.yesterday'),
          ),
        })
  }
  const rows = (list: readonly EnrichedInstalledSkill[], dated = false) => (
    <RowList>
      {list.map((item) => {
        const thing = byId.get(item.skill.id)
        return (
          thing && (
            <HereRow
              key={thing.key}
              thing={thing}
              work={work}
              said={dated ? lastUsed(item) : null}
            />
          )
        )
      })}
    </RowList>
  )

  // Turning the last of them off leaves the view with nothing to say, so it ends by itself.
  if (unused && unusedCount > 0) {
    const list = items.filter((item) => item.usage.unusedIn30Days).sort(longestUnusedFirst)
    const turnOff = async () => {
      setTurning(true)
      try {
        const ids = list.flatMap(({ skill }) => (skill.on ? [skill.id] : []))
        if (await setSkillsOnBatch(scope, ids, false)) setUnused(false)
      } finally {
        setTurning(false)
      }
    }
    return (
      <Shelf
        title={t('installedView.skillsTab.notUsedIn30Days')}
        note={list.length}
        end={
          <>
            <MarketButton onClick={() => setUnused(false)}>
              {t('market.installed.showAll')}
            </MarketButton>
            <MarketButton busy={turning} disabled={work.offline} onClick={() => void turnOff()}>
              {t('installedView.skillsTab.turnAllOff', { count: list.length })}
            </MarketButton>
          </>
        }
      >
        {rows(list, true)}
        <p className="mkt-note">{t('installedView.skillsTab.offNote')}</p>
      </Shelf>
    )
  }

  const groups = Map.groupBy(items, (item) =>
    grouping === 'use' ? item.useGroup : grouping === 'publisher' ? item.publisherName : '',
  )
  const names = [...groups.keys()].sort((a, b) =>
    grouping === 'use'
      ? USE_ORDER.indexOf(a as InstalledSkillUseGroup) -
        USE_ORDER.indexOf(b as InstalledSkillUseGroup)
      : groups.get(b)!.length - groups.get(a)!.length || a.localeCompare(b),
  )
  const nameOfUse = (use: string): string =>
    use === 'other'
      ? t('installedView.skillsTab.otherGroup')
      : t(`skillsPage.scenarios.${use as Exclude<InstalledSkillUseGroup, 'other'>}`)

  return (
    <>
      {(unusedCount > 0 || many) && (
        <div className="mkt-under">
          {unusedCount > 0 && (
            <>
              <span>
                {t('installedView.skillsTab.unusedHintLead', { count: unusedCount })}{' '}
                {t('installedView.skillsTab.unusedHintBody')}
              </span>
              <MarketButton onClick={() => setUnused(true)}>
                {t('installedView.skillsTab.showThem')}
              </MarketButton>
            </>
          )}
          <span className="mkt-under__sp" />
          {many && (
            <MarketPick
              label={
                grouping === 'none'
                  ? t('installedView.skillsTab.groupByLabel')
                  : t(`installedView.skillsTab.groupBy.${grouping}`)
              }
              menuLabel={t('installedView.skillsTab.groupByLabel')}
            >
              {(close) =>
                GROUPINGS.map((id) => (
                  <MarketChoice
                    key={id}
                    on={grouping === id}
                    label={t(`installedView.skillsTab.groupBy.${id}`)}
                    onSelect={() => {
                      setChosen(id)
                      close()
                    }}
                  />
                ))
              }
            </MarketPick>
          )}
        </div>
      )}
      {grouping === 'none'
        ? rows(items)
        : names.map((name) => (
            <Shelf
              key={name}
              title={grouping === 'use' ? nameOfUse(name) : name}
              note={groups.get(name)!.length}
            >
              {rows(groups.get(name)!)}
            </Shelf>
          ))}
    </>
  )
}

const USE_ORDER: readonly InstalledSkillUseGroup[] = [...SKILL_SCENARIO_ORDER, 'other']
