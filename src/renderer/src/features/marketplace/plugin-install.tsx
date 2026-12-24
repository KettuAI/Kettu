// Installing a Kettu plugin: the one consent card that lists what the package adds, where it
// connects and what its script may do; the card of an update that asks for more; and the dialog
// that adds a plugin from a GitHub address. Nothing is installed or run before the user agrees.

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  AtIcon,
  Cancel01Icon,
  ClipboardIcon,
  Clock01Icon,
  CloudUploadIcon,
  ComputerTerminal01Icon,
  DashboardSpeed02Icon,
  GlobeIcon,
  InformationCircleIcon,
  KeyboardIcon,
  LayoutLeftIcon,
  Link01Icon,
  LinkSquare02Icon,
  Message01Icon,
  Notification01Icon,
  PlugSocketIcon,
  PuzzleIcon,
  Search01Icon,
  Settings01Icon,
  Shield01Icon,
  ViewIcon,
  Wrench01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { isFolderProgram, NATIVE_PERMISSION, programName } from '@shared/plugin-native'
import { parseLinkPattern } from '@shared/plugin-refs'
import {
  shouldLandAfterPluginInstall,
  type PluginInstallMeta,
  type PluginInstallStay,
} from '@shared/marketplace-computers'
import {
  declaredSettings,
  settingTitle,
  type InstalledKettuPlugin,
  type PluginContents,
  type PluginPlan,
  type PluginRequiredPlan,
  type PluginSource,
} from '@shared/plugins'
import { PLUGIN_SLOT_IDS } from '@shared/plugin-slots'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { languageText } from '@renderer/features/plugin-views/plugin-text'
import { slotIcon } from '@renderer/features/slots/plugin-icon'
import { MEMORY_GLYPH } from '@renderer/features/session/entries/tool-call-model'
import { SetButton } from '@renderer/features/settings/controls'
import { formatMemoryLayerNames } from '@renderer/features/settings/memory-providers'
import {
  DIALOG_MONO_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from '@renderer/features/settings/settings-dialog'
import { storageBytes } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope, type HostScope } from '@renderer/stores/host-scope'
import { resolveHostLabel } from '@renderer/stores/hosts'
import { setMarketplaceTab } from '@renderer/stores/view'
import { useInstallFailures } from './computer-failures'
import { pluginKeyOf } from './computer-things'
import {
  applyHeldUpdate,
  declineHeldUpdate,
  discardPlan,
  installPlan,
  uninstallPlugin,
} from './plugin-actions'
import { useMarketplaceScopeInfo } from './multi-host'
import { AllowanceGroup, AllowanceLines } from './plugin-allowances'
import { landOnPlugin } from './plugin-landing'
import { RecallWarning } from './plugin-recall'
import { pluginReady } from './ready'
import {
  ITEM_ICON,
  RUNS_PROGRAMS,
  SCRIPT_ICON,
  githubShort,
  holdsProgram,
  holdsProgramOnly,
  isGithubAddress,
  permissionRows,
  pluginTitle,
  scriptPermissions,
  type PermissionRow,
  type PluginItemKind,
} from './plugin-model'
import { programRows, type ProgramRow } from './plugin-program-rows'
import { kettuPluginSubject } from './tile-art'
import { ItemTile } from './tiles'

/** What a caller knows of a plugin that its package does not say. */
export type PluginMeta = PluginInstallMeta

/** The install in progress that the consent card draws, and what it asks of its owner. */
export interface PluginInstall {
  start: (
    source: PluginSource,
    options?: {
      scope?: HostScope
      meta?: PluginMeta
      /** Keeps the current page open instead of opening the plugin's page after installing. */
      stay?: PluginInstallStay
      onInstalled?: (plugin: InstalledKettuPlugin) => void
      onClose?: () => void
    },
  ) => Promise<boolean>
  dialogs: ReactNode
}

/** One line of a card or page: its glyph, what it is and a sentence under it. */
export function Line({
  icon,
  title,
  note,
  risk,
  alarming = false,
  tag,
  end,
}: {
  icon: IconSvgElement
  title: ReactNode
  note?: ReactNode
  risk?: 'high' | 'caution'
  /** Draws the sentence itself as a warning. */
  alarming?: boolean
  tag?: ReactNode
  end?: ReactNode
}) {
  return (
    <div className="mx-sheet-li" data-risk={risk}>
      <span className="mx-sheet-li__ic" aria-hidden="true">
        <Icon icon={icon} size={15} />
      </span>
      <div>
        <div className="mx-sheet-li__t">
          <span>{title}</span>
          {tag}
        </div>
        {note && (
          <div className="mx-sheet-li__s" data-alarming={alarming || undefined}>
            {note}
          </div>
        )}
      </div>
      {end && <span className="k-plug-line__end">{end}</span>}
    </div>
  )
}

