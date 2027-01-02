// The cards of everything the Marketplace lists. Each knows how its kind is got, updated and
// opened; how a card looks is in `market-cards`.

import { useState, type ReactNode } from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { kettuId, type CommunityItem } from '@shared/market-community'
import {
  type CatalogServer,
  type CatalogSkill,
  type McpSpec,
  displayTitle,
} from '@shared/marketplace'
import { canRunOn } from '@shared/marketplace-computers'
import { settledVersion } from '@shared/marketplace-updates'
import { nativePluginLocaleText, type NativePluginRecord } from '@shared/native-plugins'
import { platformName } from '@shared/platform'
import { themeVariant } from '@shared/themes'
import type { WireWorkflowEntry } from '@shared/workflow'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useAvatarPacksStore } from '@renderer/stores/avatar-packs'
import { useHostScope } from '@renderer/stores/host-scope'
import { useMarketPicture } from '@renderer/stores/market-pictures'
import { busyKey } from '@renderer/stores/marketplace'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { setServerOn, setSkillOn, updateCommunitySkill, updateManagedSkill } from './actions'
import { usePluginSwitch } from './plugin-recall-hooks'
import {
  entryDescription,
  inferSkillScenario,
  workflowEntry,
  type DiscoverEntry,
} from './discover-model'
import { useBusy, useConnectFlow, useInstalling, useKeptSkill, useMatchedServer } from './hooks'
import { McpInstallDialog } from './install-dialogs'
import type { MarketCardKind } from './item-parts'
import { useListedServerGet } from './listed-server-get'
import { MarketCard, type CardNote } from './market-cards'
import { catalogMaker, KETTU_MAKER, listingMaker, serverMaker, type Maker } from './makers'
import { StepsPicture, ThemePicture } from './market-pictures'
import { useStepsLine } from './flow-steps'
import { ListingTile } from './market-tiles'
import { CardButton, CardState } from './market-ui'
import { itemKey, keptItemKey, oauthFlow, updateFor } from './model'
import { useChosenComputerFacts, useMarketplaceScopeInfo } from './multi-host'
import { useNativeInstall } from './native-install'
import { NativePluginIcon } from './native-plugin-icon'
import { nativePluginItemKey } from './native-plugin-hooks'
import { PackPicture } from './pack-faces'
import { useListingPack } from './use-listing-pack'
import { useNamedCount } from './people-data'
import { applyAvailablePluginUpdate, pluginBusy } from './plugin-actions'
import {
  usePluginInstall,
  usePluginOfListing,
  useSourceProgress,
  useSourceReading,
} from './plugin-hooks'
import { PluginUpdateDialog } from './plugin-update'
import { needsDesktopApp, updateVersion } from './plugin-model'
import { avatarPackReady } from './ready'
import { catalogSkillGet, getSkill, listingSkillGet } from './skill-get'
import { useMarketplaceThemeAction } from './theme-hooks'
import { useThemePreviewImages } from './theme-preview-image'
import { serverSubject, skillSubject, workflowSubject } from './tile-art'
import { ItemTile } from './tiles'
import { useGetCard, useListingCard } from './card-get'
import { CardCover } from './card-sample'
import {
  useGetBotTemplate,
  useGetMarketRole,
  useListingBotTemplate,
  useListingMarketRole,
} from './template-get'
import { MarketTips } from './tip-coin'
import { NativePluginSessionGuardDialog } from './update-dialogs'
import { useListingText } from './use-item-text'
import { useNear } from './use-near'
import {
  setWorkflowEnabled,
  reviewWorkflowVersion,
  useListingWorkflow,
  useNewWorkflowVersion,
} from './workflow-actions'
import { InstallFlowDialog } from './workflow-install'
import { localSteps, useReaderSteps } from './listing-flow'
import { awaitsApproval, kettuPublisher, workflowName } from './workflow-model'
import { WorkflowReviewDialog } from './workflow-review'
import { isLinked } from './service-site'
import { KIND_OF_LISTING } from './listing-kind'

/** How a list shows its cards, the same for each of them. */
export interface EntryView {
  tab?: MarketplaceTab
  /** Kinds stand side by side, so each card says its own. */
  mixed?: boolean
  query?: string
  /** On the maker's own page: when it changed, in place of who made it. */
  dated?: boolean
  /** The points each was given, in place of how often it was installed. */
  tips?: boolean
  /** How many computers have it, by the key that is the same on all of them. */
  also?: string | null
}

