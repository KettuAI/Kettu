// What the Marketplace draws of Kettu's plugins: the tags of what a package holds, the row of an
// installed one, its controls and page, and the "From <plugin>" mark on the skills, servers and
// workflows it brought.

import { useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowReloadHorizontalIcon,
  ArrowRight01Icon,
  Delete02Icon,
  Flag02Icon,
  InformationCircleIcon,
  MoreHorizontalIcon,
  PuzzleIcon,
  Undo02Icon,
  Upload01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { authorLinks, sameLink } from '@shared/listing-links'
import { PLUGIN_FORMAT, pluginState } from '@shared/plugins'
import type { InstalledKettuPlugin, PluginContents } from '@shared/plugins'
import { communityName, type CommunityItem } from '@shared/market-community'
import { toHandle, type MarketListing } from '@shared/market-publish'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { toast } from '@renderer/components/ui/toast'
import { Pill, SettingSwitch } from '@renderer/features/settings/controls'
import {
  useCloudOffHere,
  useMarketplaceCatalogOffHere,
} from '@renderer/features/settings/use-cloud-off-here'
import { mediumAgo } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { resolveHostLabel } from '@renderer/stores/hosts'
import { useHostScope } from '@renderer/stores/host-scope'
import type { MarketplaceTab } from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { ConfirmDialog } from './dialogs'
import { useBusy, useChoosableAgents } from './hooks'
import { homeShort } from './model'
import {
  checkPluginUpdate,
  pluginBusy,
  reloadPlugin,
  rollBackPlugin,
  uninstallPlugin,
} from './plugin-actions'
import { AllowanceSection } from './plugin-allowances'
import { Line, PermissionLine, PluginUpdateDialog } from './plugin-install'
import { PluginNeededBy } from './plugin-needs'
import { RemovesList } from './uninstall-parts'
import { usePluginRemovedRows } from './uninstall-rows'
import { openPluginPage } from './plugin-landing'
import { usePluginSwitch } from './plugin-recall-hooks'
import { PluginStateMark } from './plugin-state'
import {
  openPlugin,
  useInstalledPlugins,
  usePluginInstall,
  usePluginOfItem,
  usePluginName,
  usePluginOfListing,
  useSourceReading,
} from './plugin-hooks'
import {
  ITEM_ICON,
  SCRIPT_ICON,
  addsRows,
  addsTags,
  heldWords,
  contentsRows,
  permissionRows,
  pluginTitle,
  type PluginItemRow,
  type PluginTag,
} from './plugin-model'
import { openPublishFolder } from './publish-flow'
import { usePublishedStore } from './published-hooks'
import { ReportDialog } from './report-dialog'
import { ItemFactsStrip } from './item-page-parts'
import { ExternalLink } from './parts'
import { InstalledCheck, ItemRow } from './rows'
import { kettuPluginSubject } from './tile-art'

function useTagLabel(): (tag: PluginTag) => string {
  const { t } = useTranslation('marketplace')
  return (tag) =>
    tag.kind === 'script'
      ? t('plugin.tags.script')
      : t(`plugin.tags.${tag.kind}`, { count: tag.count })
}

/**
 * The small tags under a plugin's line: how many of each kind it holds, and an amber one when it
 * runs code. With `limit`, a card keeps the script tag and the first kinds that fit.
 */
export function PluginTags({ tags, limit }: { tags: PluginTag[]; limit?: number }) {
  const label = useTagLabel()
  if (tags.length === 0) return null
  let shown = tags
  if (limit !== undefined && tags.length > limit) {
    const script = tags.filter((tag) => tag.kind === 'script')
    shown = [
      ...tags.filter((tag) => tag.kind !== 'script').slice(0, limit - script.length),
      ...script,
    ]
  }
  return (
    <span className="k-plug-tags">
      {shown.map((tag) => (
        <span key={tag.kind} className="k-plug-tag" data-kind={tag.kind}>
          <Icon icon={tag.kind === 'script' ? SCRIPT_ICON : ITEM_ICON[tag.kind]} size={11} />
          {label(tag)}
        </span>
      ))}
    </span>
  )
}

/** "<version> asks for more", the mark of an update that waits for the user. */
function AsksForMore({ plugin }: { plugin: InstalledKettuPlugin }) {
  useTranslation('marketplace')
  return (
    <span className="k-plug-asks">
      <Icon icon={Alert02Icon} size={11} />
      {heldWords(plugin).title}
    </span>
  )
}

/**
 * A plugin's row in Installed: the state Kettu judges first, the line its script sets, its version
 * and the agents its tools go to; Set up while a setting it needs is empty, Review update for an
 * update that asks for more; a folder's Dev tag, path and Reload. The row opens its page.
 */
export function PluginInstalledRow({ plugin }: { plugin: InstalledKettuPlugin }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const [updating, setUpdating] = useState(false)
  const locale = currentLocale()
  const { contents } = plugin
  const title = pluginTitle(contents, locale)
  const busy = useBusy(pluginBusy(plugin.id))
  const { setOn, dialog } = usePluginSwitch(plugin)
  const state = pluginState(plugin)
  const path = plugin.source.kind === 'local' ? homeShort(plugin.source.path) : null
  const tools = contents.permissions.includes('tools') ? contents.tools.length : 0
  const agents = plugin.toolAgents ?? 'all'
  const facts = [
    plugin.status && state !== 'error' ? plugin.status : null,
    contents.version,
    tools === 0
      ? null
      : agents === 'all'
        ? t('listing.everyAgent')
        : t('plugin.where.agents', { count: agents.length }),
  ].filter((fact): fact is string => !!fact)
  return (
    <>
      <ItemRow
        title={title}
        subject={kettuPluginSubject({ name: contents.name, icon: contents.icon })}
        tag={
          <>
            {plugin.development && <Pill>{t('plugin.install.dev')}</Pill>}
            {plugin.held && <AsksForMore plugin={plugin} />}
          </>
        }
        meta={
          <>
            <PluginStateMark plugin={plugin} long />
            {facts.map((fact) => (
              <span key={fact} title={fact}>
                {fact}
              </span>
            ))}
          </>
        }
        line={path}
        oneLine
        onOpen={() => openPlugin(plugin.id, 'installed')}
        end={
          <>
            {state === 'needsSetup' && (
              <Button
                size="md"
                variant="primary"
                aria-label={t('plugin.row.setUpName', { name: title })}
                onClick={() => openPluginPage(plugin.id, { setup: true })}
              >
                {t('plugin.row.setUp')}
              </Button>
            )}
            {plugin.held && (
              <Button
                size="md"
                variant="secondary"
                disabled={offline}
                onClick={() => setUpdating(true)}
              >
                {t('plugin.row.viewUpdate')}
              </Button>
            )}
            {plugin.development && (
              <Button
                size="md"
                variant="ghost"
                loading={busy}
                disabled={offline}
                icon={<Icon icon={ArrowReloadHorizontalIcon} size={14} />}
                aria-label={t('plugin.menu.reloadName', { name: title })}
                onClick={() => void reloadPlugin(scope, plugin)}
              >
                {t('plugin.menu.reload')}
              </Button>
            )}
            <SettingSwitch
              label={t('listing.switch', { name: title })}
              checked={plugin.enabled}
              disabled={busy || offline}
              onChange={setOn}
            />
          </>
        }
      />
      {plugin.held && (
        <PluginUpdateDialog plugin={plugin} open={updating} onOpenChange={setUpdating} />
      )}
      {dialog}
    </>
  )
}

/** An installed plugin's controls: its state, its switch, and its other actions in a menu. */
export function PluginControls({
  plugin,
  onRemoved,
  share,
}: {
  plugin: InstalledKettuPlugin
  onRemoved: () => void
  /** Copy link, right before the menu as on every listing's page. */
  share?: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const cloudOff = useCloudOffHere()
  const catalogOff = useMarketplaceCatalogOffHere()
  const publishedStore = usePublishedStore()
  const published = publishedStore((s) => s.published)
  const [removing, setRemoving] = useState(false)
  const [reporting, setReporting] = useState(false)
  // A host older than recalls reports a listing only.
  const canReport = !cloudOff && (plugin.source.kind === 'kettu' || plugin.recall !== undefined)
  const title = pluginTitle(plugin.contents, currentLocale())
  const busy = useBusy(pluginBusy(plugin.id))
  const { setOn, dialog } = usePluginSwitch(plugin)
  const rollBackTo = plugin.previous?.version
  // One added from a .zip is no plugin its user develops: nothing to publish or load again.
  const localPath = plugin.source.kind === 'local' && plugin.development ? plugin.source.path : null
  const isPublished = Boolean(
    localPath &&
    (Object.values(published?.origins ?? {}).some((origin) => origin.path === localPath) ||
      (published?.mine?.listings ?? []).some(
        (listing) =>
          listing.kind === 'agent-plugin' && listing.slug === toHandle(plugin.contents.name),
      )),
  )
  const handleCheckUpdates = () => {
    if (plugin.source.kind === 'kettu' && catalogOff) {
      toast(t('updates.cloudOff'), undefined, { tone: 'warning' })
      return
    }
    void checkPluginUpdate(scope, plugin)
  }
  const handlePublishClick = () => {
    if (localPath) openPublishFolder({ path: localPath, draftId: null })
  }
  return (
    <>
      <PluginStateMark plugin={plugin} />
      {localPath && !isWeb && !cloudOff && (
        <Button
          size={isPublished ? 'sm' : 'lg'}
          variant={isPublished ? 'secondary' : 'primary'}
          className={isPublished ? undefined : 'mx-hero-cta'}
          icon={<Icon icon={Upload01Icon} size={14} />}
          onClick={handlePublishClick}
        >
          {isPublished ? t('redesign.publish.newVersionShort') : t('published.publish')}
        </Button>
      )}
      <SettingSwitch
        label={t('listing.switch', { name: title })}
        checked={plugin.enabled}
        disabled={busy || offline}
        onChange={setOn}
      />
      {share}
      <Dropdown
        align="end"
        items={[
          ...(localPath
            ? [
                {
                  label: t('plugin.menu.reload'),
                  icon: ArrowReloadHorizontalIcon,
                  disabled: busy || offline,
                  onSelect: () => void reloadPlugin(scope, plugin),
                },
              ]
            : []),
          ...(plugin.source.kind !== 'local'
            ? [
                {
                  label: busy ? t('updates.checking') : t('plugin.menu.checkUpdates'),
                  icon: ArrowReloadHorizontalIcon,
                  disabled: busy || offline,
                  onSelect: handleCheckUpdates,
                },
              ]
            : []),
          ...(plugin.previous
            ? [
                {
                  label: rollBackTo
                    ? t('plugin.menu.rollBackTo', { version: rollBackTo })
                    : t('plugin.menu.rollBack'),
                  icon: Undo02Icon,
                  disabled: busy || offline,
                  onSelect: () => void rollBackPlugin(scope, plugin),
                },
              ]
            : []),
          ...(canReport
            ? [
                {
                  label: t('redesign.item.reportProblem'),
                  icon: Flag02Icon,
                  disabled: offline,
                  onSelect: () => setReporting(true),
                },
              ]
            : []),
          {
            label: t('listing.uninstall'),
            icon: Delete02Icon,
            danger: true,
            disabled: offline,
            divider: true,
            onSelect: () => setRemoving(true),
          },
        ]}
        trigger={({ open, toggle }) => (
          <button
            type="button"
            className="k-mkt-icon-btn"
            aria-label={t('listing.more', { name: title })}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={toggle}
          >
            <Icon icon={MoreHorizontalIcon} size={16} />
          </button>
        )}
      />
      <PluginUninstallDialog
        plugin={plugin}
        open={removing}
        onOpenChange={setRemoving}
        onRemoved={onRemoved}
      />
      {dialog}
      <ReportDialog plugin={plugin} open={reporting} onOpenChange={setReporting} />
    </>
  )
}

/** Uninstall confirmation dialog for an installed plugin, warning when active memory layers rely on it. */
export function PluginUninstallDialog({
  plugin,
  open,
  onOpenChange,
  onRemoved,
}: {
  plugin: InstalledKettuPlugin
  open: boolean
  onOpenChange: (open: boolean) => void
  onRemoved: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const title = pluginTitle(plugin.contents, currentLocale())
  const rows = usePluginRemovedRows(plugin)
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('get.uninstall.title', { name: title })}
      body={t('get.uninstall.byline', {
        kind: t('kind.plugin'),
        host: resolveHostLabel(scope.hostId),
      })}
      note={
        <>
          <PluginNeededBy plugin={plugin} />
          <RemovesList rows={rows} undoNote={t('get.uninstall.undoNote')} />
        </>
      }
      confirm={t('get.uninstall.confirm')}
      action={async () => {
        await uninstallPlugin(scope, plugin, { undoable: true })
        onRemoved()
      }}
    />
  )
}

/** "In this plugin": one row for each item the package holds, clickable when installed. */
export function PluginItemsSection({
  heading,
  rows,
  resolveOpen,
}: {
  /** What it says in place of "In this plugin". */
  heading?: string
  rows: PluginItemRow[]
  resolveOpen?: (row: PluginItemRow) => (() => void) | null
}) {
  const { t } = useTranslation('marketplace')
  if (rows.length === 0) return null
  return (
    <section className="k-plug-sec">
      <h3>
        {heading ?? t('plugin.item.heading')}
        <span className="k-plug-sec__count">{rows.length}</span>
      </h3>
      <div className="k-mkt-list">
        {rows.map((row, i) => {
          const open = resolveOpen?.(row) ?? null
          const filesLabel =
            row.kind === 'template' && row.starterCount && row.starterCount > 0
              ? t('plugin.item.templateFiles', { count: row.starterCount })
              : null
          const templateNote =
            row.kind === 'template'
              ? row.line && filesLabel
                ? t('plugin.item.templateSummaryFiles', { summary: row.line, files: filesLabel })
                : (row.line ?? filesLabel)
              : null
          return (
            <Line
              key={`${row.kind}:${row.title}:${i}`}
              icon={ITEM_ICON[row.kind]}
              title={row.title}
              tag={
                <>
                  <span className="k-plug-kind">{t(`plugin.item.${row.kind}`)}</span>
                  {row.kind === 'template' && row.artifactType && (
                    <span className="k-plug-kind">
                      {t(`plugin.item.templateType.${row.artifactType}`)}
                    </span>
                  )}
                </>
              }
              note={
                row.runs
                  ? 'url' in row.runs
                    ? t('plugin.holds.connectsTo', { host: row.runs.url })
                    : t('plugin.holds.runs', { command: row.runs.command })
                  : row.kind === 'template'
                    ? templateNote
                    : row.line
              }
              end={
                open ? (
                  <button type="button" className="k-plug-go" onClick={open}>
                    <span>{t('plugin.item.open')}</span>
                    <Icon icon={ArrowRight01Icon} size={12} />
                  </button>
                ) : undefined
              }
            />
          )
        })}
      </div>
    </section>
  )
}

/** "Runs and needs" for a package that is read: its script and each permission, or that it has none. */
export function PluginRunsSection({ contents }: { contents: PluginContents }) {
  const { t } = useTranslation('marketplace')
  const rows = permissionRows(contents.permissions)
  return (
    <section>
      <h3>{t('listing.runs')}</h3>
      <div className="k-mkt-list">
        {contents.script ? (
          <>
            <Line
              icon={SCRIPT_ICON}
              title={t('plugin.script.runs')}
              note={t('plugin.script.runsNote')}
            />
            {rows.length === 0 ? (
              <Line icon={InformationCircleIcon} title={t('plugin.script.noPermissions')} />
            ) : (
              rows.map((row) => <PermissionLine key={row.permission} row={row} />)
            )}
          </>
        ) : (
          <Line
            icon={InformationCircleIcon}
            title={t('plugin.script.none')}
            note={t('plugin.script.noneNote')}
          />
        )}
        {contents.hooks && (
          <Line
            icon={InformationCircleIcon}
            title={t('plugin.note.hooksTitle')}
            note={t('plugin.note.hooks')}
          />
        )}
      </div>
    </section>
  )
}

/** "Runs and needs" for a listing not downloaded yet: whether it runs a script, and when it asks. */
export function PluginListedRuns({ script }: { script: boolean }) {
  const { t } = useTranslation('marketplace')
  return (
    <section>
      <h3>{t('listing.runs')}</h3>
      <div className="k-mkt-list">
        {script ? (
          <Line
            icon={SCRIPT_ICON}
            title={t('plugin.script.runs')}
            note={t('plugin.script.listedNote')}
          />
        ) : (
          <Line
            icon={InformationCircleIcon}
            title={t('plugin.script.none')}
            note={t('plugin.script.noneNote')}
          />
        )}
      </div>
    </section>
  )
}

/** Works with, version, when it changed and whether it runs a script. */
export function PluginFacts({
  version,
  updated,
  script,
}: {
  version: string | null
  updated: number | null
  script: boolean
}) {
  const { t } = useTranslation('marketplace')
  const agents = useChoosableAgents()
  return (
    <div className="k-mkt-facts">
      <span>
        <small>{t('listing.facts.worksWith')}</small>
        <b className="k-mkt-facts__agents">
          {agents.slice(0, 6).map((agent) => (
            <AgentMark key={agent.id} agent={agent.id} size={15} />
          ))}
          <span className="k-mkt-facts__text">{t('listing.everyAgent')}</span>
        </b>
      </span>
      {version && (
        <span>
          <small>{t('listing.facts.version')}</small>
          <b>{version}</b>
        </span>
      )}
      {updated !== null && !Number.isNaN(updated) && (
        <span>
          <small>{t('listing.facts.updated')}</small>
          <b>{mediumAgo(updated)}</b>
        </span>
      )}
      <span>
        <small>{t('plugin.facts.script')}</small>
        <b>{script ? t('plugin.facts.scriptYes') : t('plugin.facts.scriptNo')}</b>
      </span>
    </div>
  )
}

/** The facts grid under a plugin page's header: a label and what it holds, the empty ones left out. */
export function PluginSide({ rows }: { rows: { label: string; value: ReactNode }[] }) {
  return <ItemFactsStrip facts={rows} />
}

/** The facts grid of an installed plugin's page. */
export function PluginInstalledSide({ plugin }: { plugin: InstalledKettuPlugin }) {
  const { t } = useTranslation('marketplace')
  return <PluginSide rows={installedSide(plugin, t)} />
}

/**
 * The facts of an installed plugin, as its listing has them: its version,
 * where it is from, its license, whether it runs a script, the format it is in and the links its
 * author filled in.
 */
function installedSide(
  plugin: InstalledKettuPlugin,
  t: ReturnType<typeof useTranslation<'marketplace'>>['t'],
): { label: string; value: ReactNode }[] {
  const { contents, source } = plugin
  const rows: { label: string; value: ReactNode }[] = [
    ...(contents.version
      ? [
          {
            label: t('listing.facts.version'),
            value: plugin.held?.version
              ? t('plugin.side.versionWaits', {
                  version: contents.version,
                  next: plugin.held.version,
                })
              : contents.version,
          },
        ]
      : []),
    {
      label: t('listing.facts.source'),
      value:
        source.kind === 'kettu' ? (
          t('community.source')
        ) : source.kind === 'github' ? (
          <ExternalLink href={source.url} />
        ) : (
          <span className="k-mkt-mono" data-selectable="">
            {homeShort(source.path)}
          </span>
        ),
    },
  ]
  if (contents.license) rows.push({ label: t('plugin.side.license'), value: contents.license })
  rows.push({
    label: t('plugin.facts.script'),
    value: contents.script ? t('plugin.side.scriptYes') : t('plugin.facts.scriptNo'),
  })
  rows.push({
    label: t('plugin.side.format'),
    value: t('plugin.side.formatValue', { version: PLUGIN_FORMAT }),
  })
  const { homepage, repository, feedback } = authorLinks(contents)
  // "From" links the address it was installed from already.
  const shown = (link: string) => source.kind === 'github' && sameLink(source.url, link)
  if (homepage && !shown(homepage)) {
    rows.push({ label: t('listing.side.website'), value: <ExternalLink href={homepage} /> })
  }
  if (repository && !shown(repository)) {
    rows.push({ label: t('listing.side.repository'), value: <ExternalLink href={repository} /> })
  }
  if (feedback) {
    rows.push({
      label: t('itemPage.v5.facts.feedback'),
      value: <ExternalLink href={feedback} />,
    })
  }
  return rows
}

/** "From <plugin>": opens the plugin an item came with. Quiet while the plugin is not read yet. */
export function FromPlugin({
  itemId,
  tab = 'installed',
}: {
  itemId: string
  tab?: MarketplaceTab
}) {
  const { t } = useTranslation('marketplace')
  const found = usePluginOfItem(itemId)
  if (!found) return null
  const { plugin } = found
  const name = plugin ? pluginTitle(plugin.contents, currentLocale()) : t('plugin.from.unknown')
  return (
    <button
      type="button"
      className="k-plug-from"
      data-quiet=""
      title={t('plugin.from.note')}
      disabled={!plugin}
      onClick={() => plugin && openPlugin(plugin.id, tab)}
    >
      <Icon icon={PuzzleIcon} size={12} />
      {t('plugin.from.name', { plugin: name })}
    </button>
  )
}

/** "From <plugin>" in a workflow row's facts, as plain words. */
export function PluginByline({ origin }: { origin: { pluginId: string; plugin: string } }) {
  const { t } = useTranslation('marketplace')
  const name = usePluginName(origin.pluginId, origin.plugin)
  return <span className="k-workflow-by">{t('plugin.from.name', { plugin: name })}</span>
}

/** "From <plugin>" for a workflow, by the plugin its origin names. */
export function FromPluginOrigin({ origin }: { origin: { pluginId: string; plugin: string } }) {
  const { t } = useTranslation('marketplace')
  const plugins = useInstalledPlugins()
  const plugin = plugins?.find((item) => item.id === origin.pluginId) ?? null
  const name = usePluginName(origin.pluginId, origin.plugin)
  return (
    <button
      type="button"
      className="k-plug-from"
      disabled={!plugin}
      onClick={() => plugin && openPlugin(plugin.id, 'installed')}
    >
      <Icon icon={PuzzleIcon} size={12} />
      {t('plugin.from.name', { plugin: name })}
    </button>
  )
}

/** A listing's Install in a row: the package is read, then the card asks; Installed once it is. */
export function PluginRowAction({
  item,
  onOpen,
}: {
  item: Pick<CommunityItem, 'id' | 'name' | 'handle' | 'official' | 'locales'>
  onOpen: () => void
}) {
  const { t, i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const name = communityName(item, i18n.language)
  const install = usePluginInstall()
  const plugin = usePluginOfListing(item.id)
  const source = { kind: 'kettu', id: item.id } as const
  const reading = useSourceReading(source)
  if (plugin) return <InstalledCheck name={name} onOpen={onOpen} />
  return (
    <>
      <Button
        size="md"
        variant="secondary"
        disabled={offline}
        loading={reading}
        aria-label={t('row.action', { action: t('row.install'), name })}
        onClick={() =>
          void install.start(source, { meta: { publisher: item.handle, official: item.official } })
        }
      >
        {t('row.install')}
      </Button>
      {install.dialogs}
    </>
  )
}

/** A listing page's Install, or once installed, the plugin's controls and a waiting update. */
export function PluginListingAction({
  listing,
  back,
}: {
  listing: MarketListing
  back: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const install = usePluginInstall()
  const plugin = usePluginOfListing(listing.id)
  const [updating, setUpdating] = useState(false)
  const source = { kind: 'kettu', id: listing.id } as const
  const reading = useSourceReading(source)
  if (plugin) {
    return (
      <>
        {plugin.held && (
          <>
            <Button
              size="lg"
              variant="primary"
              className="mx-hero-cta"
              disabled={offline}
              onClick={() => setUpdating(true)}
            >
              {t('plugin.row.viewUpdate')}
            </Button>
            <PluginUpdateDialog plugin={plugin} open={updating} onOpenChange={setUpdating} />
          </>
        )}
        <PluginControls plugin={plugin} onRemoved={back} />
      </>
    )
  }
  return (
    <>
      <Button
        size="lg"
        variant="primary"
        className="mx-hero-cta"
        disabled={offline}
        loading={reading}
        onClick={() =>
          void install.start(source, {
            meta: { publisher: listing.handle, official: listing.official },
          })
        }
      >
        {t('row.install')}
      </Button>
      {install.dialogs}
    </>
  )
}

/**
 * What a plugin's listing says it holds: its items by name from the publisher's check, or the
 * package's own rows once it is installed, and whether it runs a script.
 */
export function PluginListingBody({
  listing,
  preview = false,
}: {
  listing: MarketListing
  /** As others see it, which is never the package installed here. */
  preview?: boolean
}) {
  const installed = usePluginOfListing(listing.id)
  const plugin = preview ? null : installed
  if (plugin) {
    return (
      <>
        <PluginItemsSection rows={contentsRows(plugin.contents)} />
        <AllowanceSection allows={plugin.contents.allows} />
        <PluginRunsSection contents={plugin.contents} />
      </>
    )
  }
  const script = addsTags(listing.adds).some((tag) => tag.kind === 'script')
  return (
    <>
      <PluginItemsSection rows={addsRows(listing.adds)} />
      <PluginListedRuns script={script} />
    </>
  )
}
