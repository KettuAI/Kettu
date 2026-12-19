// Skills Kettu keeps on the host and hands to the agents it is given to: their rows, the install
// form and their listing.

import { lazy, Suspense, useEffect, useState, type FormEvent } from 'react'
import {
  Alert02Icon,
  ArrowReloadHorizontalIcon,
  Delete02Icon,
  File01Icon,
  File02Icon,
  MoreHorizontalIcon,
  RefreshIcon,
  Shield01Icon,
  Tick02Icon,
  Upload04Icon,
  UserMultiple02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { BUILTIN_SKILL_GROUP, type KettuBuiltinGroup } from '@shared/kettu-builtin'
import type {
  BuiltinSkill,
  CatalogSkill,
  MarketSkill,
  SkillFilesResult,
  SkillTrust,
} from '@shared/marketplace'
import {
  describeAgentSelection,
  isAgentCardPicked,
  toggleAgentCardChoice,
} from '@shared/marketplace-item'
import { displayTitle } from '@shared/marketplace'
import { thingKey } from '@shared/marketplace-computers'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Markdown } from '@renderer/features/session/markdown'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { bytes } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { scopeOfHost, useHostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import {
  installSkill,
  openBuiltinMcpGroup,
  reloadKeptSkill,
  removeSkill,
  setBuiltinSkillOn,
  setSkillAgents,
  setSkillOn,
  updateManagedSkill,
  type AgentChoice,
} from './actions'
import { ConfirmDialog, SkillAgentsDialog } from './dialogs'
import { checkInstalledSkillUpdate } from './detail-update-check'
import { ComputerRail } from './computer-rail'
import { DiscoverEntryItem } from './discover-views'
import { useAgentName, useBusy, useChoosableAgents, useKeptSkill } from './hooks'
import { AgentPicker } from './install'
import { backLabelForTab, skillExamplePrompts, type NeedItem } from './item-page-model'
import {
  BeforeYouInstallBox,
  InstalledStatePill,
  ItemFactsStrip,
  ItemHero,
  PublisherBox,
  SingleColumnMoreSection,
  TryAskingSection,
  WorksWithValue,
} from './item-page-parts'
import { runBatchHostInstall, useMarketplaceScopeInfo, useMultiHostSkillStatus } from './multi-host'
import { MultiHostInstallAction } from './multi-host-ui'
import { requestQuickAgents } from './quick-agents'
import { BUILTIN_SKILL_PREFIX, catalogSkill, itemKey, keptItemKey } from './model'
import { ListingFrame, ListingSkeleton, Missing } from './parts'
import type { FolderChoice } from './published-hooks'

const PublishFolderDialog = lazy(() =>
  import('./publish-dialogs').then((module) => ({ default: module.PublishFolderDialog })),
)
import { AddControl, ItemRow, KindTag, OfficialBadge, Publisher } from './rows'
import { skillSubject } from './tile-art'
import { ItemTile } from './tiles'
import { usePluginItemOff } from './plugin-hooks'
import { isPluginItem } from './plugin-model'
import { FromPlugin } from './plugin-ui'

export function SkillRow({
  skill,
  tab,
  fresh,
}: {
  skill: CatalogSkill
  tab: MarketplaceTab
  fresh?: boolean
}) {
  const { t } = useTranslation('marketplace')
  const open = () => openMarketplace({ item: itemKey({ kind: 'skill', id: skill.id }), tab })
  const kept = useKeptSkill(skill.id)
  const busy = useBusy(busyKey('skill', skill.id))
  const isOfficial = skill.official || skill.trust === 'official'
  return (
    <ItemRow
      title={displayTitle(skill.name)}
      subject={skillSubject(skill.name)}
      tag={isOfficial ? <OfficialBadge /> : undefined}
      meta={
        <>
          <KindTag kind="skill" />
          <Publisher name={skill.publisher} />
        </>
      }
      line={skill.description}
      fresh={fresh}
      onOpen={open}
      end={
        <AddControl
          name={displayTitle(skill.name)}
          label={t('row.add')}
          state={busy ? 'busy' : kept ? 'on' : 'off'}
          onOpen={open}
          form={(close) => <SkillInstallForm skill={skill} onDone={close} />}
        />
      }
    />
  )
}

/**
 * The skill Kettu keeps under another id with this name, and where it is from: an agent keeps only
 * one of two skills with one name, so the host refuses the second.
 */
function useSameName(skill: CatalogSkill): { name: string; from: string } | null {
  const scope = useHostScope()
  const other = scope.useSettingsStore((s) =>
    s.settings.marketplace.skills.find((x) => x.name === skill.name && x.id !== skill.id),
  )
  if (!other) return null
  return { name: other.name, from: catalogSkill(scope, other.id)?.publisher ?? other.origin }
}

/**
 * Install: all agents or some; the host copies the skill's files, then Kettu keeps it. The tools it
 * lets the agent use without asking are named first.
 */
function SkillInstallForm({ skill, onDone }: { skill: CatalogSkill; onDone: () => void }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [agents, setAgents] = useState<AgentChoice>('all')
  const taken = useSameName(skill)
  const tools = skill.allowedTools ?? []
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (taken) return
    onDone()
    void installSkill(scope, { kind: 'catalog', id: skill.id }, agents, skill.id)
  }
  return (
    <form className="k-mkt-install" onSubmit={submit}>
      <b>{t('install.title', { name: displayTitle(skill.name) })}</b>
      <span>{t('skill.installNote')}</span>
      {tools.length > 0 && (
        <div className="k-mkt-install__runs">
          <Icon icon={Shield01Icon} size={13} />
          <span>
            <small>{t('skill.toolsShort')}</small>
            <code className="k-mkt-mono" data-selectable="">
              {tools.join(', ')}
            </code>
          </span>
        </div>
      )}
      {taken ? (
        <em className="k-mkt-warn">
          <Icon icon={Alert02Icon} size={13} />
          {t('skill.nameTaken', taken)}
        </em>
      ) : (
        <div className="k-mkt-install__field">
          <small>{t('install.useIn')}</small>
          <AgentPicker value={agents} onChange={setAgents} label={t('install.useIn')} forSkills />
        </div>
      )}
      <Button size="sm" type="submit" disabled={!!taken}>
        {t('install.submit')}
      </Button>
    </form>
  )
}