/** A titled list of lines on the sheet's soft panel. */
export function Group({
  heading,
  icon,
  children,
}: {
  heading: ReactNode
  icon?: IconSvgElement
  children: ReactNode
}) {
  return (
    <section className="mx-sheet-sec">
      <div className="mx-sheet-lbl">
        <span>
          {icon && <Icon icon={icon} size={13} />}
          {heading}
        </span>
      </div>
      <div className="mx-sheet-list">{children}</div>
    </section>
  )
}

const PERMISSION_ICON: Partial<Record<string, IconSvgElement>> = {
  background: Clock01Icon,
  'system.notify': Notification01Icon,
  'system.open': LinkSquare02Icon,
  'system.clipboard': ClipboardIcon,
  'system.shortcuts': KeyboardIcon,
  'plugins.call': PuzzleIcon,
}

/** A permission as the consent sheet lists it; caution and high risk carry inline risk labels. */
export function PermissionLine({ row }: { row: PermissionRow }) {
  const { t } = useTranslation('marketplace')
  const high = row.risk === 'high'
  const caution = row.risk === 'caution'
  const icon = row.domain
    ? GlobeIcon
    : (PERMISSION_ICON[row.permission] ??
      (row.permission.includes('session') || row.permission.includes('read')
        ? ViewIcon
        : high
          ? Shield01Icon
          : InformationCircleIcon))
  return (
    <Line
      icon={icon}
      risk={high ? 'high' : caution ? 'caution' : undefined}
      alarming={row.permission === RUNS_PROGRAMS}
      title={
        row.domain
          ? t('installSheet.plugin.connectDomainTitle', { domain: row.domain })
          : t(row.nameKey as 'plugin.permission.tools.name')
      }
      tag={
        high ? (
          <span className="mx-risk">
            <Icon icon={Alert02Icon} size={12} />
            <span>{t('plugin.risk.high')}</span>
          </span>
        ) : caution ? (
          <span className="mx-risk" data-tone="warn">
            <Icon icon={Alert02Icon} size={12} />
            <span>{t('plugin.risk.caution')}</span>
          </span>
        ) : undefined
      }
      note={
        row.domain
          ? t('installSheet.plugin.connectDomainDetail')
          : t(row.descriptionKey as 'plugin.permission.tools.description', {
              domain: row.domain ?? undefined,
            })
      }
    />
  )
}

/** What is told of a plugin's own program; one built where its author could change it is marked. */
export function ProgramLine({ row }: { row: ProgramRow }) {
  const { t } = useTranslation('marketplace')
  return (
    <Line
      icon={row.icon}
      title={row.title}
      note={row.note}
      end={row.end}
      tag={
        row.caution && (
          <span className="mx-risk" data-tone="warn">
            <Icon icon={Alert02Icon} size={12} />
            <span>{t('plugin.risk.caution')}</span>
          </span>
        )
      }
    />
  )
}

/** The names of a few items, then how many more. */
function names(list: readonly { name: string }[], prefix = ''): string {
  const shown = list.slice(0, 4).map((item) => `${prefix}${item.name}`)
  const more = list.length - shown.length
  return more > 0 ? `${shown.join(', ')} +${more}` : shown.join(', ')
}

const ADD_ROWS = [
  ['skills', 'skill', ''],
  ['commands', 'command', '/'],
  ['roles', 'role', ''],
  ['workflows', 'workflow', ''],
  ['themes', 'theme', ''],
  ['templates', 'template', ''],
] as const satisfies readonly [keyof PluginContents, PluginItemKind, string][]