export function EntryCard({ entry, ...view }: { entry: DiscoverEntry } & EntryView) {
  switch (entry.kind) {
    case 'mcp':
      return <ServerCard server={entry.server} view={view} />
    case 'skill':
      return <SkillCard skill={entry.skill} view={view} />
    case 'workflow':
      return <WorkflowCard entry={entry.workflow} view={view} />
    case 'native':
      return <NativeCard plugin={entry.plugin} view={view} />
    case 'community':
      return <ListingCard item={entry.item} view={view} />
  }
}

function useKindLabel(kind: MarketCardKind, view: EntryView): string | null {
  const { t } = useTranslation('marketplace')
  return view.mixed ? t(`market.one.${kind}`) : null
}

/** What the card says once the thing is here and nothing about it needs the user. */
function Here({ linked = false }: { linked?: boolean }) {
  const { t } = useTranslation('marketplace')
  return <CardState>{t(linked ? 'market.is.connected' : 'market.is.installed')}</CardState>
}

/** The button of something that is here and switched off. */
function TurnOn({ name, onClick }: { name: string; onClick: () => void }) {
  const { t } = useTranslation('marketplace')
  const offline = useHostAway(useHostScope().hostId) !== null
  const label = useActionLabel(name)
  return (
    <CardButton
      deed="own"
      label={t('market.do.turnOn')}
      ariaLabel={label(t('market.do.turnOn'))}
      disabled={offline}
      onClick={onClick}
    />
  )
}

/** One that a recall keeps off asks first. */
function TurnOnPlugin({ plugin, name }: { plugin: InstalledKettuPlugin; name: string }) {
  const { setOn, dialog } = usePluginSwitch(plugin)
  return (
    <>
      <TurnOn name={name} onClick={() => setOn(true)} />
      {dialog}
    </>
  )
}

const OFF = (t: TFunction<'marketplace'>): CardNote => ({ tone: 'dim', text: t('market.is.off') })

function useActionLabel(name: string): (action: string) => string {
  const { t } = useTranslation('marketplace')
  return (action) => t('row.action', { action, name })
}

/** A server as its card shows it: what it needs, or how it is got. */
function useServerDeed({
  id,
  spec,
  name,
  onGet,
  nextVersion = null,
  onUpdate,
  getting,
}: {
  id: string
  spec: McpSpec | null
  name: string
  onGet: () => void
  nextVersion?: string | null
  onUpdate?: () => void
  getting: boolean
}): { note: CardNote | null; action: ReactNode } {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const matched = useMatchedServer(id, spec)
  const flow = useConnectFlow(matched?.id ?? id)
  const connection = scope.useMarketplaceStore((s) =>
    matched ? (s.connections?.[matched.id] ?? null) : null,
  )
  const check = scope.useMarketplaceStore((s) => (matched ? s.mcpChecks[matched.id] : undefined))
  const label = useActionLabel(name)
  const linked = spec !== null && isLinked(spec)
  const working = getting || Boolean(flow && flow.phase !== 'failed')

  if (!matched || flow?.fresh) {
    const verb = t(linked ? 'market.do.connect' : 'market.do.install')
    return {
      note: null,
      action: (
        <CardButton
          deed={linked ? 'link' : 'get'}
          busy={working}
          label={working ? t('market.is.installing') : verb}
          ariaLabel={label(verb)}
          disabled={offline}
          onClick={onGet}
        />
      ),
    }
  }
  const open = () => openMarketplace({ item: keptItemKey('mcp', matched.id) })
  if (!matched.on) {
    return {
      note: OFF(t),
      action: <TurnOn name={name} onClick={() => void setServerOn(scope, matched.id, true)} />,
    }
  }
  const signsIn = oauthFlow(matched.spec) !== null
  if (
    check?.state === 'needs-sign-in' ||
    (signsIn && connection && connection.state !== 'connected')
  ) {
    const never = connection?.state === 'disconnected'
    const verb = t(never ? 'market.do.connect' : 'market.do.reconnect')
    return {
      note: never
        ? { tone: 'dim', text: t('market.is.notConnected') }
        : { tone: 'warn', text: t('market.is.expired') },
      action: (
        <CardButton
          deed={never ? 'link' : 'warn'}
          busy={working}
          label={verb}
          ariaLabel={label(verb)}
          disabled={offline}
          onClick={open}
        />
      ),
    }
  }
  if (check?.state === 'error') {
    return {
      note: { tone: 'warn', text: t('market.is.stopped') },
      action: (
        <CardButton
          deed="warn"
          label={t('market.do.view')}
          ariaLabel={label(t('market.do.view'))}
          onClick={open}
        />
      ),
    }
  }
  if (nextVersion && onUpdate) {
    return {
      note: { tone: 'new', text: t('market.is.updateReady', { version: nextVersion }) },
      action: (
        <CardButton
          deed="new"
          busy={working}
          label={t('market.do.update')}
          ariaLabel={label(t('market.do.update'))}
          disabled={offline}
          onClick={onUpdate}
        />
      ),
    }
  }
  return { note: null, action: <Here linked={linked} /> }
}