/** Who a skill goes to, as a list of names, or every agent. */
function useAgentsLine(agents: AgentChoice): string {
  const { t } = useTranslation('marketplace')
  const agentName = useAgentName()
  if (agents === 'all') return t('listing.everyAgent')
  return new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(
    agents.map((id) => agentName(id)),
  )
}

/** 剥离 YAML frontmatter 以便 Markdown 预览清爽呈现正文。 */
function stripFrontmatter(md: string): string {
  return md.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n)+/, '')
}

/** 技能 SKILL.md 预览与文件树区（支持已安装、内置与本地缓存目录技能）。 */
function SkillFilesPreview({ id, kind }: { id: string; kind: 'installed' | 'builtin' }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const requestKey = `${scope.hostId ?? ''}|${kind}|${id}`
  const [state, setState] = useState<{ key: string; data: SkillFilesResult | null } | null>(null)

  useEffect(() => {
    let live = true
    scope
      .request('market.skillFiles', { id, kind })
      .then((res) => {
        if (live) setState({ key: requestKey, data: res })
      })
      .catch(() => {
        if (live) setState({ key: requestKey, data: null })
      })
    return () => {
      live = false
    }
  }, [scope, id, kind, requestKey])

  const settled = state?.key === requestKey
  if (!settled) {
    return (
      <section className="k-v2-skill-section">
        <h3>{t('skills.files.heading')}</h3>
        <p className="k-pub-checking" role="status">
          <TurnDots phase="working" />
          {t('skills.files.loading')}
        </p>
      </section>
    )
  }
  const data = state.data
  if (!data || typeof data.skillMd !== 'string') return null
  const body = stripFrontmatter(data.skillMd).trim() || data.skillMd
  const hasFiles = data.files.length > 0
  return (
    <section className="k-v2-skill-section">
      <h3>{t('skills.files.heading')}</h3>
      <div className="k-v2-skill-viewer" data-single={!hasFiles ? '' : undefined}>
        <div className="k-v2-skill-md">
          <Markdown markdown={body} className="markdown-compact" hardBreaks={false} />
        </div>
        {hasFiles && (
          <aside className="k-v2-skill-tree">
            <h4>{t('skills.files.treeTitle', { count: data.files.length })}</h4>
            <ul>
              {data.files.map((file) => (
                <li key={file.path}>
                  <span className="k-v2-skill-tree__file" title={file.path}>
                    <Icon icon={File01Icon} size={13} />
                    <code className="k-mkt-mono">{file.path}</code>
                  </span>
                  <span className="k-v2-skill-tree__size">{bytes(file.size)}</span>
                </li>
              ))}
            </ul>
          </aside>
        )}
      </div>
    </section>
  )
}