/** What the package adds beside its MCP servers, which the card lists under where it connects. */
function AddsLines({ contents }: { contents: PluginContents }) {
  const { t } = useTranslation('marketplace')
  const lines: ReactNode[] = []
  for (const [field, kind, prefix] of ADD_ROWS) {
    const list = contents[field] as { name: string }[]
    if (list.length === 0) continue
    lines.push(
      <Line
        key={field}
        icon={ITEM_ICON[kind]}
        title={t(`plugin.holds.${field}`, { count: list.length })}
        note={
          kind === 'workflow'
            ? `${names(list)} · ${t('plugin.holds.workflowNote')}`
            : names(list, prefix)
        }
      />,
    )
  }
  const settings = declaredSettings(contents)
  if (settings.length > 0) {
    const locale = currentLocale()
    lines.push(
      <Line
        key="settings"
        icon={Settings01Icon}
        title={t('plugin.holds.settings')}
        note={settings
          .slice(0, 4)
          .map((setting) => settingTitle(setting, locale))
          .join(', ')}
      />,
    )
  }
  const channels = contents.channels ?? []
  if (channels.length > 0) {
    const locale = currentLocale()
    lines.push(
      <Line
        key="channels"
        icon={Notification01Icon}
        title={t('plugin.holds.channels', { count: channels.length })}
        note={`${names(channels.map((channel) => ({ name: languageText(channel.title, locale) })))} · ${t('plugin.holds.channelsNote')}`}
      />,
    )
  }
  const botChannels = contents.botChannels ?? []
  if (botChannels.length > 0) {
    const locale = currentLocale()
    lines.push(
      <Line
        key="botChannels"
        icon={Message01Icon}
        title={t('plugin.holds.botChannels', { count: botChannels.length })}
        note={`${names(botChannels.map((channel) => ({ name: languageText(channel.title, locale) })))} · ${t('plugin.holds.botChannelsNote')}`}
      />,
    )
  }
  if (contents.views.length > 0) {
    const locale = currentLocale()
    lines.push(
      <Line
        key="views"
        icon={LayoutLeftIcon}
        title={t('plugin.holds.views', { count: contents.views.length })}
        note={`${names(contents.views.map((view) => ({ name: languageText(view.title, locale) })))} · ${t('plugin.holds.viewsNote')}`}
      />,
    )
  }
  if (contents.tools.length > 0) {
    lines.push(
      <Line
        key="tools"
        icon={Wrench01Icon}
        title={t('plugin.holds.tools', { count: contents.tools.length })}
        note={`${names(contents.tools)} · ${t('plugin.holds.toolsNote')}`}
      />,
    )
  }
  if (contents.mentions.length > 0) {
    const locale = currentLocale()
    lines.push(
      <Line
        key="mentions"
        icon={AtIcon}
        title={t('plugin.holds.mentions', { count: contents.mentions.length })}
        note={`${names(contents.mentions.map((source) => ({ name: languageText(source.title, locale) })))} · ${t('plugin.holds.mentionsNote')}`}
      />,
    )
  }
  if (contents.links.length > 0) {
    const hosts = [
      ...new Set(
        contents.links.flatMap((link) =>
          link.patterns.flatMap((pattern) => parseLinkPattern(pattern)?.host ?? []),
        ),
      ),
    ]
    lines.push(
      <Line
        key="links"
        icon={Link01Icon}
        title={t('plugin.holds.links', { count: contents.links.length })}
        note={`${names(hosts.map((host) => ({ name: host })))} · ${t('plugin.holds.linksNote')}`}
      />,
    )
  }
  const actions = contents.actions ?? []
  if (actions.length > 0) {
    const locale = currentLocale()
    lines.push(
      <Line
        key="actions"
        icon={Search01Icon}
        title={t('plugin.holds.actions', { count: actions.length })}
        note={`${names(actions.map((action) => ({ name: languageText(action.title, locale) })))} · ${t('plugin.holds.actionsNote')}`}
      />,
    )
  }
  for (const slot of PLUGIN_SLOT_IDS) {
    const entries = (contents.slots ?? []).filter((entry) => entry.slot === slot)
    if (entries.length === 0) continue
    const locale = currentLocale()
    const takes = [
      ...new Set(
        entries.flatMap(({ when = {} }) => [
          ...(when.extensions ?? []).map((extension) => `.${extension}`),
          ...(when.languages ?? []),
          ...(when.hosts ?? []),
        ]),
      ),
    ]
    lines.push(
      <Line
        key={`slot:${slot}`}
        icon={slotIcon(entries[0]!)}
        title={t(`plugin.holds.slot.${slot}`, { count: entries.length })}
        note={[
          names(entries.map((entry) => ({ name: languageText(entry.title, locale) }))),
          ...(takes.length > 0 ? [names(takes.map((name) => ({ name })))] : []),
          t(`plugin.holds.slotNote.${slot}`),
        ].join(' · ')}
      />,
    )
  }
  if (contents.syncBackend) {
    const locale = currentLocale()
    const sb = contents.syncBackend
    const title = languageText(sb.title, locale) || sb.id
    lines.push(
      <Line
        key="syncBackend"
        icon={CloudUploadIcon}
        title={t('plugin.holds.syncBackend', { title })}
        note={t('plugin.holds.syncBackendNote')}
      />,
    )
  }
  if (contents.quotaSource) {
    const locale = currentLocale()
    const qs = contents.quotaSource
    const title = languageText(qs.title, locale) || qs.id
    lines.push(
      <Line
        key="quotaSource"
        icon={DashboardSpeed02Icon}
        title={t('plugin.holds.quotaSource', { title })}
        note={t('plugin.holds.quotaSourceNote')}
      />,
    )
  }
  if (contents.memoryBackend) {
    const locale = currentLocale()
    const mb = contents.memoryBackend
    const title = languageText(mb.title, locale) || mb.id
    const layers = formatMemoryLayerNames(
      mb.layers,
      (layer) => t(`plugin.memoryLayer.${layer}`),
      locale,
    )
    lines.push(
      <Line
        key="memoryBackend"
        icon={MEMORY_GLYPH}
        title={t('plugin.holds.memoryBackend', { title })}
        note={t('plugin.holds.memoryBackendNote', { layers })}
      />,
    )
  }
  return lines.length > 0 ? <Group heading={t('installSheet.plugin.itAdds')}>{lines}</Group> : null
}

