// Skills Kettu keeps on the host and hands to the agents it is given to: their rows, the install
// form and their listing.

import { lazy, Suspense, useEffect, useState, type FormEvent } from 'react'
import {
  Alert02Icon,
  Delete02Icon,
  File01Icon,
  Folder01Icon,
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
import { displayTitle } from '@shared/marketplace'
import { Dropdown, Icon, Popover } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Markdown } from '@renderer/features/session/markdown'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { bytes } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import {
  installSkill,
  openBuiltinMcpGroup,
  reloadKeptSkill,
  removeSkill,
  setBuiltinSkillOn,
  setSkillOn,
  updateManagedSkill,
  type AgentChoice,
} from './actions'
import { ConfirmDialog, SkillAgentsDialog } from './dialogs'
import { useAgentName, useBusy, useChoosableAgents, useKeptSkill } from './hooks'
import { AgentPicker } from './install'
import { BUILTIN_SKILL_PREFIX, catalogSkill, itemKey } from './model'
import { ExternalLink, ListingFrame, ListingSkeleton, Missing } from './parts'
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

/** A publisher's trust level beside its name: the badge for official and verified ones. */
function TrustLevel({ trust }: { trust: SkillTrust }) {
  const { t } = useTranslation('marketplace')
  const label =
    trust === 'official'
      ? t('listing.official')
      : trust === 'verified'
        ? t('listing.verified')
        : t('listing.community')
  return (
    <>
      {trust !== 'community' && <OfficialBadge label={label} />}
      <span className="k-mkt-head__trust" aria-hidden={trust !== 'community'}>
        {label}
      </span>
    </>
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
  const { useMarketplaceStore, useSettingsStore } = scope
  const loaded = useMarketplaceStore((s) => s.skills)
  const loading = useMarketplaceStore((s) => s.skillsLoading)
  const kept = useSettingsStore((s) => s.settings.marketplace.skills.find((x) => x.id === id))
  const updateInfo = useMarketplaceStore((s) => s.skillUpdates[id])
  const entry = loaded ? catalogSkill(scope, id) : null
  const allAgents = useChoosableAgents()
  const agentsLine = useAgentsLine(kept?.agents ?? 'all')
  const busy = useBusy(busyKey('skill', id))

  if (!entry && !kept) {
    return (
      <ListingFrame back={back}>
        {loading || !loaded ? <ListingSkeleton /> : <Missing back={back} />}
      </ListingFrame>
    )
  }
  const name = kept?.name ?? entry!.name
  const description = entry?.description ?? kept?.description ?? null
  const publisher = entry?.publisher ?? null
  const official = entry?.official ?? false
  const trust: SkillTrust | null = entry
    ? (entry.trust ?? (official ? 'official' : 'community'))
    : null
  const license = entry?.license ?? null
  const tools = entry?.allowedTools ?? []
  const repository = entry?.repository ?? (kept?.source === 'github' ? kept.origin : null)
  const version = kept?.version ?? entry?.version ?? null
  const marks = kept && kept.agents !== 'all' ? kept.agents : allAgents.map((a) => a.id)
  const related =
    kept?.source === 'plugin'
      ? []
      : (loaded?.catalog ?? [])
          .filter((s) => s.id !== id && (publisher ? s.publisher === publisher : true))
          .slice(0, 4)
  const source =
    kept?.source === 'plugin'
      ? t('plugin.from.source')
      : kept?.source === 'local'
        ? t('skill.source.local')
        : kept?.source === 'github'
          ? t('skill.source.github')
          : (entry?.publisher ?? t('skill.source.catalog'))
  return (
    <ListingFrame back={back} rise>
      <header className="k-mkt-head">
        <ItemTile subject={skillSubject(name)} size="big" />
        <span className="k-mkt-head__title">
          <span className="k-mkt-head__name">
            <h1>{name}</h1>
            <KindTag kind="skill" />
          </span>
          {(publisher || kept?.source === 'local') && (
            <span className="k-mkt-head__pub">
              {publisher ?? t('listing.addedByYou')}
              {trust && <TrustLevel trust={trust} />}
            </span>
          )}
          {description && <span className="k-mkt-head__line">{description}</span>}
        </span>
        <span className="k-mkt-head__act">
          {kept && updateInfo?.hasUpdate && (
            <Button size="md" loading={busy} onClick={() => void updateManagedSkill(scope, kept)}>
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
            <KeptSkillControls skill={kept} onRemoved={back} compact={!!updateInfo?.hasUpdate} />
          ) : (
            entry && <SkillInstallButton skill={entry} />
          )}
        </span>
      </header>

      <div className="k-mkt-facts">
        <span>
          <small>{t('listing.facts.worksWith')}</small>
          <b className="k-mkt-facts__agents">
            {marks.slice(0, 6).map((agent) => (
              <AgentMark key={agent} agent={agent} size={15} />
            ))}
            <span className="k-mkt-facts__text">{agentsLine}</span>
          </b>
        </span>
        <span>
          <small>{t('listing.facts.source')}</small>
          <b>{source}</b>
        </span>
        {version && (
          <span>
            <small>{t('listing.facts.version')}</small>
            <b className="k-mkt-mono">{version.slice(0, 7)}</b>
          </span>
        )}
      </div>

      <div className="k-mkt-body">
        <div className="k-mkt-body__main">
          {description && <p className="k-mkt-about">{description}</p>}
          <p className="k-mkt-section-note">{t('skill.howItWorks')}</p>
          {tools.length > 0 && (
            <section>
              <h3>{t('listing.runs')}</h3>
              <div className="k-mkt-list">
                <div className="k-mkt-item">
                  <Icon icon={Shield01Icon} size={15} />
                  <span>
                    <b>{t('skill.tools')}</b>
                    <small className="k-mkt-mono" data-selectable="">
                      {tools.join(', ')}
                    </small>
                  </span>
                </div>
              </div>
            </section>
          )}
        </div>
        <aside className="k-mkt-side">
          <dl>
            {publisher && (
              <>
                <dt>{t('listing.side.publisher')}</dt>
                <dd>
                  {publisher}
                  {trust && trust !== 'community' && (
                    <OfficialBadge
                      label={trust === 'official' ? t('listing.official') : t('listing.verified')}
                    />
                  )}
                </dd>
              </>
            )}
            {license && (
              <>
                <dt>{t('skill.side.license')}</dt>
                <dd>{license}</dd>
              </>
            )}
            {repository && (
              <>
                <dt>{t('listing.side.repository')}</dt>
                <dd>
                  <ExternalLink href={repository} />
                </dd>
              </>
            )}
            {entry?.path && (
              <>
                <dt>{t('skill.side.path')}</dt>
                <dd className="k-mkt-mono" data-selectable="">
                  {entry.path}
                </dd>
              </>
            )}
            {kept?.source === 'local' && (
              <>
                <dt>{t('skill.side.folder')}</dt>
                <dd className="k-mkt-mono" data-selectable="">
                  <Icon icon={Folder01Icon} size={12} />
                  {kept.origin}
                </dd>
              </>
            )}
          </dl>
        </aside>
      </div>

      <SkillFilesPreview id={id} kind="installed" />

      {related.length > 0 && (
        <section className="ui-as-int-section">
          <h2 className="ui-as-int-section__title">
            {publisher ? t('listing.relatedFrom', { publisher }) : t('listing.related')}
          </h2>
          <div className="ui-as-int-grid">
            {related.map((s) => (
              <SkillRow key={s.id} skill={s} tab={tab} />
            ))}
          </div>
        </section>
      )}
    </ListingFrame>
  )
}

function SkillInstallButton({ skill }: { skill: CatalogSkill }) {
  const { t } = useTranslation('marketplace')
  const [open, setOpen] = useState(false)
  const busy = useBusy(busyKey('skill', skill.id))
  return (
    <span className="ui-as-anchor">
      <Button loading={busy} aria-expanded={open} onClick={() => !busy && setOpen((o) => !o)}>
        {busy ? t('install.installing') : t('install.submit')}
      </Button>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        align="end"
        className="ui-as-menu k-mkt-install-pop"
      >
        <SkillInstallForm skill={skill} onDone={() => setOpen(false)} />
      </Popover>
    </span>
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
  const [dialog, setDialog] = useState<'agents' | 'remove' | null>(null)
  const [publishChoice, setPublishChoice] = useState<FolderChoice | null>(null)
  const fromPlugin = isPluginItem(skill.id)
  const pluginOff = usePluginItemOff(skill.id)
  const canPublish = !isWeb && !fromPlugin && skill.source === 'local' && Boolean(skill.origin)
  return (
    <>
      {!compact && (
        <span className="k-mkt-head__on">
          <Icon icon={Tick02Icon} size={14} />
          {t('listing.installed')}
        </span>
      )}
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