function ServerCard({ server, view }: { server: CatalogServer; view: EntryView }) {
  const scope = useHostScope()
  const matched = useMatchedServer(server.id, server.spec)
  const installing = useInstalling(server.id)
  const [asking, setAsking] = useState(false)
  const count = useNamedCount('mcp-server', server.id)
  const kindLabel = useKindLabel('mcp', view)
  const get = () => {
    scope.useMarketplaceStore.getState().rememberServer(server)
    setAsking(true)
  }
  const { note, action } = useServerDeed({
    id: server.id,
    spec: server.spec,
    name: server.title,
    onGet: get,
    getting: installing,
  })
  return (
    <>
      <MarketCard
        {...view}
        kind="mcp"
        kindLabel={kindLabel}
        note={note}
        tile={<ItemTile subject={serverSubject(server)} />}
        name={server.title}
        description={server.description || null}
        maker={serverMaker(server)}
        changedAt={view.dated ? server.updated : undefined}
        count={count}
        linked={isLinked(server.spec)}
        action={action}
        onOpen={() => {
          scope.useMarketplaceStore.getState().rememberServer(server)
          openMarketplace({
            item:
              matched && matched.id !== server.id
                ? keptItemKey('mcp', matched.id)
                : itemKey({ kind: 'mcp', id: server.id }),
            tab: view.tab,
          })
        }}
      />
      <McpInstallDialog server={server} open={asking} onOpenChange={setAsking} />
    </>
  )
}

/** A skill's button, wherever it comes from. */
function SkillDeed({
  here,
  turnOn = null,
  update,
  busy,
  blocked = false,
  name,
  onGet,
}: {
  here: boolean
  /** Set for one that is here and switched off. */
  turnOn?: (() => void) | null
  update: (() => void) | null
  busy: boolean
  blocked?: boolean
  name: string
  onGet: () => void
}) {
  const { t } = useTranslation('marketplace')
  const offline = useHostAway(useHostScope().hostId) !== null
  const label = useActionLabel(name)
  if (turnOn) return <TurnOn name={name} onClick={turnOn} />
  if (here && !update) return <Here />
  const verb = t(update ? 'market.do.update' : 'market.do.install')
  return (
    <CardButton
      deed={update ? 'new' : 'get'}
      busy={busy}
      label={busy ? t(update ? 'market.is.updating' : 'market.is.installing') : verb}
      ariaLabel={label(verb)}
      disabled={offline || (!update && blocked)}
      onClick={update ?? onGet}
    />
  )
}

function SkillCard({ skill, view }: { skill: CatalogSkill; view: EntryView }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const kept = useKeptSkill(skill.id)
  const record = scope.useSettingsStore((s) =>
    s.settings.marketplace.skills.find((x) => x.id === skill.id),
  )
  const newer = scope.useMarketplaceStore((s) => Boolean(s.skillUpdates[skill.id]?.hasUpdate))
  const busy = useBusy(busyKey('skill', skill.id))
  const sameName = scope.useSettingsStore((s) =>
    s.settings.marketplace.skills.some((x) => x.name === skill.name && x.id !== skill.id),
  )
  const count = useNamedCount('skill', skill.id)
  const kindLabel = useKindLabel('skill', view)
  const name = displayTitle(skill.name)
  const open = () =>
    openMarketplace({ item: itemKey({ kind: 'skill', id: skill.id }), tab: view.tab })
  const update = kept && newer && record ? () => void updateManagedSkill(scope, record) : null
  const off = record?.on === false
  return (
    <MarketCard
      {...view}
      kind="skill"
      kindLabel={kindLabel}
      note={
        skill.blocked
          ? { tone: 'dim', text: skill.blocked }
          : off
            ? OFF(t)
            : update
              ? { tone: 'new', text: t('market.is.newer') }
              : null
      }
      tile={<ItemTile subject={skillSubject(skill.name, inferSkillScenario(skill))} />}
      name={name}
      description={skill.description || null}
      maker={catalogMaker(
        skill.publisher,
        skill.official || skill.trust === 'official' || skill.trust === 'verified',
      )}
      changedAt={view.dated ? null : undefined}
      count={count}
      action={
        <SkillDeed
          here={kept}
          turnOn={off ? () => void setSkillOn(scope, skill.id, true) : null}
          update={update}
          busy={busy}
          blocked={Boolean(skill.blocked)}
          name={name}
          // Two skills of one name need a choice, which the page has room for.
          onGet={() => (sameName ? open() : void getSkill(scope, catalogSkillGet(skill)))}
        />
      }
      onOpen={open}
    />
  )
}