// 避免缺省配置或技能列表尚未加载时 selector 每次返回新数组引用，触发 React #185 无限更新循环。
const EMPTY_DISABLED_BUILTIN_SKILLS: readonly string[] = []
const EMPTY_DISABLED_MCP_GROUPS: readonly KettuBuiltinGroup[] = []
const EMPTY_BUILTIN_SKILLS: readonly BuiltinSkill[] = []

/** 内置 kettu-* 技能专属详情页：可浏览 SKILL.md 与文件树，并可独立开关（#3002）及与内置 MCP 能力组联动。 */
function BuiltinSkillListing({ name, back }: { name: string; back: () => void }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const disabledList = scope.useSettingsStore(
    (s) => s.settings.marketplace.disabledBuiltinSkills ?? EMPTY_DISABLED_BUILTIN_SKILLS,
  )
  const disabledGroups = scope.useSettingsStore(
    (s) => s.settings.mcp.kettu.disabledGroups ?? EMPTY_DISABLED_MCP_GROUPS,
  )
  const builtIns = scope.useMarketplaceStore((s) => s.skills?.builtIn ?? EMPTY_BUILTIN_SKILLS)
  const item = builtIns.find((s) => s.name === name) ?? null
  const group = item?.group ?? BUILTIN_SKILL_GROUP[name]
  const disabledByGroup =
    item?.disabledByGroup === true || (group !== undefined && disabledGroups.includes(group))
  const enabled = !disabledByGroup && !disabledList.includes(name)
  const allAgents = useChoosableAgents()

  return (
    <ListingFrame back={back} rise>
      <header className="k-mkt-head">
        <ItemTile subject={skillSubject(name)} size="big" />
        <span className="k-mkt-head__title">
          <span className="k-mkt-head__name">
            <h1>{displayTitle(name)}</h1>
            <KindTag kind="skill" />
            <span className="k-v2-tag" data-tone="accent">
              {t('kettu.builtIn')}
            </span>
            {disabledByGroup && <span className="k-v2-tag">{t('skills.disabledByMcp')}</span>}
          </span>
          <span className="k-mkt-head__pub">
            Kettu
            <OfficialBadge />
            <span className="k-mkt-head__trust" aria-hidden>
              {t('listing.official')}
            </span>
          </span>
          {item?.description && <span className="k-mkt-head__line">{item.description}</span>}
        </span>
        <span className="k-mkt-head__act">
          {disabledByGroup && group && (
            <Button size="sm" variant="secondary" onClick={() => openBuiltinMcpGroup(group)}>
              {t('skills.enableInMcp')}
            </Button>
          )}
          <SettingSwitch
            label={t('listing.switch', { name })}
            checked={enabled}
            disabled={disabledByGroup}
            onChange={(on) => void setBuiltinSkillOn(scope, name, on)}
          />
        </span>
      </header>

      <div className="k-mkt-facts">
        <span>
          <small>{t('listing.facts.worksWith')}</small>
          <b className="k-mkt-facts__agents">
            {allAgents.slice(0, 6).map((agent) => (
              <AgentMark key={agent.id} agent={agent.id} size={15} />
            ))}
            <span className="k-mkt-facts__text">{t('listing.everyAgent')}</span>
          </b>
        </span>
        <span>
          <small>{t('listing.facts.source')}</small>
          <b>{t('builtin.facts.builtInto')}</b>
        </span>
        {group && (
          <span>
            <small>{t('skills.linkedMcpGroup')}</small>
            <b>
              <Button size="sm" variant="ghost" onClick={() => openBuiltinMcpGroup(group)}>
                {t(`builtin.groups.${group}`)}
              </Button>
            </b>
          </span>
        )}
      </div>

      <div className="k-mkt-body" data-single="">
        <div className="k-mkt-body__main">
          <p className="k-mkt-section-note">
            {disabledByGroup ? t('skills.disabledByMcpHint') : t('skills.builtinNote')}
          </p>
        </div>
      </div>

      <SkillFilesPreview id={name} kind="builtin" />
    </ListingFrame>
  )
}

