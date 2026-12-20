// Installing a Kettu plugin: the one consent card that lists what the package adds, where it
// connects and what its script may do; the card of an update that asks for more; and the dialog
// that adds a plugin from a GitHub address. Nothing is installed or run before the user agrees.

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  AtIcon,
  Cancel01Icon,
  CloudUploadIcon,
  DashboardSpeed02Icon,
  GlobeIcon,
  InformationCircleIcon,
  LayoutLeftIcon,
  Link01Icon,
  Message01Icon,
  Notification01Icon,
  PlugSocketIcon,
  Search01Icon,
  Settings01Icon,
  Shield01Icon,
  ViewIcon,
  Wrench01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { parseLinkPattern } from '@shared/plugin-refs'
import {
  buildPluginInstallRetry,
  resolveComputerChoices,
  resolveMultiHostPluginBatchOutcome,
  shouldLandAfterPluginInstall,
  type PluginInstallMeta,
  type PluginInstallStay,
} from '@shared/marketplace-computers'
import {
  sameConsent,
  settingTitle,
  type InstalledKettuPlugin,
  type PluginContents,
  type PluginPlan,
  type PluginSource,
} from '@shared/plugins'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { languageText } from '@renderer/features/plugin-views/plugin-text'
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
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { scopeOfHost, useHostScope, type HostScope } from '@renderer/stores/host-scope'
import { resolveHostLabel } from '@renderer/stores/hosts'
import { toast } from '@renderer/components/ui/toast'
import { setMarketplaceTab } from '@renderer/stores/view'
import { useInstallFailures } from './computer-failures'
import {
  applyHeldUpdate,
  declineHeldUpdate,
  discardPlan,
  inspectPlugin,
  installPlan,
} from './plugin-actions'
import { pluginKeyOf } from './computer-things'
import { usePickedComputers } from './computer-picks'
import { SheetComputers } from './install-picker'
import {
  formatHostList,
  showBatchInstallToast,
  useComputerFacts,
  useMarketplaceScopeInfo,
  useMultiHostPluginStatus,
} from './multi-host'
import { landOnPlugin } from './plugin-landing'
import {
  ITEM_ICON,
  SCRIPT_ICON,
  githubShort,
  isGithubAddress,
  permissionRows,
  pluginTitle,
  type PermissionRow,
  type PluginItemKind,
} from './plugin-model'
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
      /** Other computers the one consent also covers; each reads the package again first. */
      others?: readonly HostScope[]
      meta?: PluginMeta
      /** Keeps the current page open instead of opening the plugin's page after installing. */
      stay?: PluginInstallStay
      onInstalled?: (plugin: InstalledKettuPlugin) => void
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
  tag,
  end,
}: {
  icon: IconSvgElement
  title: ReactNode
  note?: ReactNode
  risk?: 'high' | 'caution'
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
        {note && <div className="mx-sheet-li__s">{note}</div>}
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

/** A permission as the consent sheet lists it; caution and high risk carry inline risk labels. */
export function PermissionLine({ row }: { row: PermissionRow }) {
  const { t } = useTranslation('marketplace')
  const high = row.risk === 'high'
  const caution = row.risk === 'caution'
  const icon = row.domain
    ? GlobeIcon
    : row.permission.includes('session') || row.permission.includes('read')
      ? ViewIcon
      : high
        ? Shield01Icon
        : InformationCircleIcon
  return (
    <Line
      icon={icon}
      risk={high ? 'high' : caution ? 'caution' : undefined}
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
  if (contents.settings.length > 0) {
    const locale = currentLocale()
    lines.push(
      <Line
        key="settings"
        icon={Settings01Icon}
        title={t('plugin.holds.settings')}
        note={contents.settings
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

/** The words the card's header gives under the plugin's name. */
function useByline(plan: PluginPlan, meta: PluginMeta, where: string | null): string {
  const { t } = useTranslation('marketplace')
  const { source, contents } = plan
  const from =
    source.kind === 'kettu'
      ? (meta.publisher ?? t('community.source'))
      : source.kind === 'github'
        ? githubShort(source.url)
        : t('plugin.install.fromFolder')
  return [
    from,
    t('kind.plugin'),
    contents.version,
    source.kind === 'local' ? t('plugin.install.dev') : null,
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

/** The one card an install asks for: what it adds, where it connects, what its script may do. */
export function PluginConsent({
  plan,
  meta,
  others,
  stay,
  onInstalled,
  onSettled,
  onInFlightChange,
  onClose,
}: {
  plan: PluginPlan
  meta: PluginMeta
  /** Other computers the same consent covers; the card lists them to pick from. */
  others?: readonly HostScope[]
  /** Keeps the current page open instead of opening the plugin's page after installing. */
  stay?: PluginInstallStay
  onInstalled?: (plugin: InstalledKettuPlugin) => void
  /** Called once the initial inspected plan token is consumed or discarded. */
  onSettled?: () => void
  /** Reports whether an install request on this consent card is currently in flight. */
  onInFlightChange?: (inFlight: boolean) => void
  onClose: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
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
  const rows = permissionRows(contents.permissions)
  // Several computers: the card lists them, and installs on the ones picked.
  const several = (others?.length ?? 0) > 0
  const { isMultiHost } = useMarketplaceScopeInfo()
  const computers = useComputerFacts()
  const listingId = plan.source.kind === 'kettu' ? plan.source.id : null
  const status = useMultiHostPluginStatus(listingId, several && isMultiHost)
  const choices = resolveComputerChoices(computers, {}, new Set(status.summary.installedHostIds))
  const { picked, toggle, pickAll, pickableCount } = usePickedComputers(
    choices,
    several ? [scope.hostId, ...(others ?? []).map((other) => other.hostId)] : undefined,
  )
  const targets: HostScope[] = several
    ? computers
        .filter((computer) => picked.has(computer.id))
        .map((computer) => scopeOfHost(computer.id))
    : [scope]
  const remoteHost =
    several && targets.length > 0
      ? formatHostList(targets.map((target) => resolveHostLabel(target.hostId)))
      : scope.hostId !== null
        ? resolveHostLabel(scope.hostId)
        : null
  const byline = useByline(plan, meta, remoteHost)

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
  // One consent for every computer picked: each reads the package again, and installs it only
  // when it asks for exactly what was shown.
  const installOnPicked = async () => {
    const key = pluginKeyOf(plan.source)
    const results = await Promise.all(
      targets.map(async (target) => {
        const hostName = resolveHostLabel(target.hostId)
        try {
          if (target.hostId === scope.hostId) {
            await installPlan(target, plan)
          } else {
            const other = await inspectPlugin(target, plan.source)
            if (other.blocked || !sameConsent(plan, other)) {
              discardPlan(target, other.token)
              throw new Error(other.blocked ?? t('computers.sheet.packageChanged'))
            }
            try {
              await installPlan(target, other)
            } catch (installError) {
              discardPlan(target, other.token)
              throw installError
            }
          }
          useInstallFailures.getState().clear(target.hostId, key)
          return { hostId: target.hostId, hostName, ok: true }
        } catch (e) {
          const reason = errorMessage(e)
          useInstallFailures.getState().record({
            hostId: target.hostId,
            key,
            kind: 'plugins',
            name,
            meta: '',
            reason,
            at: Date.now(),
            retry: buildPluginInstallRetry({
              source: plan.source,
              targetHostId: target.hostId,
              meta,
              stay: stayRef.current,
            }),
          })
          return { hostId: target.hostId, hostName, ok: false, error: reason }
        }
      }),
    )
    const outcome = resolveMultiHostPluginBatchOutcome(scope.hostId, results)
    if (outcome.allFailed) {
      if (!mountedRef.current) {
        releaseInitialPlan()
        return
      }
      setError(results.find((result) => result.error)?.error ?? '')
      return
    }
    if (outcome.shouldDiscardInitialPlan) {
      releaseInitialPlan()
    } else {
      done.current = true
      onSettled?.()
    }
    onClose()
    showBatchInstallToast(name, results)
  }
  const install = async () => {
    if (several && targets.length === 0) {
      setError(t('computers.sheet.pickOne'))
      return
    }
    setBusy(true)
    onInFlightChange?.(true)
    setError(null)
    try {
      if (several && !(targets.length === 1 && targets[0]?.hostId === scope.hostId)) {
        await installOnPicked()
        return
      }
      const plugin = await installPlan(scope, plan)
      done.current = true
      onSettled?.()
      useInstallFailures.getState().clear(scope.hostId, pluginKeyOf(plan.source))
      const land = shouldLandAfterPluginInstall(stayRef.current)
      onInstalled?.(plugin)
      onClose()
      if (remoteHost) {
        toast(t('multiHost.toast.pluginInstalledOn', { name, host: remoteHost }), undefined, {
          tone: 'success',
        })
      } else if (!land) {
        toast(t('plugin.toast.installed', { name }), undefined, { tone: 'success' })
      }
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
          {several && (
            <SheetComputers
              computers={computers}
              choices={choices}
              picked={picked}
              pickableCount={pickableCount}
              onToggle={toggle}
              onPickAll={pickAll}
            />
          )}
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
          <AddsLines contents={contents} />
          {plan.skipped?.map((skill) => (
            <p key={skill.name} className="k-plug-quiet" data-selectable="">
              <Icon icon={Alert02Icon} size={13} />
              {t('plugin.install.skipsSkill', { name: skill.name, from: skill.from })}
            </p>
          ))}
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
          {error && (
            <div className="mx-errbox" role="alert">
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
            <Icon icon={contents.script ? Shield01Icon : InformationCircleIcon} size={14} />
            <span>
              {t(
                contents.script
                  ? 'installSheet.plugin.runsInSandbox'
                  : 'installSheet.plugin.noScriptRuns',
              )}
            </span>
          </span>
          <div className="mx-sheet-foot__acts">
            <SetButton size="md" variant="ghost" disabled={busy} onClick={close}>
              {t('common:actions.cancel')}
            </SetButton>
            <SetButton
              size="md"
              variant="primary"
              loading={busy}
              disabled={plan.blocked !== null}
              onClick={() => void install()}
            >
              {t('install.submit')}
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
  const [busy, setBusy] = useState<'apply' | 'stay' | null>(null)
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
  const addedNative = held.native === true
  const hasAddedDetails =
    addedRows.length > 0 || nowScript || addedServers.length > 0 || addedNative
  const run = async (which: 'apply' | 'stay') => {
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
              ? t('plugin.update.line', { version: current })
              : t('plugin.update.lineNoVersion')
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
        </SettingsDialogBody>
        <SettingsDialogFooter>
          <SetButton
            size="md"
            variant="ghost"
            loading={busy === 'stay'}
            disabled={busy !== null}
            onClick={() => void run('stay')}
          >
            {t('plugin.update.stay')}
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
