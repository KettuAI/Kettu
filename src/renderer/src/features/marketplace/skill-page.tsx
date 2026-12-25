// The page of a skill that is no listing of the Kettu Marketplace: one of the skills catalog, one
// the user added from GitHub or a folder, one of Kettu's own, or one that is here while its listing
// is gone or can not be read.

import { useEffect } from 'react'
import { FolderSyncIcon, Link01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { BUILTIN_SKILL_GROUP, type KettuBuiltinGroup } from '@shared/kettu-builtin'
import { thingKey } from '@shared/marketplace-computers'
import { inferSkillScenario } from '@shared/marketplace-discover'
import {
  displayTitle,
  LARGE_SKILL_BYTES,
  skillTitle,
  type BuiltinSkill,
  type CatalogSkill,
} from '@shared/marketplace'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { copyOrTell } from '@renderer/lib/clipboard'
import { storageBytes } from '@renderer/lib/format'
import { scopeOfHost, useHostScope, type HostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { openBuiltinMcpGroup, setBuiltinSkillOn, updateManagedSkill } from './actions'
import { useBusy } from './hooks'
import { ItemAlert, ItemBones, ItemFrame, ItemGone, ItemNotice, type ItemBack } from './item-frame'
import { skillPrompts } from './item-page-model'
import { ItemButton, ItemPage } from './market-item'
import { ComputersShelf } from './market-item-parts'
import { licenseFact, sourceFact } from './market-facts'
import { catalogMaker, KETTU_MAKER } from './makers'
import { MarketButton, MarketStatus } from './market-ui'
import { BUILTIN_SKILL_PREFIX, catalogSkill, itemKey, keptItemKey } from './model'
import { useMarketplaceScopeInfo, useMultiHostSkillStatus } from './multi-host'
import { tryInNewSession } from './ready'
import type { GoneWords } from './server-page'
import { catalogSkillGet, getSkill } from './skill-get'
import { SkillTextShelf, SkillUseShelf } from './skill-text'
import { useSkillFiles } from './skill-files'
import { SkillView } from './skill-view'
import { skillSubject } from './tile-art'
import { ItemTile } from './tiles'
import { useSameName } from './use-same-name'

interface PageProps {
  id: string
  tab: MarketplaceTab
  back: ItemBack
}

/** A skill by its id: the catalog's, the user's own, or one of Kettu's. */
export function SkillPage({ gone, ...page }: PageProps & { gone?: GoneWords }) {
  return page.id.startsWith(BUILTIN_SKILL_PREFIX) ? (
    <BuiltinSkillPage name={page.id.slice(BUILTIN_SKILL_PREFIX.length)} back={page.back} />
  ) : (
    <ManagedSkillPage {...page} gone={gone} />
  )
}

/** Reads what the user's own folder holds by now, for the one skill the page is about. */
function useFolderState(id: string, local: boolean): void {
  const { hostId, useMarketplaceStore } = useHostScope()
  const offline = useHostAway(hostId) !== null
  useEffect(() => {
    if (local && !offline) void useMarketplaceStore.getState().loadLocalSkillSources([id])
  }, [useMarketplaceStore, id, local, offline])
}

function ManagedSkillPage({ id, tab, back, gone }: PageProps & { gone?: GoneWords }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { useMarketplaceStore } = scope
  const loaded = useMarketplaceStore((s) => s.skills !== null)
  const loading = useMarketplaceStore((s) => s.skillsLoading)
  const kept = scope.useSettingsStore(
    (s) => s.settings.marketplace.skills.find((skill) => skill.id === id) ?? null,
  )
  const newer = useMarketplaceStore((s) => s.skillUpdates[id]?.hasUpdate ?? false)
  const entry = loaded ? catalogSkill(scope, id) : null
  const busy = useBusy(busyKey('skill', id))
  const same = useSameName(id, entry?.name)
  const files = useSkillFiles(
    id,
    kept ? 'installed' : entry ? 'catalog' : null,
    kept?.version ?? null,
  )
  const local = kept?.source === 'local'
  useFolderState(id, local)

  if (!entry && !kept) {
    return (
      <ItemFrame back={back}>
        {loading || !loaded ? (
          <ItemBones />
        ) : (
          <ItemGone title={t('skill.missingTitle')} line={t('skill.missingText')}>
            <MarketButton onClick={back.onBack}>{t('listing.backToDirectory')}</MarketButton>
          </ItemGone>
        )}
      </ItemFrame>
    )
  }

  const slug = kept?.name ?? entry!.name
  const name = kept ? skillTitle(kept) : displayTitle(slug)
  const trusted = entry ? (entry.trust ?? (entry.official ? 'official' : 'community')) : null
  const repository = entry?.repository ?? (kept?.source === 'github' ? kept.origin : null)
  const version = kept?.version?.slice(0, 7)
  const blocked = entry?.blocked && (!kept || newer) ? entry.blocked : null
  const get = entry && !same && !entry.blocked
  return (
    <SkillView
      back={back}
      thing={{
        item: itemKey({ kind: 'skill', id }),
        id,
        name,
        slug,
        line: entry?.description ?? kept?.description ?? null,
        tile: (size) => (
          <ItemTile
            subject={skillSubject(slug, entry ? inferSkillScenario(entry) : undefined)}
            size={size === 'big' ? 'big' : undefined}
          />
        ),
        maker: entry ? catalogMaker(entry.publisher, trusted !== 'community') : null,
        origin: !entry && local ? t('listing.manual') : undefined,
        kept,
        files,
        examples: skillPrompts(slug, name, t),
        tools: entry?.allowedTools ?? [],
        repository,
        facts: [
          kept
            ? version
              ? { label: t('market.facts.version'), value: version }
              : null
            : { label: t('market.facts.worksWith'), value: t('market.facts.allAgents') },
          licenseFact(t, entry?.license),
          sourceFact(t, repository),
          local ? { label: t('skill.side.folder'), value: kept.origin } : null,
          local && kept.displayName
            ? { label: t('skill.side.agentsCallIt'), value: kept.name }
            : null,
        ],
        get: get ? () => void getSkill(scope, catalogSkillGet(entry)) : null,
        size: largeSize(entry, t),
        update:
          kept && newer && !blocked
            ? { version: null, busy, run: () => void updateManagedSkill(scope, kept) }
            : null,
        menu: [
          entry && {
            label: t('market.do.copyLink'),
            icon: Link01Icon,
            onSelect: () => {
              const link = `${entry.repository}/tree/HEAD/${entry.path}`
              void copyOrTell(link, () =>
                toast(t('market.do.copied'), undefined, { tone: 'success' }),
              )
            },
          },
        ],
        notice: gone ? (
          <ItemAlert title={gone.title} line={gone.line(name)} />
        ) : same && !kept ? (
          <ItemAlert title={t('skill.nameTaken', same)} />
        ) : blocked ? (
          <ItemAlert
            title={t(kept ? 'skill.updateBlocked' : 'skill.blocked', { reason: blocked })}
          />
        ) : undefined,
        computers: entry && (
          <SkillComputers
            id={id}
            name={entry.name}
            blocked={entry.blocked ?? null}
            tab={tab}
            onInstall={(on) => void getSkill(on, catalogSkillGet(entry))}
          />
        ),
      }}
    />
  )
}

type T = ReturnType<typeof useTranslation<'marketplace'>>['t']

function largeSize(entry: CatalogSkill | null, t: T): string | null {
  const size = entry?.size
  if (!size || size.bytes < LARGE_SKILL_BYTES || entry.blocked) return null
  return t('skill.large', { size: storageBytes(size.bytes), count: size.files })
}

/** The user's computers, which of them have the skill and why one can not. */
export function SkillComputers({
  id,
  name,
  blocked = null,
  tab,
  onInstall,
}: {
  id: string
  name: string
  blocked?: string | null
  tab: MarketplaceTab
  onInstall: (scope: HostScope) => void
}) {
  const { t } = useTranslation('marketplace')
  const { hasMultipleComputers, allHosts, selectHost } = useMarketplaceScopeInfo()
  const multi = useMultiHostSkillStatus(id, name, hasMultipleComputers)
  if (!hasMultipleComputers) return null
  const conflicts = new Map<string | null, string>()
  for (const host of allHosts) {
    const clash = multi.conflictNameForHost(host.id)
    if (blocked) conflicts.set(host.id, blocked)
    else if (clash) conflicts.set(host.id, t('multiHost.detail.nameTaken', { name: clash }))
  }
  return (
    <ComputersShelf
      itemKey={thingKey('skills', id)}
      facts={{}}
      installedKey={(hostId) => (multi.isHostInstalled(hostId) ? thingKey('skills', id) : null)}
      isBusy={multi.isHostBusy}
      conflicts={conflicts}
      onInstall={(hostId) => onInstall(scopeOfHost(hostId))}
      onManage={(hostId) => {
        selectHost(hostId)
        openMarketplace({ item: keptItemKey('skill', id), tab })
      }}
    />
  )
}

// Stable while the settings and the list of skills are not read yet, so a selector gives the same
// value each time.
const NO_SKILLS: readonly string[] = []
const NO_GROUPS: readonly KettuBuiltinGroup[] = []
const NO_BUILTINS: readonly BuiltinSkill[] = []

/**
 * One of Kettu's own skills: what it says and its switch. It goes off with the group of built-in
 * tools it is about, and there is nothing to uninstall.
 */
function BuiltinSkillPage({ name, back }: { name: string; back: ItemBack }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const disabled = scope.useSettingsStore(
    (s) => s.settings.marketplace.disabledBuiltinSkills ?? NO_SKILLS,
  )
  const offGroups = scope.useSettingsStore((s) => s.settings.mcp.kettu.disabledGroups ?? NO_GROUPS)
  const all = scope.useMarketplaceStore((s) => s.skills?.builtIn ?? NO_BUILTINS)
  const item = all.find((skill) => skill.name === name)
  const files = useSkillFiles(name, 'builtin')
  const group = item?.group ?? BUILTIN_SKILL_GROUP[name]
  const offWithGroup =
    item?.disabledByGroup === true || (group !== undefined && offGroups.includes(group))
  const on = !offWithGroup && !disabled.includes(name)
  const title = displayTitle(name)
  const tile = <ItemTile subject={skillSubject(name)} size="big" />
  const status = t(offWithGroup ? 'skills.disabledByMcp' : on ? 'market.is.on' : 'market.is.off')
  return (
    <ItemPage
      item={itemKey({ kind: 'skill', id: `${BUILTIN_SKILL_PREFIX}${name}` })}
      back={back}
      tile={tile}
      name={title}
      kindLabel={[t('kind.skill'), t('kettu.builtIn')].join(' · ')}
      line={item?.description ?? files?.description ?? null}
      about={{
        name: title,
        kind: 'skill',
        tile: <ItemTile subject={skillSubject(name)} />,
        maker: KETTU_MAKER,
        listing: null,
        mine: false,
        version: null,
        installed: true,
        repository: null,
        website: null,
      }}
      action={
        offWithGroup && group ? (
          <ItemButton deed="own" onClick={() => openBuiltinMcpGroup(group)}>
            {t('skills.enableInMcp')}
          </ItemButton>
        ) : on ? (
          <ItemButton deed="own" onClick={() => tryInNewSession(scope.hostId)}>
            {t('market.do.tryNew')}
          </ItemButton>
        ) : (
          <ItemButton deed="own" onClick={() => void setBuiltinSkillOn(scope, name, true)}>
            {t('market.do.turnOn')}
          </ItemButton>
        )
      }
      state={
        <>
          <MarketStatus tone={on ? 'ok' : 'off'}>{status}</MarketStatus>
          <SettingSwitch
            label={t('listing.switch', { name: title })}
            checked={on}
            disabled={offWithGroup}
            onChange={(next) => void setBuiltinSkillOn(scope, name, next)}
          />
        </>
      }
      facts={[
        { label: t('market.facts.worksWith'), value: t('market.facts.allAgents') },
        { label: t('market.facts.source'), value: t('builtin.facts.builtInto') },
        group
          ? {
              label: t('skills.linkedMcpGroup'),
              value: t(`builtin.groups.${group}`),
              onClick: () => openBuiltinMcpGroup(group),
            }
          : null,
      ]}
      notice={
        offWithGroup ? (
          <ItemNotice
            icon={FolderSyncIcon}
            warn
            title={t('skills.disabledByMcp')}
            line={t('skills.disabledByMcpHint')}
          />
        ) : undefined
      }
    >
      <SkillUseShelf name={name} />
      <SkillTextShelf files={files} />
    </ItemPage>
  )
}