/** A skill's listing: the catalog's entry, or the skill Kettu keeps, added from elsewhere. */
export function SkillListing({
  id,
  tab,
  back,
}: {
  id: string
  tab: MarketplaceTab
  back: () => void
}) {
  if (id.startsWith(BUILTIN_SKILL_PREFIX)) {
    return <BuiltinSkillListing name={id.slice(BUILTIN_SKILL_PREFIX.length)} back={back} />
  }
  return <ManagedSkillListing id={id} tab={tab} back={back} />
}

/** Compact code preview of SKILL.md with toggle to expand full Markdown + file list. */
function SkillInstructionsSection({ id }: { id: string }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const requestKey = `${scope.hostId ?? ''}|installed|${id}`
  const [state, setState] = useState<{ key: string; data: SkillFilesResult | null } | null>(null)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    let live = true
    scope
      .request('market.skillFiles', { id, kind: 'installed' })
      .then((res) => {
        if (live) setState({ key: requestKey, data: res })
      })
      .catch(() => {
        if (live) setState({ key: requestKey, data: null })
      })
    return () => {
      live = false
    }
  }, [scope, id, requestKey])

  if (state?.key !== requestKey) return null
  const data = state.data
  if (!data || typeof data.skillMd !== 'string') return null

  const otherFiles = data.files.filter((file) => file.path.toLowerCase() !== 'skill.md')
  const totalBytes = data.files.reduce((sum, file) => sum + file.size, 0)
  const body = stripFrontmatter(data.skillMd).trim() || data.skillMd

  return (
    <section>
      <h2>{t('redesign.skill.whatItTells')}</h2>
      {expanded ? (
        <div className="k-v2-skill-viewer" data-single={data.files.length === 0 ? '' : undefined}>
          <div className="k-v2-skill-md">
            <Markdown markdown={body} className="markdown-compact" hardBreaks={false} />
          </div>
          {data.files.length > 0 && (
            <aside className="k-v2-skill-tree">
              <h4>{t('skills.files.treeTitle', { count: data.files.length })}</h4>
              <ul>
                {data.files.map((file) => (
                  <li key={file.path}>
                    <span className="k-v2-skill-tree__file" title={file.path}>
                      <Icon icon={File01Icon} size={13} />
                      <code className="k-mkt-mono">{file.path}</code>
                    </span>
                    <span className="k-v2-skill-tree__size">{bytes(file.size)}</span>
                  </li>
                ))}
              </ul>
            </aside>
          )}
        </div>
      ) : (
        <div className="mx-md-card">
          <Markdown markdown={body} className="markdown-compact" hardBreaks={false} />
        </div>
      )}
      <div className="mx-md-card__foot">
        <Button
          size="sm"
          variant="secondary"
          icon={<Icon icon={File02Icon} size={14} />}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? t('redesign.skill.collapseFiles') : t('redesign.skill.openSkillMd')}
        </Button>
        {otherFiles.length > 0 ? (
          <span>
            {t('itemPage.skill.moreFiles', {
              count: otherFiles.length,
              size: bytes(totalBytes),
            })}
          </span>
        ) : totalBytes > 0 ? (
          <span>{t('itemPage.skill.fileSizeOnly', { size: bytes(totalBytes) })}</span>
        ) : null}
      </div>
    </section>
  )
}