/** Where its MCP servers connect, or what they run. */
function ConnectsLines({ contents }: { contents: PluginContents }) {
  const { t } = useTranslation('marketplace')
  if (contents.servers.length === 0) return null
  return (
    <Group heading={t('plugin.holds.connects')}>
      {contents.servers.map((server) => {
        const url = server.type === 'stdio' ? null : URL.parse(server.runs)
        return (
          <Line
            key={server.name}
            icon={PlugSocketIcon}
            title={t('plugin.holds.server', { name: server.name })}
            note={
              url
                ? t('plugin.holds.connectsTo', { host: url.host })
                : t('plugin.holds.runs', { command: server.runs })
            }
          />
        )
      })}
    </Group>
  )
}

/** The program of its own the package brings, which no permission of the script holds back. */
function ProgramLines({ plan }: { plan: PluginPlan }) {
  const { t } = useTranslation('marketplace')
  const native = plan.contents.programs
  if (!native || !plan.program) return null
  return (
    <Group heading={t('plugin.program.heading')}>
      {permissionRows([NATIVE_PERMISSION]).map((row) => (
        <PermissionLine key={row.permission} row={row} />
      ))}
      {programRows(t, { ...plan.program, native, firstStart: 'both' }).map((row) => (
        <ProgramLine key={row.key} row={row} />
      ))}
    </Group>
  )
}

/** Everything a package brings: what it adds, where it connects and what its script may do. */
function PackageLines({ plan }: { plan: PluginPlan }) {
  const { t } = useTranslation('marketplace')
  const { contents } = plan
  const rows = permissionRows(scriptPermissions(contents))
  return (
    <>
      <AddsLines contents={contents} />
      {plan.skipped?.map((skill) => (
        <p key={skill.name} className="k-plug-quiet" data-selectable="">
          <Icon icon={Alert02Icon} size={13} />
          {t('plugin.install.skipsSkill', { name: skill.name, from: skill.from })}
        </p>
      ))}
      <AllowanceGroup allows={contents.allows} />
      <ConnectsLines contents={contents} />
      {contents.script && (
        <Group heading={t('installSheet.plugin.itsScriptCan')}>
          {rows.length > 0 ? (
            rows.map((row) => <PermissionLine key={row.permission} row={row} />)
          ) : (
            <Line icon={InformationCircleIcon} title={t('plugin.script.noPermissions')} />
          )}
        </Group>
      )}
      <ProgramLines plan={plan} />
      {contents.hooks && (
        <p className="k-plug-quiet">
          <Icon icon={InformationCircleIcon} size={13} />
          {t('plugin.note.hooks')}
        </p>
      )}
      {contents.warnings.length > 0 && (
        <p className="k-plug-quiet" data-selectable="">
          <Icon icon={InformationCircleIcon} size={13} />
          {t('plugin.note.warnings', { list: contents.warnings.slice(0, 3).join('; ') })}
        </p>
      )}
    </>
  )
}

const NEEDED_NOTE = {
  installed: 'plugin.needs.installed',
  off: 'plugin.needs.off',
  missing: 'plugin.needs.unavailable',
  unavailable: 'plugin.needs.unavailable',
} as const