/** A workflow that is here: what waits for the user, or that it is installed. */
function WorkflowDeed({ entry, name }: { entry: WireWorkflowEntry; name: string }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const next = useNewWorkflowVersion(entry)
  const origin = entry.origin?.kind === 'community' ? entry.origin.listingId : ''
  const busy = useBusy(busyKey('community', origin))
  const label = useActionLabel(name)
  const [reviewing, setReviewing] = useState(false)
  const waits = awaitsApproval(entry)
  if (entry.enabled === false) {
    return <TurnOn name={name} onClick={() => void setWorkflowEnabled(scope, entry.id, true)} />
  }
  if (!next && !waits) return <Here />
  // The newest version is brought beside the approved one first, so the two can be compared.
  const review = async () => {
    if (next) {
      const outcome = await reviewWorkflowVersion(scope, entry, name, { stay: true })
      if (outcome !== 'needs-review') return
    }
    setReviewing(true)
  }
  const word = t(next ? 'market.do.review' : 'market.do.approve')
  return (
    <>
      <CardButton
        deed={next ? 'new' : 'warn'}
        busy={busy}
        label={word}
        ariaLabel={label(word)}
        disabled={offline}
        onClick={() => void review()}
      />
      <WorkflowReviewDialog
        entry={entry}
        name={name}
        open={reviewing && (waits || entry.pending !== null)}
        onOpenChange={setReviewing}
      />
    </>
  )
}

function useWorkflowNote(entry: WireWorkflowEntry | null): CardNote | null {
  const { t } = useTranslation('marketplace')
  const next = useNextWorkflowVersion(entry)
  if (!entry) return null
  if (entry.enabled === false) return OFF(t)
  if (awaitsApproval(entry)) return { tone: 'warn', text: t('workflow.state.pending') }
  return next ? { tone: 'new', text: next } : null
}

/** What is said of a version of an installed workflow that waits for the user; null for none. */
function useNextWorkflowVersion(entry: WireWorkflowEntry | null): string | null {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const id = entry?.origin?.kind === 'community' ? entry.origin.listingId : null
  const standing = scope.useMarketplaceStore((s) =>
    id ? s.communityInstalled?.standings[id] : undefined,
  )
  if (!entry) return null
  const version = updateFor(standing, settledVersion(entry)) ?? entry.pending?.version ?? null
  if (version) return t('market.is.updateReady', { version })
  return entry.pending ? t('market.is.newer') : null
}

function WorkflowCard({ entry, view }: { entry: WireWorkflowEntry; view: EntryView }) {
  const { t, i18n } = useTranslation('marketplace')
  const line = useStepsLine()
  const note = useWorkflowNote(entry)
  const name = workflowName(entry, i18n.language)
  const kindLabel = useKindLabel('workflow', view)
  const steps = entry.workflow ? localSteps(entry.workflow, i18n.language) : []
  const maker: Maker = kettuPublisher(entry)
    ? KETTU_MAKER
    : entry.origin?.kind === 'community'
      ? listingMaker({ handle: entry.origin.handle, official: entry.origin.official === true })
      : {
          name: t('workflow.by.you'),
          page: null,
          shape: 'person',
        }
  return (
    <MarketCard
      {...view}
      kind="workflow"
      kindLabel={kindLabel}
      note={note}
      tile={<ItemTile subject={workflowSubject(entry)} />}
      picture={!view.mixed && steps.length > 0 ? <StepsPicture steps={steps} /> : undefined}
      pictureLine={line(steps)}
      name={name}
      description={entryDescription(workflowEntry(entry, i18n.language), i18n.language)}
      maker={maker}
      action={<WorkflowDeed entry={entry} name={name} />}
      onOpen={() =>
        openMarketplace({ item: itemKey({ kind: 'workflow', id: entry.id }), tab: view.tab })
      }
    />
  )
}

function ListingCard({ item, view }: { item: CommunityItem; view: EntryView }) {
  switch (item.kind) {
    case 'theme':
      return <ThemeCard item={item} view={view} />
    case 'avatar-pack':
      return <PackCard item={item} view={view} />
    case 'card':
      return <ReplyCard item={item} view={view} />
    case 'bot-template':
      return <BotTemplateCard item={item} view={view} />
    case 'role':
      return <RoleTemplateCard item={item} view={view} />
    case 'workflow':
      return <ListedWorkflowCard item={item} view={view} />
    case 'skill':
      return <ListedSkillCard item={item} view={view} />
    case 'mcp-server':
      return <ListedServerCard item={item} view={view} />
    default:
      return <PluginCard item={item} view={view} />
  }
}

