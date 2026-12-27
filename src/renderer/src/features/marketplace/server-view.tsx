// The page of an MCP server, wherever it comes from: before it is here, what it does and what
// happens once it is connected; after, who has it, its tools and how it is doing.

import { useState, type ReactNode } from 'react'
import {
  AlertCircleIcon,
  ArrowReloadHorizontalIcon,
  ArrowUp02Icon,
  CommandLineIcon,
  Copy01Icon,
  Delete02Icon,
  Key01Icon,
  LockKeyIcon,
  RefreshIcon,
  Settings02Icon,
  TimeScheduleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { thingKey } from '@shared/marketplace-computers'
import {
  specInputs,
  specRuns,
  type CatalogServer,
  type MarketServer,
  type McpSpec,
} from '@shared/marketplace'
import { changedCount, type McpServerInsight } from '@shared/mcp-insight'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { copyOrTell } from '@renderer/lib/clipboard'
import { monthDay } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { setServerOn } from './actions'
import type { BundleJob } from './use-bundle'
import { checkInstalledMcpUpdate } from './detail-update-check'
import { KeysDialog, UninstallDialog } from './dialogs'
import { useGiveFeedback } from './use-feedback'
import {
  useConnectFlow,
  useConnection,
  useInstalling,
  useMcpInsight,
  useMcpState,
  useMcpToolChanges,
} from './hooks'
import { ItemAlert, ItemNotice, type ItemBack } from './item-frame'
import type { TalkAbout } from './item-social'
import { ItemButton, ItemPage, MoreMenu, type ItemAction } from './market-item'
import { AskShelf, ComputersShelf } from './market-item-parts'
import type { Maker } from './makers'
import { MarketButton, MarketRing, MarketStatus, TrayLine, type MarketFact } from './market-ui'
import { useHereWord } from './market-numbers'
import { McpToolChangesDialog } from './mcp-tool-changes'
import { keptItemKey, oauthFlow } from './model'
import { useMarketplaceScopeInfo, useMultiHostMcpStatus } from './multi-host'
import { useNamedCount } from './people-data'
import { openPlugin, usePluginItemOff, usePluginOfItem, useWaitingSecrets } from './plugin-hooks'
import { openPluginSetting } from './plugin-landing'
import { isPluginItem, missingWords, pluginTitle } from './plugin-model'
import { tryInNewSession } from './ready'
import { AfterServerShelf } from './server-facts'
import { runsFact, signInFact } from './market-facts'
import { ServerInside } from './server-inside'
import { serverViews, type InsideView } from './server-views'
import { useSignOut } from './sign-out'
import { ToolsShelf } from './server-tools'
import { ServerDialog, useSignIn } from './use-sign-in'
import { WhoShelf } from './who-shelf'

/** What a page knows of a server, whether it comes from the MCP Registry, a listing or the user. */
export interface ServerThing {
  /** The page's own key, which its open tab is remembered by. */
  item: string
  id: string
  name: string
  line: string | null
  tile: (size: 'big' | 'row') => ReactNode
  maker: Maker | null
  /** Said after the kind, where there is no maker to name. */
  origin?: string
  /** What Connect or Install adds; null where there is nothing to add it from. */
  entry: CatalogServer | null
  /** What it runs or connects to; null for a bundle, which says so once it is downloaded. */
  spec: McpSpec | null
  /** The one that is here. */
  kept: MarketServer | null
  examples: readonly string[]
  updated?: string | number | null
  website?: string | null
  repository?: string | null
  /** What only a listing of the Kettu Marketplace has. */
  listed?: Pick<TalkAbout, 'listing' | 'mine' | 'version' | 'issues' | 'tips'>
  /** How many got it, for a listing; the others are counted by their name. */
  got?: number
  /** Its rows in the facts, after where it runs and how one signs in. */
  facts: readonly (MarketFact | null)[]
  /** Installs a bundle, in place of the dialog of the others. */
  bundle?: BundleJob & { line: ReactNode }
  /** In place of the main button of one that is not here, such as for a preview. */
  instead?: ReactNode
  /** A newer version than the one here. */
  update?: { version: string; busy: boolean; run: () => Promise<unknown> | void } | null
  /** Over everything else, such as a listing that is gone. */
  notice?: ReactNode
  menu?: readonly (ItemAction | null)[]
  /** Its publisher's pictures and text. */
  shelves?: ReactNode
  dialogs?: ReactNode
}

export function ServerView({
  thing,
  tab,
  back,
}: {
  thing: ServerThing
  tab: MarketplaceTab
  back: ItemBack
}) {
  const { hasMultipleComputers, selectHost } = useMarketplaceScopeInfo()
  const flow = useConnectFlow(thing.kept?.id ?? thing.id)
  const [getting, setGetting] = useState<{ hostIds?: (string | null)[] } | null>(null)
  // One that is being connected for the first time is not here yet: it goes again if that fails.
  const kept = flow?.fresh ? null : thing.kept
  const several = hasMultipleComputers && thing.entry !== null && !thing.instead
  const multi = useMultiHostMcpStatus(thing.id, thing.entry?.spec, several)
  const computers = several && (
    <ComputersShelf
      itemKey={thingKey('mcp', thing.id)}
      facts={{}}
      installedKey={(hostId) => {
        const matched = multi.matchedIdForHost(hostId)
        return matched ? thingKey('mcp', matched) : null
      }}
      isBusy={multi.isHostBusy}
      remote={thing.entry?.spec.type !== 'stdio'}
      onInstall={(hostId) => setGetting({ hostIds: [hostId] })}
      onManage={(hostId) => {
        const matched = multi.matchedIdForHost(hostId)
        if (!matched) return
        selectHost(hostId)
        openMarketplace({ item: keptItemKey('mcp', matched), tab })
      }}
    />
  )
  return (
    <>
      {kept ? (
        <ServerHere thing={thing} server={kept} back={back} computers={computers} />
      ) : (
        <ServerNew
          thing={thing}
          back={back}
          computers={computers}
          onGet={() => (thing.bundle ? thing.bundle.start() : setGetting({}))}
        />
      )}
      {/* Over both pages, so what a sign-in ends with stays while the page under it changes. */}
      {getting && thing.entry && (
        <ServerDialog
          server={thing.entry}
          open
          initialHostIds={getting.hostIds}
          onOpenChange={(open: boolean) => {
            if (!open) setGetting(null)
          }}
        />
      )}
      {thing.bundle?.dialog}
      {thing.dialogs}
    </>
  )
}

function useAbout(thing: ServerThing, installed: boolean): TalkAbout {
  return {
    listing: null,
    mine: false,
    version: installed ? (thing.kept?.version ?? null) : (thing.entry?.version ?? null),
    ...thing.listed,
    name: thing.name,
    kind: 'mcp',
    tile: thing.tile('row'),
    maker: thing.maker,
    installed,
    repository: thing.repository ?? null,
    website: thing.website ?? null,
  }
}

/** The facts of a server in the order every page has them. */
function useServerFacts(
  thing: ServerThing,
  spec: McpSpec | null,
  about: TalkAbout,
): { facts: (MarketFact | null)[]; dialog: ReactNode } {
  const { t } = useTranslation('marketplace')
  const here = useHereWord()
  const named = useNamedCount('mcp-server', thing.listed ? null : thing.id)
  const count = thing.got ?? named
  const feedback = useGiveFeedback(about)
  // A listing has its feedback on the page itself; the user's own server has nobody to tell.
  const elsewhere = !thing.listed && Boolean(thing.repository || thing.website)
  const far = spec?.type === 'http'
  return {
    facts: [
      count
        ? {
            label: t(far ? 'market.facts.connections' : 'market.facts.installs'),
            value: count.toLocaleString(currentLocale()),
          }
        : null,
      runsFact(t, spec, here),
      signInFact(t, spec),
      ...thing.facts,
      elsewhere
        ? {
            label: t('market.facts.trouble'),
            value: t('market.facts.tellMaker'),
            onClick: feedback.open,
          }
        : null,
    ],
    dialog: feedback.dialog,
  }
}

function copyEndpoint(spec: McpSpec, said: string): void {
  void copyOrTell(specRuns(spec), () => toast(said, undefined, { tone: 'success' }))
}

/** Before it is here. */
function ServerNew({
  thing,
  back,
  computers,
  onGet,
}: {
  thing: ServerThing
  back: ItemBack
  computers: ReactNode
  onGet: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const flow = useConnectFlow(thing.id)
  const installing = useInstalling(thing.id)
  const connecting = flow !== null && flow.phase !== 'failed'
  const { spec, bundle } = thing
  const about = useAbout(thing, false)
  const { facts, dialog } = useServerFacts(thing, spec, about)
  const far = spec?.type === 'http'
  const deed = far ? 'link' : 'get'
  const busy = installing || Boolean(bundle?.busy)
  return (
    <ItemPage
      item={thing.item}
      back={back}
      tile={thing.tile('big')}
      name={thing.name}
      kindLabel={t('kind.mcp')}
      line={thing.line}
      about={about}
      action={
        thing.instead ??
        ((thing.entry || bundle) && (
          <ItemButton deed={deed} busy={busy} disabled={offline} onClick={onGet}>
            {/* Open to a click, since the dialog says how far the sign-in is. */}
            {connecting && <MarketRing />}
            {bundle?.busy === 'checking'
              ? t('bundle.preparing')
              : busy
                ? t('market.is.installing')
                : connecting
                  ? t('row.connecting')
                  : t(far ? 'market.do.connect' : 'market.do.install')}
          </ItemButton>
        ))
      }
      menu={
        <MoreMenu
          name={thing.name}
          actions={[
            ...(thing.menu ?? []).filter((action) => !action?.divider),
            spec && {
              label: t('redesign.item.copyEndpoint'),
              icon: Copy01Icon,
              onSelect: () => copyEndpoint(spec, t('connect.copied')),
            },
            ...(thing.menu ?? []).filter((action) => action?.divider),
          ]}
        />
      }
      facts={facts}
      notice={thing.notice}
    >
      <AskShelf prompts={thing.examples} />
      <AfterServerShelf spec={spec} name={thing.name}>
        {bundle?.line}
      </AfterServerShelf>
      {thing.shelves}
      {computers}
      {dialog}
    </ItemPage>
  )
}

type Standing =
  'off' | 'secrets' | 'signed-out' | 'expired' | 'error' | 'changes' | 'checking' | 'ok'

/** What needs the user first, or that nothing does. */
function useStanding(
  server: MarketServer,
  insight: McpServerInsight | null,
): {
  standing: Standing
  problem: string | null
  waiting: ReturnType<typeof useWaitingSecrets>
} {
  const { t } = useTranslation('marketplace')
  const check = useMcpState(server)
  const connection = useConnection(server.id)
  const changes = useMcpToolChanges(server.id)
  const waiting = useWaitingSecrets(server)
  const signsIn = oauthFlow(server.spec) !== null
  const checking = check?.state === 'checking'
  const liveError = !checking && insight?.state.state === 'error' ? insight.state : null
  const liveSignIn =
    !checking && connection?.state !== 'connected' && insight?.state.state === 'needs-sign-in'
  const standing: Standing = !server.on
    ? 'off'
    : waiting
      ? 'secrets'
      : connection?.state === 'needs-reconnect'
        ? 'expired'
        : check?.state === 'needs-sign-in' ||
            (signsIn && connection?.state === 'disconnected') ||
            liveSignIn
          ? 'signed-out'
          : check?.state === 'error' || liveError !== null
            ? 'error'
            : changes
              ? 'changes'
              : checking
                ? 'checking'
                : 'ok'
  const problem =
    check?.state === 'error'
      ? [t(`mcp.fix.${check.reason}`), check.detail].filter(Boolean).join(' ')
      : liveError
        ? liveError.reason || null
        : null
  return { standing, problem, waiting }
}

/** Once it is here. */
function ServerHere({
  thing,
  server,
  back,
  computers,
}: {
  thing: ServerThing
  server: MarketServer
  back: ItemBack
  computers: ReactNode
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const catalogOff = useMarketplaceCatalogOffHere()
  const connection = useConnection(server.id)
  const insight = useMcpInsight(server)
  const changes = useMcpToolChanges(server.id)
  const keys = scope.useMarketplaceStore((s) => s.keys?.[server.id])
  const { standing, problem, waiting } = useStanding(server, insight)
  const signIn = useSignIn(server)
  const account = connection?.state === 'connected' ? connection.account : null
  const signOut = useSignOut(server, account)
  const from = usePluginOfItem(server.id)
  const fromPlugin = isPluginItem(server.id) || server.source === 'plugin'
  const pluginOff = usePluginItemOff(server.id)
  const [view, setView] = useState<InsideView | null>(null)
  const [dialog, setDialog] = useState<'keys' | 'tools' | 'remove' | null>(null)
  const [checking, setChecking] = useState(false)
  const about = useAbout(thing, true)
  const said = useServerFacts(
    {
      ...thing,
      facts: [
        ...thing.facts,
        from?.plugin
          ? {
              label: t('market.facts.partOf'),
              value: pluginTitle(from.plugin.contents, currentLocale()),
              onClick: () => openPlugin(from.plugin!.id, 'installed'),
            }
          : null,
      ],
    },
    server.spec,
    about,
  )

  if (view) {
    return (
      <ServerInside
        server={server}
        name={thing.name}
        view={view}
        onView={setView}
        onBack={() => setView(null)}
      />
    )
  }

  const far = server.spec.type === 'http'
  const inputs = specInputs(server.spec)
  const close = (open: boolean) => {
    if (!open) setDialog(null)
  }
  const check = () => {
    setChecking(true)
    scope
      .request('market.checkMcp', { serverId: server.id })
      .catch(() => toast(t('mcp.checkFailed'), undefined, { tone: 'warning' }))
      .finally(() => setChecking(false))
  }
  const turn = (on: boolean) => void setServerOn(scope, server.id, on)
  const update = async () => {
    await thing.update?.run()
    // A version that asks for something new works once it has it.
    const asked = thing.entry ? specInputs(thing.entry.spec) : []
    if (asked.some((input) => input.required && !keys?.includes(input.name))) setDialog('keys')
  }

  const word = {
    off: t('market.is.off'),
    secrets: waiting
      ? t('redesign.installed.waitingFor', { what: missingWords(waiting.settings) })
      : '',
    'signed-out': t('market.is.notConnected'),
    expired: t('market.is.expired'),
    error: t('market.is.cannotConnect'),
    changes: t('redesign.installed.toolsChanged', { count: Math.max(changedCount(changes), 1) }),
    checking: t('mcp.state.checking'),
    ok: account
      ? t('market.is.connectedAs', { who: account })
      : t(far ? 'market.is.connected' : 'market.is.on'),
  }[standing]
  const tone = {
    off: 'off',
    secrets: 'warn',
    'signed-out': 'off',
    expired: 'warn',
    error: 'warn',
    changes: 'warn',
    checking: 'seen',
    ok: 'ok',
  } as const

  const action = {
    off: (
      <ItemButton deed="own" disabled={pluginOff} onClick={() => turn(true)}>
        {t('market.do.turnOn')}
      </ItemButton>
    ),
    secrets: waiting && (
      <ItemButton
        deed="warn"
        onClick={() => openPluginSetting(waiting.plugin.id, waiting.settings[0]!.key)}
      >
        {t('market.do.setUp')}
      </ItemButton>
    ),
    'signed-out': (
      <ItemButton deed="link" busy={signIn.busy} onClick={signIn.ask}>
        {t(signIn.busy ? 'row.connecting' : 'market.do.connect')}
      </ItemButton>
    ),
    expired: (
      <ItemButton deed="warn" busy={signIn.busy} onClick={signIn.ask}>
        {t(signIn.busy ? 'row.connecting' : 'market.do.reconnect')}
      </ItemButton>
    ),
    error: (
      <ItemButton deed="warn" busy={checking} onClick={check}>
        {t(far ? 'common:actions.retry' : 'market.do.restart')}
      </ItemButton>
    ),
    changes: (
      <ItemButton deed="warn" onClick={() => setDialog('tools')}>
        {t('mcp.page.reviewChanges')}
      </ItemButton>
    ),
    checking: null,
    ok: null,
  }[standing] ?? (
    <ItemButton deed="own" onClick={() => tryInNewSession(scope.hostId)}>
      {t('market.do.tryNew')}
    </ItemButton>
  )

  const notice =
    thing.notice ??
    (standing === 'error' ? (
      <ItemAlert title={t('market.is.cannotConnect')} line={problem}>
        {!far && <MarketButton onClick={() => setView('logs')}>{t('mcp.tabs.logs')}</MarketButton>}
      </ItemAlert>
    ) : standing === 'expired' ? (
      <ItemAlert title={t('market.is.expired')}>
        <MarketButton deed="warn" busy={signIn.busy} onClick={signIn.ask}>
          {t('market.do.reconnect')}
        </MarketButton>
      </ItemAlert>
    ) : standing === 'secrets' && waiting ? (
      <ItemAlert title={word} line={t('mcp.page.secretsLine')} />
    ) : changes ? (
      <ItemNotice
        icon={AlertCircleIcon}
        warn={changes.guard === 'hold'}
        title={t(
          changes.guard === 'hold'
            ? 'mcp.page.heldBanner'
            : changes.guard === 'note'
              ? 'mcp.page.noteBanner'
              : 'mcp.page.byAgentBanner',
          { count: changedCount(changes), date: monthDay(changes.since) },
        )}
      >
        <MarketButton
          deed={changes.guard === 'hold' ? 'warn' : undefined}
          onClick={() => setDialog('tools')}
        >
          {t('mcp.page.reviewChanges')}
        </MarketButton>
      </ItemNotice>
    ) : thing.update ? (
      <ItemNotice
        icon={ArrowUp02Icon}
        title={t('market.is.updateReady', { version: thing.update.version })}
      >
        <MarketButton deed="new" busy={thing.update.busy} onClick={() => void update()}>
          {t('market.do.update')}
        </MarketButton>
      </ItemNotice>
    ) : undefined)

  const views = { calls: TimeScheduleIcon, logs: CommandLineIcon, settings: Settings02Icon }
  return (
    <ItemPage
      item={thing.item}
      back={back}
      tile={thing.tile('big')}
      name={thing.name}
      kindLabel={[t('kind.mcp'), thing.origin].filter(Boolean).join(' · ')}
      line={thing.line}
      about={about}
      action={action}
      menu={
        <MoreMenu
          name={thing.name}
          actions={[
            ...(thing.menu ?? []).filter((entry) => !entry?.divider),
            !fromPlugin && server.source !== 'manual'
              ? {
                  label: t('updates.check'),
                  icon: ArrowReloadHorizontalIcon,
                  onSelect: () => {
                    void checkInstalledMcpUpdate({ scope, server, cloudOff: catalogOff })
                  },
                }
              : null,
            { label: t('market.item.checkConnection'), icon: RefreshIcon, onSelect: check },
            ...serverViews(server).map((value, index) => ({
              label: t(`mcp.tabs.${value}`),
              icon: views[value],
              divider: index === 0,
              onSelect: () => setView(value),
            })),
            {
              label: t('redesign.item.copyEndpoint'),
              icon: Copy01Icon,
              onSelect: () => copyEndpoint(server.spec, t('connect.copied')),
            },
            ...(thing.menu ?? []).filter((entry) => entry?.divider),
            fromPlugin
              ? null
              : {
                  label: t(far ? 'market.do.remove' : 'market.do.uninstall'),
                  icon: Delete02Icon,
                  danger: true,
                  divider: true,
                  onSelect: () => setDialog('remove'),
                },
          ]}
        />
      }
      state={
        <>
          <MarketStatus tone={tone[standing]}>{word}</MarketStatus>
          <SettingSwitch
            label={t('listing.switch', { name: thing.name })}
            checked={server.on}
            disabled={pluginOff}
            onChange={turn}
          />
        </>
      }
      facts={said.facts}
      notice={notice}
      part={{
        kind: 'mcp',
        kindName: t('kind.mcp'),
        name: thing.name,
        publisher: thing.maker?.name ?? null,
        verified: thing.maker?.verified,
        description: thing.line,
        on: server.on,
        status: word,
        tone: tone[standing] === 'seen' ? 'info' : tone[standing],
        parts: { icon: thing.tile('big') },
      }}
    >
      <WhoShelf kind="mcp" item={server} name={thing.name}>
        {connection?.state === 'connected' && (
          <TrayLine icon={LockKeyIcon} title={t('market.item.account')}>
            {account && <span>{account}</span>}
            <MarketButton onClick={signOut.ask}>{t('market.do.disconnect')}</MarketButton>
          </TrayLine>
        )}
        {inputs.length > 0 && (
          <TrayLine
            icon={Key01Icon}
            title={t('market.item.keys')}
            line={t('redesign.mcpPage.keysCount', {
              set: inputs.filter((input) => keys?.includes(input.name)).length,
              total: inputs.length,
            })}
          >
            <MarketButton onClick={() => setDialog('keys')}>{t('market.item.change')}</MarketButton>
          </TrayLine>
        )}
      </WhoShelf>
      <ToolsShelf
        server={server}
        tools={insight?.tools ?? null}
        checking={checking}
        check={check}
        unknown={standing === 'ok' || standing === 'checking'}
      />
      <AskShelf prompts={thing.examples} installed={standing !== 'off'} />
      {thing.shelves}
      {computers}
      {said.dialog}
      {signIn.dialog}
      {signOut.dialog}
      <KeysDialog server={server} open={dialog === 'keys'} onOpenChange={close} />
      <McpToolChangesDialog
        server={server}
        changes={changes}
        open={dialog === 'tools'}
        onOpenChange={close}
      />
      <UninstallDialog
        server={server}
        open={dialog === 'remove'}
        onOpenChange={close}
        // One that is still listed shows how to get it again; any other has no page left.
        onUninstalled={thing.entry || thing.listed ? undefined : back.onBack}
      />
    </ItemPage>
  )
}