/** The plugins the package needs: those here already, then each one it installs, in full. */
function NeededPlugins({ requires }: { requires: readonly PluginRequiredPlan[] }) {
  const { t } = useTranslation('marketplace')
  const locale = currentLocale()
  const { useMarketplaceStore } = useHostScope()
  const installed = useMarketplaceStore((s) => s.plugins)
  const nameOf = ({ plugin, pluginId, title }: PluginRequiredPlan): string => {
    const here = installed?.find((item) => item.id === pluginId)
    return here ? pluginTitle(here.contents, locale) : (title ?? plugin)
  }
  const rest = requires.filter((needed) => needed.plan === null)
  return (
    <>
      {rest.length > 0 && (
        <Group heading={t('plugin.needs.heading')}>
          {rest.map((needed) => (
            <Line
              key={needed.plugin}
              icon={PuzzleIcon}
              risk={needed.state === 'installed' ? undefined : 'caution'}
              title={nameOf(needed)}
              note={t(NEEDED_NOTE[needed.state])}
            />
          ))}
        </Group>
      )}
      {requires.map(
        ({ plugin, plan }) =>
          plan && (
            <section key={plugin} className="k-plug-needed">
              <header className="k-plug-needed__head">
                <ItemTile
                  subject={kettuPluginSubject({
                    name: plan.contents.name,
                    icon: plan.contents.icon,
                  })}
                />
                <span className="k-plug-needed__text">
                  <b>
                    {t('plugin.needs.alsoInstalls', { name: pluginTitle(plan.contents, locale) })}
                  </b>
                  <small>{[plugin, plan.contents.version].filter(Boolean).join(' · ')}</small>
                </span>
              </header>
              <PackageLines plan={plan} />
            </section>
          ),
      )}
    </>
  )
}

/** The words the card's header gives under the plugin's name. */
function useByline(plan: PluginPlan, meta: PluginMeta, where: string | null): string {
  const { t } = useTranslation('marketplace')
  const { source, contents } = plan
  const from =
    source.kind === 'kettu'
      ? (meta.publisher ?? t('community.source'))
      : source.kind === 'github'
        ? githubShort(source.url)
        : t(source.zip ? 'plugin.install.fromZip' : 'plugin.install.fromFolder')
  return [
    from,
    t('kind.plugin'),
    contents.version,
    source.kind === 'local' && !source.zip ? t('plugin.install.dev') : null,
    where,
  ]
    .filter(Boolean)
    .join(' · ')
}

function ConsentHeader({
  contents,
  meta,
  title,
  line,
  onClose,
}: {
  contents: PluginContents
  meta: PluginMeta
  title: string
  line: string
  onClose?: () => void
}) {
  const { t } = useTranslation('common')
  if (onClose) {
    return (
      <header className="mx-sheet-head">
        <ItemTile
          subject={kettuPluginSubject({
            name: contents.name,
            official: meta.official,
            icon: contents.icon,
          })}
        />
        <div className="mx-sheet-head__text">
          <h2 className="mx-sheet-head__title">{title}</h2>
          {line && <p className="mx-sheet-head__sub">{line}</p>}
        </div>
        <button
          type="button"
          className="mx-sheet-head__close"
          aria-label={t('actions.close')}
          onClick={onClose}
        >
          <Icon icon={Cancel01Icon} size={16} />
        </button>
      </header>
    )
  }
  return (
    <SettingsDialogHeader
      title={
        <span className="k-plug-dtitle">
          <ItemTile
            subject={kettuPluginSubject({
              name: contents.name,
              official: meta.official,
              icon: contents.icon,
            })}
          />
          <span>
            {title}
            <small>{line}</small>
          </span>
        </span>
      }
    />
  )
}

/** Shows why an install failed on a card longer than its window, where that is below the fold. */
const intoView = (box: HTMLElement | null): void => box?.scrollIntoView({ block: 'nearest' })