/** Right-rail per-agent switch list for an installed skill. */
function SkillAgentsRailCard({ skill }: { skill: MarketSkill }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const agents = useChoosableAgents()
  const eligible = agents.filter((agent) => agent.skills !== false)
  const eligibleIds = eligible.map((agent) => agent.id)
  const summary = describeAgentSelection(skill.agents, eligible)
  const excludedText =
    summary.excludedNames.length > 0
      ? new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(summary.excludedNames)
      : ''

  if (eligible.length === 0) return null

  return (
    <section className="mx-side-group">
      <h3>{t('redesign.install.whoCanUse')}</h3>
      <div className="mx-cardlist">
        {eligible.map((agent) => {
          const on = isAgentCardPicked(skill.agents, agent.id, eligibleIds)
          return (
            <div key={agent.id} className="mx-cardli mx-cardli--center">
              <span className="mx-cardli__ic" aria-hidden="true">
                <AgentMark agent={agent.id} size={15} hostId={scope.hostId} dot={null} />
              </span>
              <div className="mx-cardli__body">
                <div className="mx-cardli__title">{agent.name}</div>
              </div>
              <div className="mx-cardli__end">
                <SettingSwitch
                  label={agent.name}
                  checked={on}
                  onChange={() =>
                    void setSkillAgents(
                      scope,
                      skill.id,
                      toggleAgentCardChoice(skill.agents, agent.id, eligibleIds),
                    )
                  }
                />
              </div>
            </div>
          )
        })}
      </div>
      <p className="mx-side-caption">
        {summary.allSelected
          ? t('itemPage.skill.newAgentsGetIt')
          : t('itemPage.skill.excludedAgentsNote', { agents: excludedText })}
      </p>
    </section>
  )
}