const openListing = (item: CommunityItem, view: EntryView) => (): void =>
  openMarketplace({ item: itemKey({ kind: 'community', id: item.id }), tab: view.tab })

/** What a listing's card says of it, whatever its kind. */
function useListed(item: CommunityItem, view: EntryView) {
  const { name, description } = useListingText(item)
  const kind = KIND_OF_LISTING[item.kind]
  const kindLabel = useKindLabel(kind, view)
  return {
    ...view,
    kind,
    kindLabel,
    name,
    description,
    tile: <ListingTile item={item} />,
    maker: listingMaker(item),
    changedAt: view.dated ? item.updatedAt : undefined,
    count: item.installs,
    figure: view.tips ? <MarketTips value={item.tips?.sum ?? 0} /> : undefined,
    onOpen: openListing(item, view),
  }
}

function ListedSkillCard({ item, view }: { item: CommunityItem; view: EntryView }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const listed = useListed(item, view)
  const id = kettuId(item.id)
  const kept = useKeptSkill(id)
  const record = scope.useSettingsStore((s) =>
    s.settings.marketplace.skills.find((x) => x.id === id),
  )
  const standing = scope.useMarketplaceStore((s) => s.communityInstalled?.standings[item.id])
  const next = record ? updateFor(standing, record.version) : null
  const busy = useBusy(busyKey('skill', id))
  const off = record?.on === false
  return (
    <MarketCard
      {...listed}
      note={
        off
          ? OFF(t)
          : next
            ? { tone: 'new', text: t('market.is.updateReady', { version: next }) }
            : null
      }
      action={
        <SkillDeed
          here={kept}
          turnOn={off ? () => void setSkillOn(scope, id, true) : null}
          update={next && record ? () => void updateCommunitySkill(scope, record) : null}
          busy={busy}
          name={listed.name}
          onGet={() => void getSkill(scope, listingSkillGet(item))}
        />
      }
    />
  )
}

function ListedServerCard({ item, view }: { item: CommunityItem; view: EntryView }) {
  const scope = useHostScope()
  const listed = useListed(item, view)
  const id = kettuId(item.id)
  const record = scope.useSettingsStore((s) => s.settings.marketplace.mcp.find((x) => x.id === id))
  const standing = scope.useMarketplaceStore((s) => s.communityInstalled?.standings[item.id])
  const installing = useInstalling(id)
  const getting = useListedServerGet(item, listed.name, listed.onOpen)
  const { note, action } = useServerDeed({
    id,
    spec: record?.spec ?? null,
    name: listed.name,
    onGet: getting.get,
    nextVersion: record ? updateFor(standing, record.version) : null,
    onUpdate: listed.onOpen,
    getting: installing || getting.busy,
  })
  return (
    <>
      <MarketCard {...listed} note={note} action={action} />
      {getting.dialog}
    </>
  )
}