/** The one card an install asks for: what it adds, where it connects, what its script may do. */
export function PluginConsent({
  plan,
  meta,
  stay,
  onInstalled,
  onSettled,
  onInFlightChange,
  onClose,
  queued,
  onCancelRest,
}: {
  plan: PluginPlan
  meta: PluginMeta
  /** Keeps the current page open instead of opening the plugin's page after installing. */
  stay?: PluginInstallStay
  /** Where this card is in a queue of several added at once. */
  queued?: { index: number; total: number }
  /** Drops the cards waiting behind this one. */
  onCancelRest?: () => void
  onInstalled?: (plugin: InstalledKettuPlugin) => void
  /** Called once the initial inspected plan token is consumed or discarded. */
  onSettled?: () => void
  /** Reports whether an install request on this consent card is currently in flight. */
  onInFlightChange?: (inFlight: boolean) => void
  onClose: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const { hasMultipleComputers } = useMarketplaceScopeInfo()
  const { contents } = plan
  const name = pluginTitle(contents, currentLocale())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const done = useRef(false)
  const mountedRef = useRef(true)
  const stayRef = useRef(stay)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  useEffect(() => {
    stayRef.current = stay
  }, [stay])
  // What is downloaded once Install is clicked.
  const downloads = [plan, ...(plan.requires ?? []).map((needed) => needed.plan)].flatMap((each) =>
    each?.program?.bar === null && each.program.own && !isFolderProgram(each.program.own)
      ? [each.program.own]
      : [],
  )
  const targetHostLabel =
    hasMultipleComputers || scope.hostId !== null ? resolveHostLabel(scope.hostId) : null
  const ownByline = useByline(plan, meta, targetHostLabel)
  const byline = queued
    ? `${ownByline} · ${t('get.queue.position', { index: queued.index, total: queued.total })}`
    : ownByline

  const releaseInitialPlan = () => {
    if (done.current) return
    done.current = true
    onSettled?.()
    discardPlan(scope, plan.token)
  }

  const close = () => {
    // A card closed without installing gives the held package back.
    releaseInitialPlan()
    onClose()
  }
  const install = async () => {
    setBusy(true)
    onInFlightChange?.(true)
    setError(null)
    try {
      const plugin = await installPlan(scope, plan)
      done.current = true
      onSettled?.()
      useInstallFailures.getState().clear(scope.hostId, pluginKeyOf(plan.source))
      // In a queue the next card follows, so the page stays where it is.
      const land = !queued && shouldLandAfterPluginInstall(stayRef.current)
      onInstalled?.(plugin)
      onClose()
      pluginReady(
        scope,
        plugin,
        land ? undefined : () => landOnPlugin(plugin, scope.hostId),
        () => void uninstallPlugin(scope, plugin).catch(() => {}),
      )
      if (land) landOnPlugin(plugin, scope.hostId)
    } catch (e) {
      if (!mountedRef.current) {
        releaseInitialPlan()
      } else {
        setError(errorMessage(e))
      }
    } finally {
      onInFlightChange?.(false)
      if (mountedRef.current) setBusy(false)
    }
  }
  // Those it needs may stand below the fold, so the button says that it installs more than one.
  const count = 1 + (plan.requires?.filter((needed) => needed.plan).length ?? 0)
  return (
    <Dialog
      protected
      surface="plugin-consent"
      open
      onOpenChange={(open) => {
        if (!open && !busy) close()
      }}
    >
      <SettingsDialogContent className="mx-sheet-dialog">
        <ConsentHeader
          contents={contents}
          meta={meta}
          title={t(plan.replaces ? 'plugin.install.replaceTitle' : 'plugin.install.title', {
            name,
          })}
          line={byline}
          onClose={() => !busy && close()}
        />
        <div className="mx-sheet-body">
          {plan.blocked && (
            <div className="mx-errbox" role="alert">
              <span className="mx-errbox__ic" aria-hidden="true">
                <Icon icon={Alert02Icon} size={16} />
              </span>
              <div className="mx-errbox__body">
                <b>{t('installSheet.plugin.blockedTitle', { name })}</b>
                <p data-selectable="">{plan.blocked}</p>
              </div>
            </div>
          )}
          {plan.recall && <RecallWarning recall={plan.recall} />}
          <PackageLines plan={plan} />
          {plan.requires && <NeededPlugins requires={plan.requires} />}
          {error && (
            <div ref={intoView} className="mx-errbox" role="alert">
              <span className="mx-errbox__ic" aria-hidden="true">
                <Icon icon={Alert02Icon} size={16} />
              </span>
              <div className="mx-errbox__body">
                <b>{t('installSheet.plugin.failedTitle', { name })}</b>
                <p data-selectable="">{error}</p>
              </div>
            </div>
          )}
        </div>
        <div className="mx-sheet-foot">
          <span className="mx-sheet-foot__note">
            <Icon
              icon={contents.script || contents.programs ? Shield01Icon : InformationCircleIcon}
              size={14}
            />
            <span>
              {busy && downloads.length > 0
                ? t('plugin.program.downloading', {
                    name: new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(
                      downloads.map(programName),
                    ),
                    size: storageBytes(downloads.reduce((sum, { size }) => sum + size, 0)),
                  })
                : count > 1 && (plan.recall || queued)
                  ? t('plugin.needs.install', { count })
                  : t(
                      contents.programs || contents.permissions.includes(RUNS_PROGRAMS)
                        ? 'installSheet.plugin.programsOutsideSandbox'
                        : contents.script
                          ? 'installSheet.plugin.runsInSandbox'
                          : 'installSheet.plugin.noScriptRuns',
                    )}
            </span>
          </span>
          <div className="mx-sheet-foot__acts">
            {queued && onCancelRest && (
              <SetButton
                size="md"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  onCancelRest()
                  close()
                }}
              >
                {t('get.queue.cancelRest')}
              </SetButton>
            )}
            <SetButton size="md" variant="ghost" disabled={busy} onClick={close}>
              {queued ? t('get.queue.skip') : t('common:actions.cancel')}
            </SetButton>
            <SetButton
              size="md"
              variant={plan.recall ? 'destructive' : 'primary'}
              loading={busy}
              disabled={plan.blocked !== null}
              onClick={() => void install()}
            >
              {plan.recall
                ? t('recall.installAnyway')
                : queued
                  ? t('get.queue.installNext')
                  : count > 1
                    ? t('plugin.needs.install', { count })
                    : t('get.verb.install')}
            </SetButton>
          </div>
        </div>
      </SettingsDialogContent>
    </Dialog>
  )
}

