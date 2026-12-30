// Installing a Kettu plugin: the dialog that lists what the package can do, where it connects and
// what its script may do, and the dialog that adds a plugin from a GitHub address. Nothing is
// installed or run before the user agrees.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { PuzzleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isFolderProgram, NATIVE_PERMISSION, programName } from '@shared/plugin-native'
import {
  shouldLandAfterPluginInstall,
  type PluginInstallMeta,
  type PluginInstallStay,
} from '@shared/marketplace-computers'
import {
  missingSettings,
  type InstalledKettuPlugin,
  type PluginPlan,
  type PluginRequiredPlan,
  type PluginSource,
} from '@shared/plugins'
import { storageBytes } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope, type HostScope } from '@renderer/stores/host-scope'
import { resolveHostLabel } from '@renderer/stores/hosts'
import { useNamesHosts } from '@renderer/stores/window-host'
import { useInstallFailures } from './computer-failures'
import { pluginKeyOf } from './computer-things'
import { gitPluginLabel } from '@shared/plugin-git'
import { ItemAlert } from './item-frame'
import {
  MarketDialog,
  MarketDialogBody,
  MarketDialogError,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton } from './market-ui'
import { useMarketplaceScopeInfo } from './multi-host'
import { discardPlan, installPlan, installUndo } from './plugin-actions'
import { AllowanceGroup } from './plugin-allowances'
import { contentsCan } from './plugin-can'
import { landOnPlugin } from './plugin-landing'
import { CanLines, Group, Line, PermissionLine, ProgramLine } from './plugin-lines'
import { githubShort, permissionRows, pluginTitle } from './plugin-model'
import { programRows } from './plugin-program-rows'
import { RecallWarning } from './plugin-recall'
import { pluginReady } from './ready'
import { kettuPluginSubject } from './tile-art'
import { ItemTile } from './tiles'

/** What a caller knows of a plugin that its package does not say. */
export type PluginMeta = PluginInstallMeta

/** The install in progress that the dialog draws, and what it asks of its owner. */
export interface PluginInstall {
  start: (
    source: PluginSource,
    options?: {
      scope?: HostScope
      meta?: PluginMeta
      isCurrent?: () => boolean
      onError?: (error: unknown) => void
      /** Keeps the current page open instead of opening the plugin's page after installing. */
      stay?: PluginInstallStay
      onInstalled?: (plugin: InstalledKettuPlugin) => void
      onClose?: () => void
    },
  ) => Promise<boolean>
  dialogs: ReactNode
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

/** Everything a package brings: what it can do, what it lets agents do, and its own program. */
function PackageLines({ plan, official }: { plan: PluginPlan; official?: boolean }) {
  const { t } = useTranslation('marketplace')
  const { contents } = plan
  return (
    <>
      <Group heading={t('market.get.canDo')}>
        <CanLines lines={contentsCan(t, contents, { official })} />
      </Group>
      <AllowanceGroup allows={contents.allows} />
      <ProgramLines plan={plan} />
      {plan.skipped?.map((skill) => (
        <p key={skill.name} data-selectable="">
          {t('plugin.install.skipsSkill', { name: skill.name, from: skill.from })}
        </p>
      ))}
      {contents.hooks && <p>{t('plugin.note.hooks')}</p>}
      {contents.warnings.length > 0 && (
        <p data-selectable="">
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
            <section key={plugin} className="mkt-also">
              <header>
                <ItemTile
                  subject={kettuPluginSubject({
                    name: plan.contents.name,
                    icon: plan.contents.icon,
                  })}
                />
                <span>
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

/** The words the dialog's head gives under the plugin's name. */
function useByline(plan: PluginPlan, meta: PluginMeta, where: string | null): string {
  const { t } = useTranslation('marketplace')
  const { source, contents } = plan
  const from =
    source.kind === 'kettu'
      ? meta.official
        ? 'Kettu'
        : (meta.publisher ?? t('community.source'))
      : source.kind === 'github'
        ? githubShort(source.url)
        : source.kind === 'git'
          ? gitPluginLabel(source, plan.commit)
          : t(source.zip ? 'plugin.install.fromZip' : 'plugin.install.fromFolder')
  return [
    from,
    t('market.one.plugin'),
    contents.version,
    source.kind === 'local' && !source.zip ? t('plugin.install.dev') : null,
    where,
  ]
    .filter(Boolean)
    .join(' · ')
}

/** Shows why an install failed on a dialog longer than its window, where that is below the fold. */
const intoView = (box: HTMLElement | null): void => box?.scrollIntoView({ block: 'nearest' })

/** The one dialog an install asks with: what it can do, where it connects, what its script may do. */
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
  const namesHosts = useNamesHosts()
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
    hasMultipleComputers || namesHosts || scope.hostId !== null
      ? resolveHostLabel(scope.hostId)
      : null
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
      // In a queue the next one follows, so the page stays where it is. One that still needs
      // something filled in opens its page, where that is asked for.
      const land =
        !queued &&
        (missingSettings(plugin).length > 0 || shouldLandAfterPluginInstall(stayRef.current))
      onInstalled?.(plugin)
      onClose()
      pluginReady(
        plugin,
        land ? undefined : () => landOnPlugin(plugin, scope.hostId),
        installUndo(scope, plugin),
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
  const verb = plan.recall
    ? t('recall.installAnyway')
    : queued
      ? t('get.queue.installNext')
      : count > 1
        ? t('plugin.needs.install', { count })
        : t('market.do.install')
  return (
    <MarketDialog
      surface="plugin-consent"
      open
      onOpenChange={(open) => {
        if (!open && !busy) close()
      }}
    >
      <MarketDialogHead
        tile={
          <ItemTile
            subject={kettuPluginSubject({
              name: contents.name,
              official: meta.official,
              icon: contents.icon,
            })}
          />
        }
        title={t(plan.replaces ? 'plugin.install.replaceTitle' : 'market.get.title', { name })}
        line={byline}
      />
      <MarketDialogBody>
        {plan.blocked && (
          <ItemAlert
            tone="red"
            title={t('installSheet.plugin.blockedTitle', { name })}
            line={plan.blocked}
          />
        )}
        {plan.recall && <RecallWarning recall={plan.recall} />}
        <PackageLines plan={plan} official={meta.official} />
        {plan.requires && <NeededPlugins requires={plan.requires} />}
        {busy && downloads.length > 0 && (
          <p>
            {t('plugin.program.downloading', {
              name: new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(
                downloads.map(programName),
              ),
              size: storageBytes(downloads.reduce((sum, { size }) => sum + size, 0)),
            })}
          </p>
        )}
        {error && (
          <div ref={intoView}>
            <MarketDialogError>{error}</MarketDialogError>
          </div>
        )}
      </MarketDialogBody>
      <MarketDialogFoot
        start={
          queued && onCancelRest ? (
            <MarketButton
              look="quiet"
              disabled={busy}
              onClick={() => {
                onCancelRest()
                close()
              }}
            >
              {t('get.queue.cancelRest')}
            </MarketButton>
          ) : undefined
        }
      >
        <MarketButton disabled={busy} onClick={close}>
          {queued ? t('get.queue.skip') : t('market.do.cancel')}
        </MarketButton>
        <MarketButton
          look={plan.recall ? 'danger' : 'main'}
          deed={plan.recall ? undefined : 'get'}
          busy={busy}
          disabled={plan.blocked !== null}
          onClick={() => void install()}
        >
          {busy ? t('market.is.installing') : verb}
        </MarketButton>
      </MarketDialogFoot>
    </MarketDialog>
  )
}
