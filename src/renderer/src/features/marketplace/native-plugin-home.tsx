// The page of a native plugin, a program that runs on this computer outside the sandbox: its settings,
// where it shows up and what it may do, with the ways to install, switch, update and uninstall it.

import { useState, type ReactNode } from 'react'
import {
  ArrowReloadHorizontalIcon,
  ArrowUp02Icon,
  Clock01Icon,
  Delete02Icon,
  Download04Icon,
  File02Icon,
  LaptopIcon,
  Notification01Icon,
  RefreshIcon,
  Shield01Icon,
  SmartPhone01Icon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { canRunOn } from '@shared/marketplace-computers'
import {
  DYNAMIC_ISLAND_PLUGIN_ID,
  formatNativePluginBytes,
  nativePluginLocaleText,
  PROTOCOL_BRIDGE_PLUGIN_ID,
  type NativePluginId,
  type NativePluginRecord,
  type NativePluginWhereDescriptor,
} from '@shared/native-plugins'
import { platformName } from '@shared/platform'
import { describePermission } from '@shared/plugins'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import type { MarketplaceTab } from '@renderer/stores/view'
import { ItemAlert, ItemBones, ItemFrame, ItemGone, ItemNotice, type ItemBack } from './item-frame'
import { LeaveDialog } from './leave-dialog'
import { ItemButton, ItemPage, MoreMenu, type ItemAction } from './market-item'
import { updatedFact, versionFact } from './market-facts'
import { catalogMaker, KETTU_MAKER } from './makers'
import { MarketButton, MarketStatus } from './market-ui'
import { useChosenComputerFacts } from './multi-host'
import { nativeReady } from './native-install'
import { NativeInstallDialog } from './native-install-dialog'
import { IslandSettings } from './native-island-settings'
import { nativePluginItemKey, useNativePlugin, useNativePluginsStore } from './native-plugin-hooks'
import { NativePluginIcon } from './native-plugin-icon'
import { Line, LinesShelf, RiskTag } from './plugin-lines'
import { TurnOnRecalledDialog } from './plugin-recall'
import { NativeRecallPanel } from './plugin-recall-panel'
import { NativePluginSessionGuardDialog } from './update-dialogs'
import { useBackLabel } from './use-item-back'

const WHERE_ICONS: Record<NativePluginWhereDescriptor['icon'], IconSvgElement> = {
  laptop: LaptopIcon,
  bell: Notification01Icon,
  device: SmartPhone01Icon,
  shield: Shield01Icon,
}

function inLocale(
  fallback: string,
  texts: Record<string, string> | null | undefined,
  locale: string,
): string {
  return texts?.[locale] ?? texts?.[locale.split('-')[0] ?? locale] ?? texts?.en ?? fallback
}

export function NativePluginHome({
  id,
  tab = 'plugins',
  back,
}: {
  id: NativePluginId
  tab?: MarketplaceTab
  back: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { plugin, loading, error } = useNativePlugin(id)
  const way: ItemBack = { label: useBackLabel(tab), onBack: back }
  if (plugin) return <NativePage plugin={plugin} back={way} />
  return (
    <ItemFrame back={way}>
      {loading && !error ? (
        <ItemBones />
      ) : (
        <ItemGone title={t('market.item.goneTitle')} line={error ?? t('market.item.goneLine')} />
      )}
    </ItemFrame>
  )
}

type Busy = 'install' | 'toggle' | 'restart' | 'check' | 'update' | 'rollback' | 'defer'

function NativePage({ plugin, back }: { plugin: NativePluginRecord; back: ItemBack }) {
  const { t } = useTranslation('marketplace')
  const locale = currentLocale()
  const chosen = useChosenComputerFacts()
  const [busy, setBusy] = useState<Busy | null>(null)
  const [removing, setRemoving] = useState(false)
  const [guarding, setGuarding] = useState(false)
  const [asking, setAsking] = useState(false)
  const [turningOn, setTurningOn] = useState(false)

  const { manifest, installState, installProgress, runState, permissions } = plugin
  const { title: name, summary, description } = nativePluginLocaleText(manifest, locale)
  const isIsland = plugin.id === DYNAMIC_ISLAND_PLUGIN_ID
  // The agent host starts it when a session needs it, so there is nothing to switch or restart.
  const onDemand = plugin.id === PROTOCOL_BRIDGE_PLUGIN_ID
  const installed = chosen.thisComputer && installState === 'installed'
  const installing =
    chosen.thisComputer &&
    (busy === 'install' || installState === 'downloading' || installState === 'verifying')
  const size = formatNativePluginBytes(plugin.diskBytes ?? manifest.sizeBytes)
  const recall = plugin.recall?.stopped ? plugin.recall : null
  const failed = installed && !recall && runState.state === 'failed'

  /** Does one thing at a time and tells why it did not happen. */
  const run = async (what: Busy, action: () => Promise<unknown>): Promise<void> => {
    setBusy(what)
    try {
      await action()
    } catch (error) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(error) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }
  const did = (text: string) => toast(text, undefined, { tone: 'success' })

  const install = (acceptRecall?: string) =>
    run('install', async () => {
      await window.kettu.nativePlugins.install(plugin.id, acceptRecall)
      nativeReady(plugin)
    })
  const toggle = (on: boolean, acceptRecall?: string) =>
    run('toggle', () => window.kettu.nativePlugins.setEnabled(plugin.id, on, acceptRecall))
  /** Its switch: turning on one that a recall keeps off asks first. */
  const turn = (on: boolean) => {
    if (on && recall) setTurningOn(true)
    else void toggle(on)
  }
  const restart = () =>
    run('restart', async () => {
      await window.kettu.nativePlugins.restart(plugin.id)
      did(t('market.item.runningAgain', { name }))
    })
  const check = () =>
    run('check', async () => {
      const list = await useNativePluginsStore.getState().checkUpdates(plugin.id)
      const now = list.find((item) => item.id === plugin.id)
      if (now?.updateAvailable && now.latestVersion) {
        did(t('nativePlugins.toast.updateFound', { name, version: now.latestVersion }))
      } else {
        toast(t('nativePlugins.toast.upToDate', { name }))
      }
    })
  const update = () => {
    if ((plugin.activeSessionCount ?? 0) > 0) {
      setGuarding(true)
      return
    }
    void run('update', async () => {
      const next = await window.kettu.nativePlugins.update(plugin.id)
      const version = next.installedVersion ?? next.manifest.version
      did(t('nativePlugins.toast.updated', { name, version }))
    })
  }
  const rollBack = () =>
    run('rollback', async () => {
      const next = await window.kettu.nativePlugins.rollback(plugin.id)
      const version = next.installedVersion ?? next.manifest.version
      did(t('nativePlugins.toast.rolledBack', { name, version }))
    })

  const maker = manifest.official ? KETTU_MAKER : catalogMaker(manifest.publisher, false)
  const status = !installed ? null : recall ? (
    <MarketStatus tone="warn">{t('plugin.state.recalled')}</MarketStatus>
  ) : failed ? (
    <MarketStatus tone="warn">{t('nativePlugins.state.failed')}</MarketStatus>
  ) : onDemand ? (
    <MarketStatus tone="ok">{t('nativePlugins.state.onDemand')}</MarketStatus>
  ) : runState.state === 'running' ? (
    <MarketStatus tone="ok">
      {t(isIsland ? 'nativePlugins.state.running' : 'nativePlugins.state.runningGeneric')}
    </MarketStatus>
  ) : runState.state === 'starting' ? (
    <MarketStatus tone="off">{t('nativePlugins.state.starting')}</MarketStatus>
  ) : (
    <MarketStatus tone="off">{t(plugin.enabled ? 'market.is.on' : 'market.is.off')}</MarketStatus>
  )

  const progress =
    installProgress?.stage === 'verifying'
      ? t('nativePlugins.verifying')
      : t('nativePlugins.downloading', { percent: installProgress?.percent ?? 0 })
  let action: ReactNode = null
  if (!chosen.thisComputer) {
    action = (
      <span className="mkt-cant">
        {canRunOn(chosen, {
          desktopOnly: !manifest.headless,
          platforms: manifest.platforms,
          remoteInstallable: false,
        })
          ? t('computers.otherNotHere.installItself', { name: chosen.name })
          : t('computers.notOnPlatform', { system: platformName(chosen.platform) })}
      </span>
    )
  } else if (!installed) {
    action = (
      <ItemButton deed="get" busy={installing} onClick={() => setAsking(true)}>
        {t(installing ? 'market.is.installing' : 'market.do.install')}
      </ItemButton>
    )
  } else if (failed) {
    const crashed = runState.reason === 'crashed'
    action = (
      <ItemButton
        deed="warn"
        busy={busy === 'restart' || installing}
        disabled={busy !== null}
        onClick={() => void (crashed ? restart() : install())}
      >
        {t(crashed ? 'market.do.restart' : 'nativePlugins.reinstall')}
      </ItemButton>
    )
  } else if (!recall && !onDemand && !plugin.enabled) {
    action = (
      <ItemButton deed="own" busy={busy === 'toggle'} onClick={() => turn(true)}>
        {t('market.do.turnOn')}
      </ItemButton>
    )
  }

  const off = busy !== null
  const actions: (ItemAction | false)[] = installed
    ? [
        {
          label: t(
            busy === 'check' || plugin.checkingUpdate
              ? 'updates.checking'
              : 'nativePlugins.checkUpdates',
          ),
          icon: RefreshIcon,
          disabled: off || plugin.checkingUpdate === true,
          onSelect: () => void check(),
        },
        !onDemand && {
          label: t('market.do.restart'),
          icon: ArrowReloadHorizontalIcon,
          disabled: off,
          onSelect: () => void restart(),
        },
        plugin.previousVersion !== null && {
          label: t('nativePlugins.rollback', { version: plugin.previousVersion }),
          icon: Undo02Icon,
          disabled: off,
          onSelect: () => void rollBack(),
        },
        {
          label: t('market.do.uninstall'),
          icon: Delete02Icon,
          danger: true,
          divider: true,
          disabled: off,
          onSelect: () => setRemoving(true),
        },
      ]
    : []

  const again = (label: string, onClick: () => void) => (
    <MarketButton disabled={off} onClick={onClick}>
      {label}
    </MarketButton>
  )
  // One thing at a time, the most pressing first.
  let notice: ReactNode = null
  if (installed && plugin.recall) {
    notice = (
      <NativeRecallPanel
        plugin={plugin}
        recall={plugin.recall}
        busy={off}
        onUninstall={() => setRemoving(true)}
        onTurnOn={() => turn(true)}
      />
    )
  } else if (installing) {
    notice = <ItemNotice icon={Download04Icon} title={progress} />
  } else if (failed) {
    notice = (
      <ItemAlert
        title={t(`nativePlugins.failure.${runState.reason}Title`)}
        line={t(`nativePlugins.failure.${runState.reason}Body`)}
      />
    )
  } else if (plugin.installError && chosen.thisComputer) {
    notice = (
      <ItemAlert title={t('nativePlugins.failure.installErrorTitle')} line={plugin.installError}>
        {again(t('market.do.tryAgain'), () => void install())}
      </ItemAlert>
    )
  } else if (installed && plugin.updateError) {
    notice = (
      <ItemAlert title={t('nativePlugins.failure.updateErrorTitle')} line={plugin.updateError}>
        {again(t('market.do.tryAgain'), update)}
      </ItemAlert>
    )
  } else if (installed && plugin.updateAvailable && plugin.latestVersion) {
    notice = plugin.updateDeferred ? (
      <ItemNotice
        icon={Clock01Icon}
        title={t('updates.afterDisconnectTitle', { version: plugin.latestVersion })}
        line={t('updates.afterDisconnectBody')}
      >
        {again(
          t('updates.cancelDeferred'),
          () => void run('defer', () => window.kettu.nativePlugins.deferUpdate(plugin.id, false)),
        )}
      </ItemNotice>
    ) : (
      <ItemNotice
        icon={ArrowUp02Icon}
        title={t('market.is.updateReady', { version: plugin.latestVersion })}
        line={inLocale(t('nativePlugins.updateBanner.fallbackBody'), plugin.updateNotes, locale)}
      >
        <MarketButton deed="new" busy={busy === 'update'} disabled={off} onClick={update}>
          {t(busy === 'update' ? 'market.is.updating' : 'market.do.update')}
        </MarketButton>
      </ItemNotice>
    )
  }

  const icon = <NativePluginIcon id={plugin.id} size="row" />
  return (
    <>
      <ItemPage
        item={nativePluginItemKey(plugin.id)}
        back={back}
        tile={<NativePluginIcon id={plugin.id} size="big" />}
        name={name}
        kindLabel={`${t('market.one.plugin')} · ${t('nativePlugins.tag', { platform: plugin.platformLabel })}`}
        line={summary ?? description}
        about={{
          listing: null,
          name,
          kind: 'plugin',
          tile: icon,
          maker,
          mine: false,
          repository: null,
          version: plugin.installedVersion ?? manifest.version,
          installed,
        }}
        action={action}
        menu={<MoreMenu name={name} actions={actions} />}
        state={
          status && (
            <>
              {status}
              {!onDemand && (
                <SettingSwitch
                  label={t('listing.switch', { name })}
                  checked={plugin.enabled}
                  disabled={off}
                  onChange={turn}
                />
              )}
            </>
          )
        }
        facts={[
          { label: t('market.facts.runs'), value: t('market.facts.outside') },
          {
            label: t('market.facts.scope'),
            value: t('nativePlugins.side.scopeValue', { platform: plugin.platformLabel }),
          },
          versionFact(t, plugin.installedVersion ?? manifest.version),
          installed && updatedFact(t, plugin.updatedAt),
          { label: t('market.facts.size'), value: size },
          permissions.signingIdentity
            ? { label: t('market.facts.signed'), value: permissions.signingIdentity }
            : null,
          permissions.sha256Verified && {
            label: t('nativePlugins.side.verification'),
            value: t('nativePlugins.side.verified'),
          },
        ]}
        notice={notice}
        part={{
          kind: 'plugin',
          kindName: t('market.one.plugin'),
          name,
          publisher: manifest.official ? 'Kettu' : manifest.publisher,
          verified: manifest.official,
          description: summary ?? description,
          version: plugin.installedVersion ?? manifest.version,
          on: plugin.enabled,
          parts: { icon: <NativePluginIcon id={plugin.id} size="big" /> },
        }}
      >
        {isIsland && <IslandSettings installed={installed} />}
        <NativeCan plugin={plugin} />
        {plugin.where.length > 0 && (
          <LinesShelf title={t('nativePlugins.sections.where')}>
            {plugin.where.map((place) => (
              <Line
                key={place.id}
                icon={WHERE_ICONS[place.icon] ?? LaptopIcon}
                title={inLocale(place.title, place.titles, locale)}
                note={inLocale(place.description, place.descriptions, locale)}
                end={
                  installed && (
                    <MarketStatus tone={place.badge === 'off' ? 'off' : 'ok'}>
                      {t(`nativePlugins.badge.${place.badge}`)}
                    </MarketStatus>
                  )
                }
              />
            ))}
          </LinesShelf>
        )}
      </ItemPage>
      {recall && (
        <TurnOnRecalledDialog
          name={name}
          recall={recall}
          open={turningOn}
          onOpenChange={setTurningOn}
          action={() => toggle(true, recall.id)}
        />
      )}
      {guarding && (
        <NativePluginSessionGuardDialog plugin={plugin} open onOpenChange={setGuarding} />
      )}
      {asking && (
        <NativeInstallDialog
          plugin={plugin}
          host={chosen.name}
          onCancel={() => setAsking(false)}
          onInstall={(acceptRecall) => {
            setAsking(false)
            void install(acceptRecall)
          }}
        />
      )}
      <LeaveDialog
        open={removing}
        onOpenChange={setRemoving}
        tile={icon}
        name={name}
        kindLabel={t('market.one.plugin')}
        rows={[
          {
            key: 'files',
            icon: File02Icon,
            title: t('market.leave.nativeFiles', { size }),
            note: t(isIsland ? 'market.leave.nativeIslandLine' : 'market.leave.nativeLine'),
          },
        ]}
        note={null}
        action={async () => {
          await window.kettu.nativePlugins.uninstall(plugin.id)
          did(t('market.get.gone', { name }))
        }}
      />
    </>
  )
}

/** What the program may do, and what stands for it. */
function NativeCan({ plugin }: { plugin: NativePluginRecord }) {
  const { t } = useTranslation('marketplace')
  const locale = currentLocale()
  const { permissions, manifest } = plugin
  const text =
    permissions.locales?.[locale] ??
    permissions.locales?.[locale.split('-')[0] ?? locale] ??
    permissions.locales?.en
  const proof = [
    permissions.notarized && t('nativePlugins.badge.notarized'),
    permissions.sha256Verified && t('nativePlugins.badge.sha256Verified'),
  ].filter((word): word is string => Boolean(word))
  return (
    <LinesShelf title={t('market.item.canDo')}>
      <Line
        icon={Shield01Icon}
        title={text?.title ?? t('nativePlugins.permissionsFallbackTitle')}
        note={text?.description ?? permissions.summary}
        tag={proof.map((word) => (
          <i key={word} className="mkt-tag">
            {word}
          </i>
        ))}
      />
      {(manifest.permissions ?? []).map((permission) => {
        const info = describePermission(permission)
        const risk = info?.risk === 'high' ? 'high' : undefined
        return (
          <Line
            key={permission}
            icon={Shield01Icon}
            title={
              info ? t(info.nameKey as 'plugin.permission.tools.name', info.params) : permission
            }
            note={
              info
                ? t(info.descriptionKey as 'plugin.permission.tools.name', info.params)
                : undefined
            }
            risk={risk}
            tag={risk && <RiskTag risk={risk} />}
          />
        )
      })}
    </LinesShelf>
  )
}