/** The permissions an update would have that the installed version does not, and the rest. */
function updateSplit(plugin: InstalledKettuPlugin): { added: string[]; unchanged: string[] } {
  const held = plugin.held
  const added = held?.permissions ?? []
  const declared = held?.declared ?? [...plugin.contents.permissions, ...added]
  return { added, unchanged: declared.filter((permission) => !added.includes(permission)) }
}

/** The card of an update that asks for more: only what is new, with the rest folded away. */
export function PluginUpdateDialog({
  plugin,
  open,
  onOpenChange,
}: {
  plugin: InstalledKettuPlugin
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const held = plugin.held
  const [busy, setBusy] = useState<'apply' | 'skip' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [showUnchanged, setShowUnchanged] = useState(false)
  const id = useId()
  if (!held) return null
  const name = pluginTitle(plugin.contents, currentLocale())
  const current = plugin.contents.version
  const next = held.version
  const { added, unchanged } = updateSplit(plugin)
  const addedRows = permissionRows(added)
  const unchangedRows = permissionRows(unchanged)
  const nowScript = held.script && plugin.contents.script === null
  const addedServers = held.servers ?? []
  // The other form of `native` is one of Kettu's own plugins.
  const newProgram = holdsProgram(plugin)
  const addedNative = held.native === true && !newProgram
  const hasAddedDetails =
    addedRows.length > 0 ||
    nowScript ||
    addedServers.length > 0 ||
    addedNative ||
    newProgram ||
    (held.allows ?? []).length > 0
  const onlyProgram = holdsProgramOnly(plugin)
  const run = async (which: 'apply' | 'skip') => {
    setBusy(which)
    setError(null)
    try {
      if (which === 'apply') await applyHeldUpdate(scope, plugin)
      else await declineHeldUpdate(scope, plugin)
      onOpenChange(false)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(null)
    }
  }
  return (
    <Dialog
      protected
      surface="plugin-consent"
      open={open}
      onOpenChange={(value) => {
        if (!busy) onOpenChange(value)
      }}
    >
      <SettingsDialogContent>
        <ConsentHeader
          contents={plugin.contents}
          meta={{}}
          title={
            next
              ? t('plugin.update.title', { name, version: next })
              : t('plugin.update.titleNoVersion', { name })
          }
          line={
            current
              ? t(onlyProgram ? 'plugin.update.lineProgram' : 'plugin.update.line', {
                  version: current,
                })
              : t(
                  onlyProgram
                    ? 'plugin.update.lineProgramNoVersion'
                    : 'plugin.update.lineNoVersion',
                )
          }
        />
        <SettingsDialogBody className="k-plug-body">
          <Group
            heading={
              next ? t('plugin.update.newIn', { version: next }) : t('plugin.update.newInNoVersion')
            }
          >
            {nowScript && (
              <Line
                icon={SCRIPT_ICON}
                title={t('plugin.update.nowScript')}
                note={t('plugin.script.heading')}
              />
            )}
            {addedServers.map((server) => {
              const url = server.type === 'stdio' ? null : URL.parse(server.runs)
              return (
                <Line
                  key={`server:${server.name}`}
                  icon={PlugSocketIcon}
                  risk={server.type === 'stdio' ? 'high' : undefined}
                  tag={
                    server.type === 'stdio' ? (
                      <span className="k-plug-high">{t('plugin.risk.high')}</span>
                    ) : undefined
                  }
                  title={t(
                    server.change === 'changed'
                      ? 'plugin.update.changedServer'
                      : 'plugin.update.addedServer',
                    { name: server.name },
                  )}
                  note={
                    url
                      ? t('plugin.holds.connectsTo', { host: url.host })
                      : t('plugin.holds.runs', { command: server.runs })
                  }
                />
              )
            })}
            {addedNative && (
              <Line
                icon={Shield01Icon}
                risk="high"
                tag={<span className="k-plug-high">{t('plugin.risk.high')}</span>}
                title={t('plugin.update.native')}
                note={t('plugin.update.nativeNote')}
              />
            )}
            {newProgram && (
              <Line
                icon={ComputerTerminal01Icon}
                risk="high"
                tag={<span className="k-plug-high">{t('plugin.risk.high')}</span>}
                title={t('plugin.update.program')}
                note={t('plugin.update.programNote')}
              />
            )}
            <AllowanceLines allows={held.allows} added />
            {addedRows.map((row) => (
              <PermissionLine key={row.permission} row={row} />
            ))}
            {!hasAddedDetails && (
              <Line icon={InformationCircleIcon} title={t('plugin.script.noPermissions')} />
            )}
          </Group>
          {unchangedRows.length > 0 && (
            <section className="k-plug-group">
              <button
                type="button"
                className="k-plug-fold"
                aria-expanded={showUnchanged}
                aria-controls={`${id}-unchanged`}
                onClick={() => setShowUnchanged((v) => !v)}
              >
                <span>{t('plugin.update.unchanged')}</span>
                <span className="k-plug-fold__count">
                  {t('plugin.update.unchangedCount', { count: unchangedRows.length })}
                  <Icon icon={ArrowDown01Icon} size={12} />
                </span>
              </button>
              {showUnchanged && (
                <div id={`${id}-unchanged`} className="k-mkt-list">
                  {unchangedRows.map((row) => (
                    <PermissionLine key={row.permission} row={row} />
                  ))}
                </div>
              )}
            </section>
          )}
          {error && (
            <p className="k-plug-problem" role="alert" data-selectable="">
              <Icon icon={Alert02Icon} size={14} />
              {error}
            </p>
          )}
          <p className="k-plug-quiet">
            <Icon icon={InformationCircleIcon} size={13} />
            {next ? t('get.update.skipNote', { version: next }) : t('get.update.skipNoteNoVersion')}
          </p>
        </SettingsDialogBody>
        <SettingsDialogFooter>
          <SetButton
            size="md"
            variant="ghost"
            loading={busy === 'skip'}
            disabled={busy !== null}
            onClick={() => void run('skip')}
          >
            {t('get.update.skip')}
          </SetButton>
          <SetButton
            size="md"
            variant="secondary"
            disabled={busy !== null}
            onClick={() => onOpenChange(false)}
          >
            {t('get.update.later')}
          </SetButton>
          <SetButton
            size="md"
            variant="primary"
            loading={busy === 'apply'}
            disabled={busy !== null}
            onClick={() => void run('apply')}
          >
            {t('plugin.update.apply')}
          </SetButton>
        </SettingsDialogFooter>
      </SettingsDialogContent>
    </Dialog>
  )
}

/** Add a plugin from a GitHub address: a repository, or a folder in one. */
export function AddPluginGithubDialog({
  open,
  onOpenChange,
  install,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  install: PluginInstall
}) {
  return (
    <Dialog protected surface="plugin-consent" open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent>
        {open && <AddPluginGithubForm install={install} onDone={() => onOpenChange(false)} />}
      </SettingsDialogContent>
    </Dialog>
  )
}

function AddPluginGithubForm({ install, onDone }: { install: PluginInstall; onDone: () => void }) {
  const { t } = useTranslation(['marketplace', 'common'])
  const id = useId()
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const trimmed = url.trim()
  const ready = isGithubAddress(trimmed)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!ready || busy) return
    setBusy(true)
    // A failure shows as a toast, so the dialog closes only once the consent card is up.
    const shown = await install.start(
      { kind: 'github', url: trimmed },
      { onInstalled: () => setMarketplaceTab('installed') },
    )
    setBusy(false)
    if (shown) onDone()
  }
  return (
    <form onSubmit={(event) => void submit(event)}>
      <SettingsDialogHeader title={t('plugin.add.githubTitle')}>
        {t('plugin.add.githubDescription')}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        <SettingsField
          label={t('plugin.add.url')}
          htmlFor={`${id}-url`}
          hint={trimmed && !ready ? t('plugin.add.urlInvalid') : t('plugin.add.urlHint')}
        >
          <input
            id={`${id}-url`}
            className={DIALOG_MONO_FIELD}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            inputMode="url"
            aria-invalid={trimmed && !ready ? true : undefined}
            placeholder={t('plugin.add.urlPlaceholder')}
            value={url}
            onChange={(event) => setUrl(event.target.value)}
          />
        </SettingsField>
      </SettingsDialogBody>
      <SettingsDialogFooter>
        <DialogClose render={<SetButton size="md" variant="ghost" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <SetButton size="md" variant="primary" type="submit" loading={busy} disabled={!ready}>
          {t('plugin.add.githubSubmit')}
        </SetButton>
      </SettingsDialogFooter>
    </form>
  )
}