function ManagedSkillListing({
  id,
  tab,
  back,
}: {
  id: string
  tab: MarketplaceTab
  back: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { isMultiHost, targetHosts } = useMarketplaceScopeInfo()
  const { useMarketplaceStore, useSettingsStore } = scope
  const loaded = useMarketplaceStore((s) => s.skills)
  const loading = useMarketplaceStore((s) => s.skillsLoading)
  const kept = useSettingsStore((s) => s.settings.marketplace.skills.find((x) => x.id === id))
  const updateInfo = useMarketplaceStore((s) => s.skillUpdates[id])
  const entry = loaded ? catalogSkill(scope, id) : null
  const showMultiHost = isMultiHost && Boolean(entry)
  const multi = useMultiHostSkillStatus(id, entry?.name, showMultiHost)
  const agentsLine = useAgentsLine(kept?.agents ?? 'all')
  const busy = useBusy(busyKey('skill', id))
  const backLabel = backLabelForTab(tab, t)

  const skillsCrumb = t('page.tabs.skills')
  const openSkillsCrumb = () =>
    openMarketplace({
      tab: tab === 'installed' ? 'installed' : 'skills',
      ...(tab === 'installed' ? { subtab: 'skills' as const } : {}),
    })

  if (!entry && !kept) {
    return (
      <ListingFrame back={back} label={backLabel} crumb={skillsCrumb} onCrumb={openSkillsCrumb}>
        {loading || !loaded ? <ListingSkeleton /> : <Missing back={back} />}
      </ListingFrame>
    )
  }

  const name = kept?.name ?? entry!.name
  const title = displayTitle(name)
  const description = entry?.description ?? kept?.description ?? null
  const publisher = entry?.publisher ?? null
  const official = entry?.official ?? false
  const trust: SkillTrust | null = entry
    ? (entry.trust ?? (official ? 'official' : 'community'))
    : null
  const verified = Boolean(trust && trust !== 'community')
  const license = entry?.license ?? null
  const tools = entry?.allowedTools ?? []
  const repository = entry?.repository ?? (kept?.source === 'github' ? kept.origin : null)
  const repoSlug = repository ? repository.replace(/^https?:\/\/github\.com\//i, '') : null
  const version = kept?.version ?? entry?.version ?? null
  const related =
    kept?.source === 'plugin'
      ? []
      : (loaded?.catalog ?? [])
          .filter((s) => s.id !== id && (publisher ? s.publisher === publisher : true))
          .slice(0, 3)

  const sameName = entry
    ? scope.useSettingsStore
        .getState()
        .settings.marketplace.skills.find((x) => x.name === entry.name && x.id !== entry.id)
    : null

  const sourceFact =
    repoSlug ?? (kept?.source === 'local' ? t('listing.addedByYou') : (kept?.origin ?? null))
  const facts = [
    {
      label: t('listing.facts.worksWith'),
      value: <WorksWithValue label={kept ? agentsLine : undefined} />,
    },
    {
      label: t('redesign.item.runs'),
      value:
        tools.length > 0
          ? t('redesign.skill.usesToolsCount', { count: tools.length })
          : t('redesign.skill.textOnly'),
    },
    ...(sourceFact ? [{ label: t('itemPage.facts.source'), value: sourceFact }] : []),
    ...(version
      ? [
          {
            label: t('listing.facts.version'),
            value: version.slice(0, 7),
          },
        ]
      : []),
    ...(license ? [{ label: t('skill.side.license'), value: license }] : []),
  ]
  const prompts = skillExamplePrompts(title, t)

  const needs: NeedItem[] = [
    {
      icon: Tick02Icon,
      title: t('redesign.needs.nothingToSetUp'),
      detail: t('redesign.needs.noSignInDetail'),
      tone: 'ok',
    },
    tools.length > 0
      ? {
          icon: Shield01Icon,
          title: t('skill.tools'),
          detail: tools.join(', '),
        }
      : {
          icon: File02Icon,
          title: t('redesign.needs.instructionsOnly'),
          detail: t('redesign.needs.instructionsOnlyDetail'),
        },
  ]

  const installSkillOnHost = (targetHostId: string | null) => {
    if (!entry) return
    void installSkill(
      scopeOfHost(targetHostId),
      { kind: 'catalog', id: entry.id },
      'all',
      entry.id,
      {
        changeAgents: (installedId) =>
          requestQuickAgents({ kind: 'skill', id: installedId, hostId: targetHostId }),
      },
    )
  }

  const installSkillAllOnline = (hostIds: (string | null)[]) => {
    if (!entry) return
    void runBatchHostInstall(
      title,
      targetHosts,
      hostIds,
      (targetScope, _host, fail) =>
        installSkill(targetScope, { kind: 'catalog', id: entry.id }, 'all', entry.id, {
          silentToast: true,
          silentError: true,
          onError: fail,
        }),
      { key: thingKey('skills', entry.id), kind: 'skills' },
    )
  }

  return (
    <ListingFrame back={back} label={backLabel} crumb={skillsCrumb} onCrumb={openSkillsCrumb} rise>
      <ItemHero
        tile={<ItemTile subject={skillSubject(name)} size="big" />}
        name={title}
        publisher={publisher ?? (kept?.source === 'local' ? t('listing.addedByYou') : null)}
        verified={verified}
        kindLabel={t('kind.skill')}
        description={description}
        actions={
          showMultiHost ? (
            <MultiHostInstallAction
              itemName={title}
              summary={multi.summary}
              busy={multi.busy}
              size="md"
              heroPrimary
              hostReason={(hostId) => {
                const clash = multi.conflictNameForHost(hostId)
                return clash ? t('multiHost.detail.nameTaken', { name: clash }) : null
              }}
              onInstallHost={installSkillOnHost}
              onInstallAllOnline={installSkillAllOnline}
            />
          ) : (
            <>
              {kept && updateInfo?.hasUpdate && (
                <Button
                  size="md"
                  loading={busy}
                  onClick={() => void updateManagedSkill(scope, kept)}
                >
                  {t('skills.updateNow')}
                </Button>
              )}
              {kept?.source === 'local' && (
                <Button
                  size="md"
                  variant="secondary"
                  loading={busy}
                  icon={<Icon icon={RefreshIcon} size={14} />}
                  onClick={() => void reloadKeptSkill(scope, kept)}
                >
                  {t('skills.reload')}
                </Button>
              )}
              {kept ? (
                <KeptSkillControls
                  skill={kept}
                  onRemoved={back}
                  compact={!!updateInfo?.hasUpdate}
                />
              ) : (
                entry && (
                  <Button
                    size="md"
                    variant="primary"
                    loading={busy}
                    disabled={Boolean(sameName)}
                    onClick={() => installSkillOnHost(scope.hostId)}
                  >
                    {busy ? t('install.installing') : t('row.install')}
                  </Button>
                )
              )}
            </>
          )
        }
      />

      {!showMultiHost && sameName && !kept && (
        <div className="mx-note" data-tone="warn">
          <Icon icon={Alert02Icon} size={15} />
          <span className="mx-note__text">
            {t('skill.nameTaken', {
              name: sameName.name,
              from: catalogSkill(scope, sameName.id)?.publisher ?? sameName.origin,
            })}
          </span>
        </div>
      )}

      <ItemFactsStrip facts={facts} />

      <div className="mx-cols">
        <div className="mx-main">
          {kept ? (
            <SkillInstructionsSection id={kept.id} />
          ) : (
            <section>
              <h2>{t('redesign.skill.whenAgentsUse')}</h2>
              <p className="mx-prose">{t('skill.howItWorks')}</p>
            </section>
          )}

          <TryAskingSection prompts={prompts} installed={Boolean(kept)} />

          {!kept && related.length > 0 && (
            <SingleColumnMoreSection heading={t('itemPage.moreSkills')}>
              {related.map((s, idx) => (
                <DiscoverEntryItem
                  key={s.id}
                  entry={{
                    kind: 'skill',
                    key: `skill:${s.id}`,
                    title: displayTitle(s.name),
                    subject: skillSubject(s.name),
                    skill: s,
                  }}
                  tab={tab}
                  variant="row"
                  first={idx === 0}
                />
              ))}
            </SingleColumnMoreSection>
          )}
        </div>

        <aside className="mx-side">
          {showMultiHost && (
            <ComputerRail
              itemKey={thingKey('skills', id)}
              facts={{}}
              installedKey={(hostId) =>
                multi.isHostInstalled(hostId) ? thingKey('skills', id) : null
              }
              isBusy={multi.isHostBusy}
              conflicts={
                new Map(
                  targetHosts.flatMap((host): [string | null, string][] => {
                    const clash = multi.conflictNameForHost(host.id)
                    return clash
                      ? [[host.id, t('multiHost.detail.nameTaken', { name: clash })]]
                      : []
                  }),
                )
              }
              onInstall={installSkillOnHost}
              onManage={(hostId) =>
                openMarketplace({ item: keptItemKey('skill', id), tab, hostId })
              }
            />
          )}
          {kept && <SkillAgentsRailCard skill={kept} />}
          <BeforeYouInstallBox
            title={kept ? t('redesign.item.whatItNeeds') : t('redesign.item.beforeYouInstall')}
            items={needs}
          />
          {!kept && publisher && (
            <PublisherBox
              name={publisher}
              verified={verified}
              subtitle={repoSlug ?? (verified ? t('itemPage.verifiedPublisher') : null)}
              repository={repository}
            />
          )}
          {kept?.source === 'local' && (
            <section className="mx-side-group">
              <h3>{t('skill.side.folder')}</h3>
              <div className="mx-pubcard">
                <p className="mx-mono" data-selectable="" style={{ margin: 0 }}>
                  {kept.origin}
                </p>
              </div>
            </section>
          )}
        </aside>
      </div>
    </ListingFrame>
  )
}

/** A kept skill's controls: Installed, its switch, and Choose agents and Remove in a menu. */
export function KeptSkillControls({
  skill,
  onRemoved,
  compact,
}: {
  skill: MarketSkill
  onRemoved?: () => void
  compact?: boolean
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const agentName = useAgentName()
  const cloudOff = useCloudOffHere()
  const [dialog, setDialog] = useState<'agents' | 'remove' | null>(null)
  const [publishChoice, setPublishChoice] = useState<FolderChoice | null>(null)
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const fromPlugin = isPluginItem(skill.id)
  const pluginOff = usePluginItemOff(skill.id)
  const canPublish = !isWeb && !fromPlugin && skill.source === 'local' && Boolean(skill.origin)
  const stateLabel = !skill.on
    ? t('itemPage.state.off')
    : skill.agents === 'all'
      ? t('itemPage.state.onForAllAgents')
      : skill.agents.length === 1
        ? t('itemPage.state.onForOneAgent', { agent: agentName(skill.agents[0]!) })
        : t('itemPage.state.onForAgents', { count: skill.agents.length })
  const handleCheckUpdates = async () => {
    if (checkingUpdates) return
    setCheckingUpdates(true)
    try {
      await checkInstalledSkillUpdate({
        scope,
        skill,
        name: displayTitle(skill.name),
        cloudOff,
      })
    } finally {
      setCheckingUpdates(false)
    }
  }
  return (
    <>
      {!compact && <InstalledStatePill label={stateLabel} tone={skill.on ? 'ok' : 'off'} />}
      {fromPlugin && <FromPlugin itemId={skill.id} />}
      <SettingSwitch
        label={t('listing.switch', { name: skill.name })}
        checked={skill.on}
        disabled={pluginOff}
        onChange={(on) => void setSkillOn(scope, skill.id, on)}
      />
      <Dropdown
        align="end"
        items={[
          ...(fromPlugin
            ? []
            : [
                {
                  label: checkingUpdates ? t('updates.checking') : t('updates.check'),
                  icon: ArrowReloadHorizontalIcon,
                  disabled: checkingUpdates,
                  onSelect: () => void handleCheckUpdates(),
                },
              ]),
          {
            label: t('listing.chooseAgents'),
            icon: UserMultiple02Icon,
            onSelect: () => setDialog('agents'),
          },
          ...(canPublish
            ? [
                {
                  label: t('v2.publishHere'),
                  icon: Upload04Icon,
                  onSelect: () => setPublishChoice({ path: skill.origin, draftId: null }),
                },
              ]
            : []),
          // What came with a plugin leaves with it, so there is nothing to remove alone.
          ...(fromPlugin
            ? []
            : [
                {
                  label: t('skill.remove'),
                  icon: Delete02Icon,
                  danger: true,
                  divider: true,
                  onSelect: () => setDialog('remove'),
                },
              ]),
        ]}
        trigger={({ open, toggle }) => (
          <button
            type="button"
            className="k-mkt-icon-btn"
            aria-label={t('listing.more', { name: skill.name })}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={toggle}
          >
            <Icon icon={MoreHorizontalIcon} size={16} />
          </button>
        )}
      />
      <SkillAgentsDialog
        skill={skill}
        open={dialog === 'agents'}
        onOpenChange={(open) => !open && setDialog(null)}
      />
      {publishChoice !== null && (
        <Suspense fallback={null}>
          <PublishFolderDialog choice={publishChoice} onClose={() => setPublishChoice(null)} />
        </Suspense>
      )}
      <ConfirmDialog
        open={dialog === 'remove'}
        onOpenChange={(open) => !open && setDialog(null)}
        title={t('dialogs.removeSkill.title', { name: skill.name })}
        body={t('dialogs.removeSkill.body')}
        confirm={t('dialogs.removeSkill.confirm')}
        action={async () => {
          await removeSkill(scope, skill.id)
          onRemoved?.()
        }}
      />
    </>
  )
}