function ListedWorkflowCard({ item, view }: { item: CommunityItem; view: EntryView }) {
  const { t, i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const line = useStepsLine()
  const listed = useListed(item, view)
  const added = useListingWorkflow(item.id)
  const note = useWorkflowNote(added ?? null)
  const busy = useBusy(busyKey('community', item.id))
  const label = useActionLabel(listed.name)
  const [asking, setAsking] = useState(false)
  const asListed = useReaderSteps(item, !added && !view.mixed)
  const steps = added?.workflow ? localSteps(added.workflow, i18n.language) : asListed
  return (
    <>
      <MarketCard
        {...listed}
        note={note}
        picture={!view.mixed && steps.length > 0 ? <StepsPicture steps={steps} /> : undefined}
        pictureLine={line(steps)}
        action={
          added ? (
            <WorkflowDeed entry={added} name={listed.name} />
          ) : (
            <CardButton
              deed="get"
              busy={busy}
              label={busy ? t('market.is.installing') : t('market.do.install')}
              ariaLabel={label(t('market.do.install'))}
              disabled={offline}
              onClick={() => setAsking(true)}
            />
          )
        }
      />
      <InstallFlowDialog item={item} tab={view.tab} open={asking} onOpenChange={setAsking} />
    </>
  )
}

function PluginCard({ item, view }: { item: CommunityItem; view: EntryView }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const { hasMultipleComputers } = useMarketplaceScopeInfo()
  const chosen = useChosenComputerFacts()
  const listed = useListed(item, view)
  const install = usePluginInstall()
  const plugin = usePluginOfListing(item.id)
  const source = { kind: 'kettu', id: item.id } as const
  const reading = useSourceReading(source)
  const progress = useSourceProgress(source)
  const updating = useBusy(plugin ? pluginBusy(plugin.id) : '')
  const [reviewing, setReviewing] = useState(false)
  const label = useActionLabel(listed.name)

  let note: CardNote | null = null
  let action: ReactNode
  if (hasMultipleComputers && needsDesktopApp(item) && chosen.desktop === false) {
    action = <NotThere platform={chosen.platform} />
  } else if (!plugin) {
    const progressText =
      progress && progress.total > 0 ? t('plugin.download.compact', progress) : undefined
    action = (
      <CardButton
        deed="get"
        busy={reading}
        busyText={reading ? progressText : undefined}
        label={reading ? (progressText ?? t('market.is.installing')) : t('market.do.install')}
        ariaLabel={
          reading && progress && progress.total > 0
            ? label(t('plugin.download.filesRead', progress))
            : label(t('market.do.install'))
        }
        disabled={offline}
        onClick={() =>
          void install.start(source, { meta: { publisher: item.handle, official: item.official } })
        }
      />
    )
  } else if (!plugin.enabled) {
    note = OFF(t)
    action = <TurnOnPlugin plugin={plugin} name={listed.name} />
  } else if (plugin.held) {
    note = { tone: 'warn', text: t('market.is.newPermission') }
    action = (
      <CardButton
        deed="warn"
        label={t('market.do.review')}
        ariaLabel={label(t('market.do.review'))}
        disabled={offline}
        onClick={() => setReviewing(true)}
      />
    )
  } else if (plugin.availableUpdate) {
    note = {
      tone: 'new',
      text: t('market.is.updateReady', { version: updateVersion(plugin, plugin.availableUpdate) }),
    }
    action = (
      <CardButton
        deed="new"
        busy={updating}
        label={updating ? t('market.is.updating') : t('market.do.update')}
        ariaLabel={label(t('market.do.update'))}
        disabled={offline}
        onClick={() => void applyAvailablePluginUpdate(scope, plugin, () => setReviewing(true))}
      />
    )
  } else {
    action = <Here />
  }
  return (
    <>
      <MarketCard {...listed} note={note} action={action} />
      {plugin && reviewing && (
        <PluginUpdateDialog plugin={plugin} open={reviewing} onOpenChange={setReviewing} />
      )}
      {install.dialogs}
    </>
  )
}

function NotThere({ platform }: { platform: Parameters<typeof platformName>[0] }) {
  const { t } = useTranslation('marketplace')
  return (
    <span className="mkt-cant">
      {t('computers.notOnPlatform', { system: platformName(platform) })}
    </span>
  )
}

function ThemeCard({ item, view }: { item: CommunityItem; view: EntryView }) {
  const { t } = useTranslation('marketplace')
  const listed = useListed(item, view)
  // A theme follows the account to every computer; what it is put on is the device in front.
  const theme = useMarketplaceThemeAction(item.id, listed.name)
  const label = useActionLabel(listed.name)
  const { ref: frame, near } = useNear(!view.mixed && !item.themeImage)
  const cover = useMarketPicture(item.themeImage ? null : item.theme?.image, near)
  const images = useThemePreviewImages(
    theme.installed?.id ?? null,
    theme.installed?.theme,
    item.themeImage ?? cover,
  )
  const colors = (mode: 'light' | 'dark') =>
    item.theme?.preview[mode] ??
    (theme.installed ? themeVariant(theme.installed.theme, mode)?.colors : undefined)
  const use = t('market.do.use')
  const get = t('market.do.install')
  const note: CardNote | null =
    theme.inUse && theme.updateVersion
      ? { tone: 'new', text: t('market.is.updateReady', { version: theme.updateVersion }) }
      : theme.hostName !== null && theme.installed
        ? { tone: 'dim', text: t('themes.installedOnHost', { host: theme.hostName }) }
        : null
  return (
    <>
      <MarketCard
        {...listed}
        note={note}
        used={theme.inUse}
        picture={
          view.mixed ? undefined : (
            <ThemePicture
              light={colors('light')}
              dark={colors('dark')}
              image={images[0] ?? null}
              frame={frame}
            />
          )
        }
        pictureLine={listed.description}
        action={
          theme.inUse && !theme.updateVersion ? (
            <CardState>{t('market.is.inUse')}</CardState>
          ) : theme.inUse || (theme.hostName !== null && theme.updateVersion) ? (
            <CardButton
              deed="new"
              busy={theme.busy === 'update'}
              label={t('market.do.update')}
              ariaLabel={label(t('market.do.update'))}
              onClick={() => void theme.install({ update: true })}
            />
          ) : theme.installed || theme.hostName !== null ? (
            <CardButton
              deed="own"
              busy={theme.busy === 'use'}
              label={use}
              ariaLabel={label(use)}
              disabled={theme.hostName !== null && !theme.canUseHere}
              onClick={() => void theme.useTheme()}
            />
          ) : (
            <CardButton
              deed="get"
              busy={theme.busy === 'install'}
              label={theme.busy === 'install' ? t('market.is.installing') : get}
              ariaLabel={label(get)}
              onClick={() => void theme.install()}
            />
          )
        }
      />
      {theme.conflictDialog}
    </>
  )
}

function PackCard({ item, view }: { item: CommunityItem; view: EntryView }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const listed = useListed(item, view)
  const pack = useListingPack(item.id)
  const [busy, setBusy] = useState(false)
  const label = useActionLabel(listed.name)
  const count = item.avatarPack?.count ?? pack?.avatars.length ?? 0
  const get = async () => {
    setBusy(true)
    const store = useAvatarPacksStore.getState()
    try {
      const got = await store.installMarketplace(item.id, scope.hostId)
      avatarPackReady(listed.name, () => void store.remove(got.id, scope.hostId).catch(() => {}))
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }
  return (
    <MarketCard
      {...listed}
      picture={view.mixed ? undefined : <PackPicture item={item} pack={pack} />}
      pictureLine={t('market.count.avatars', { count, value: count })}
      action={
        pack ? (
          <Here />
        ) : (
          <CardButton
            deed="get"
            busy={busy}
            label={busy ? t('market.is.installing') : t('market.do.install')}
            ariaLabel={label(t('market.do.install'))}
            onClick={() => void get()}
          />
        )
      }
    />
  )
}

/** A card for replies, drawn on its cover by its own page. */
function ReplyCard({ item, view }: { item: CommunityItem; view: EntryView }) {
  const { t } = useTranslation('marketplace')
  const offline = useHostAway(useHostScope().hostId) !== null
  const listed = useListed(item, view)
  const card = useListingCard(item.id)
  const { busy, get } = useGetCard()
  const label = useActionLabel(listed.name)
  const { version } = item
  const newer = card && version && version !== card.version ? version : null
  const verb = t(newer ? 'market.do.update' : 'market.do.install')
  return (
    <MarketCard
      {...listed}
      picture={view.mixed || !version ? undefined : <CardCover of={{ ...item, version }} />}
      pictureLine={listed.description}
      note={
        newer
          ? { tone: 'new', text: t('market.is.updateReady', { version: newer }) }
          : card && !card.enabled
            ? OFF(t)
            : null
      }
      action={
        card && !newer ? (
          <Here />
        ) : (
          <CardButton
            deed={newer ? 'new' : 'get'}
            busy={busy}
            label={busy && !newer ? t('market.is.installing') : verb}
            ariaLabel={label(verb)}
            disabled={offline}
            onClick={() => void get(item.id)}
          />
        )
      }
    />
  )
}

function BotTemplateCard({ item, view }: { item: CommunityItem; view: EntryView }) {
  const { t } = useTranslation('marketplace')
  const offline = useHostAway(useHostScope().hostId) !== null
  const listed = useListed(item, view)
  const cached = useListingBotTemplate(item.id)
  const { busy, startFromTemplate } = useGetBotTemplate()
  const label = useActionLabel(listed.name)
  const newer = cached && item.version && item.version !== cached.version ? item.version : null
  const verb = t(newer ? 'market.do.review' : 'market.do.use')
  return (
    <MarketCard
      {...listed}
      note={newer ? { tone: 'new', text: t('market.is.updateReady', { version: newer }) } : null}
      action={
        newer ? (
          <CardButton
            deed="new"
            label={verb}
            ariaLabel={label(verb)}
            disabled={offline}
            onClick={listed.onOpen}
          />
        ) : (
          <CardButton
            deed={cached ? 'own' : 'get'}
            busy={busy}
            label={busy ? t('market.is.installing') : verb}
            ariaLabel={label(verb)}
            disabled={offline}
            onClick={() => void startFromTemplate(item.id, cached)}
          />
        )
      }
    />
  )
}

function RoleTemplateCard({ item, view }: { item: CommunityItem; view: EntryView }) {
  const { t } = useTranslation('marketplace')
  const offline = useHostAway(useHostScope().hostId) !== null
  const listed = useListed(item, view)
  const role = useListingMarketRole(item.id)
  const { busy, get } = useGetMarketRole()
  const label = useActionLabel(listed.name)
  const newer = role && item.version && item.version !== role.version ? item.version : null
  const verb = t(newer ? 'market.do.review' : 'market.do.install')
  return (
    <MarketCard
      {...listed}
      note={
        newer
          ? { tone: 'new', text: t('market.is.updateReady', { version: newer }) }
          : role && !role.enabled
            ? OFF(t)
            : null
      }
      action={
        role && !newer ? (
          <Here />
        ) : newer ? (
          <CardButton
            deed="new"
            label={verb}
            ariaLabel={label(verb)}
            disabled={offline}
            onClick={listed.onOpen}
          />
        ) : (
          <CardButton
            deed="get"
            busy={busy}
            label={busy ? t('market.is.installing') : verb}
            ariaLabel={label(verb)}
            disabled={offline}
            onClick={() => void get(item.id)}
          />
        )
      }
    />
  )
}

/** A plugin with a program of its own, which this computer runs. */
function NativeCard({ plugin, view }: { plugin: NativePluginRecord; view: EntryView }) {
  const { t, i18n } = useTranslation('marketplace')
  const chosen = useChosenComputerFacts()
  const native = useNativeInstall(plugin, chosen.name)
  const [updating, setUpdating] = useState(false)
  const [guarding, setGuarding] = useState(false)
  const kindLabel = useKindLabel('plugin', view)
  const { manifest } = plugin
  const text = nativePluginLocaleText(manifest, i18n.language)
  const label = useActionLabel(text.title)
  const here = chosen.thisComputer
  const installed = here && plugin.installState === 'installed'
  const newer = installed && Boolean(plugin.updateAvailable)
  const working =
    here &&
    (updating ||
      native.busy ||
      plugin.installState === 'downloading' ||
      plugin.installState === 'verifying')

  const update = async () => {
    if ((plugin.activeSessionCount ?? 0) > 0) {
      setGuarding(true)
      return
    }
    setUpdating(true)
    try {
      const next = await window.kettu.nativePlugins.update(plugin.id)
      toast(
        t('nativePlugins.toast.updated', {
          name: text.title,
          version: next.installedVersion ?? next.manifest.version,
        }),
        undefined,
        { tone: 'success' },
      )
    } catch (error) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(error) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setUpdating(false)
    }
  }

  let note: CardNote | null = null
  let action: ReactNode
  if (!here) {
    const runs = canRunOn(chosen, {
      desktopOnly: !manifest.headless,
      platforms: manifest.platforms,
      remoteInstallable: false,
    })
    action = runs ? (
      <span className="mkt-cant">
        {t('computers.otherNotHere.installItself', { name: chosen.name })}
      </span>
    ) : (
      <NotThere platform={chosen.platform} />
    )
  } else if (!installed) {
    action = (
      <CardButton
        deed="get"
        busy={working}
        label={working ? t('market.is.installing') : t('market.do.install')}
        ariaLabel={label(t('market.do.install'))}
        onClick={() => void native.ask()}
      />
    )
  } else if (newer && plugin.updateDeferred) {
    note = { tone: 'new', text: t('updates.afterDisconnectShort') }
    action = <Here />
  } else if (newer) {
    note = {
      tone: 'new',
      text: t('market.is.updateReady', { version: manifest.version }),
    }
    action = (
      <CardButton
        deed="new"
        busy={working}
        label={working ? t('market.is.updating') : t('market.do.update')}
        ariaLabel={label(t('market.do.update'))}
        onClick={() => void update()}
      />
    )
  } else {
    action = <Here />
  }

  return (
    <>
      <MarketCard
        {...view}
        kind="plugin"
        kindLabel={kindLabel}
        note={note}
        tile={<NativePluginIcon id={plugin.id} size="row" />}
        name={text.title}
        description={text.summary ?? text.description ?? null}
        maker={manifest.official ? KETTU_MAKER : catalogMaker(manifest.publisher, false)}
        changedAt={view.dated ? null : undefined}
        action={action}
        onOpen={() => openMarketplace({ item: nativePluginItemKey(plugin.id), tab: view.tab })}
      />
      {guarding && (
        <NativePluginSessionGuardDialog plugin={plugin} open onOpenChange={setGuarding} />
      )}
      {native.dialog}
    </>
  )
}

/** A listing as its card will look, for the page that prepares it; it can not be pressed. */
export function CardPreview({
  kind,
  tile,
  picture,
  name,
  maker,
  description,
}: {
  kind: CommunityItem['kind']
  tile: ReactNode
  picture?: ReactNode
  name: string
  maker: Maker
  description: string
}) {
  const { t } = useTranslation('marketplace')
  return (
    <div inert>
      <MarketCard
        kind={KIND_OF_LISTING[kind]}
        tile={tile}
        picture={picture}
        name={name}
        maker={maker}
        description={description}
        action={
          <CardButton
            deed="get"
            label={t('market.do.install')}
            ariaLabel={t('market.do.install')}
            onClick={() => {}}
          />
        }
        onOpen={() => {}}
      />
    </div>
  )
}
