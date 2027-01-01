// Bot settings: fourteen pages under a left list, one page at a time, like App Settings.

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import {
  Add01Icon,
  ArrowDataTransferHorizontalIcon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  BubbleChatIcon,
  Cancel01Icon,
  ComputerIcon,
  Download04Icon,
  Edit02Icon,
  Folder02Icon,
  InboxIcon,
  Notification01Icon,
  PauseCircleIcon,
  PieChartIcon,
  PlugSocketIcon,
  Robot01Icon,
  ServerStack01Icon,
  Shield01Icon,
  SparklesIcon,
  SquareLock01Icon,
  TimeScheduleIcon,
  ToolsIcon,
  UserSquareIcon,
  ZapIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { ExtraProps } from 'streamdown'
import {
  sanitizeBotHandleInput,
  validateBotHandle,
  type BotMutationErrorDescriptor,
} from '@shared/bot-handle'
import {
  BOT_NAME_CHARS,
  botAccessOfLevel,
  botLevelOfAccess,
  BOT_TERMINAL_STATUSES,
  DEFAULT_BOT_LIMITS,
  botChats,
  botGrantHold,
  botShowsWorkInProjects,
  botSyncMode,
  isBotPlaceGrant,
  normalizeBotCollab,
  normalizeBotNotify,
  type BotAccess,
  type BotChanges,
  type BotGrant,
  type BotGrantAsk,
  type BotHandoffView,
  type BotHostTarget,
  type BotNotify,
  type BotSyncMode,
  type BotTargetAccessDecision,
  type BotView,
} from '@shared/bots'
import { hostReachable } from '@shared/host-reach'
import { routineBelongsToBot } from '@shared/routine-bot'
import {
  BOT_SETTINGS_PAGE_GROUPS,
  botGrantAskPage,
  botGrantHoldPage,
  resolveBotSettingsPage,
  type BotSettingsPageId,
} from '@shared/bot-settings-sections'
import { TIME_LIMITS, type TimeLimitMinutes } from '@shared/routines'
import type { BotSshAccessDecision } from '@shared/thread'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Trans } from '@renderer/components/trans'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { DialogLedger } from '@renderer/components/ui/dialog-parts'
import { toast } from '@renderer/components/ui/toast'
import { useLocalWslDistroForHost } from '@renderer/features/files/wsl-local'
import { mapWslPathToWindows } from '@shared/wsl-path'
import { minutesLabel } from '@renderer/features/routines/model'
import { useHostInfo } from '@renderer/features/session/composer/host-info'
import { Markdown } from '@renderer/features/session/markdown'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { useEntry } from '@renderer/features/session/use-thread'
import {
  DangerButton,
  Pill,
  SetButton,
  SettingSelect,
  SettingSwitch,
} from '@renderer/features/settings/controls'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { EmptyRow, GroupLabel, GroupNote, Notice, RowGroup } from '@renderer/features/settings/rows'
import { SETTINGS_NAV_GLIDE } from '@renderer/features/settings/settings-glide'
import { ensureBotHostRoute, formatBotHostError } from '@renderer/lib/bot-ui-state'
import { mediumAgo, storageBytes } from '@renderer/lib/format'
import { glideRef } from '@renderer/lib/row-glide'
import { botHost, errorMessage, host, routineHost } from '@renderer/lib/host'
import { onHost } from '@renderer/lib/host-paths'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { useBackLayersStore } from '@renderer/stores/back-layers'
import { openBotColumn } from '@renderer/stores/bot-panel'
import { useBotsStore } from '@renderer/stores/bots'
import { useResolvedHostLabel, useResolveHostLabel } from '@renderer/stores/hosts'
import { useOverlayStore } from '@renderer/stores/overlays'
import { useRoutinesStore } from '@renderer/stores/routines'
import {
  closeBotManage,
  openBotManage,
  openMarketplace,
  openNewSession,
  openSession,
  type BotManagePage,
} from '@renderer/stores/view'
import { AgentModelPicker } from './agent-model-picker'
import { BotAvatar } from './bot-avatar'
import { BotDescriptionField } from './bot-description-field'
import {
  mergeGrants,
  useBotChannels,
  useBotTargets,
  useBotTargetsSnapshot,
  useCachedBotTargets,
  useSshServers,
} from './bot-page-model'
import { formatBotCreator } from './bot-provenance'
import { BotToolsAdd, BotToolsPage } from './bot-tools-page'
import { BotSettingsStyles } from './bot-settings-styles'
import { ChannelEntryPage, ChannelEntryRows } from './channel-entries'
import { Fact, PlainRow, Section } from './entry-rows'
import { HeldGrants } from './held-grants'
import { IdentityAvatar } from './identity-avatar'
import { isPrivateEntry, usesChannel } from './channel-view'
import { DeleteBotDialog } from './delete-bot-dialog'
import { ExternalHandoffActs } from './external/handoff-acts'
import { ExternalIdentityState, ExternalSettings } from './external/settings'
import {
  EXTERNAL_SETTINGS_GROUPS,
  externalSettingsPage,
  useExternalSettingsText,
} from './external/settings-pages'
import { AddGrantRow, GrantRow } from './grant-rows'
import { RoleEditor } from './new-bot-page'
import { SshAuditRow, SshGrantRow } from './ssh-grant-rows'
import { BotRoutinePage, BotRoutineRows, NewBotRoutinePage } from './routine-entries'
import { NewWebhookPage, WebhookRows, WebhookSecretDialog } from './webhook-entries'
import { WebhookPage } from './webhook-page'
import type { MadeSecret } from './webhook-view'
import './bot-pages.css'

const PAGE_ICON: Record<BotSettingsPageId, IconSvgElement> = {
  role: UserSquareIcon,
  agent: SparklesIcon,
  tools: ToolsIcon,
  projects: Folder02Icon,
  ssh: ServerStack01Icon,
  space: InboxIcon,
  channels: BubbleChatIcon,
  webhooks: ZapIcon,
  routines: TimeScheduleIcon,
  bots: Robot01Icon,
  notifications: Notification01Icon,
  limits: PieChartIcon,
  computer: ComputerIcon,
  lifecycle: PauseCircleIcon,
}

type EntryView =
  | { kind: 'list' }
  | { kind: 'channel'; key: string }
  | { kind: 'hook'; id: string; created?: boolean }
  | { kind: 'new-hook' }
  | { kind: 'routine'; id: string }
  | { kind: 'new-routine' }

/** The page a channel, webhook or routine sub-page goes back to. */
function entryParent(view: EntryView): BotSettingsPageId | null {
  if (view.kind === 'channel') return 'channels'
  if (view.kind === 'hook' || view.kind === 'new-hook') return 'webhooks'
  if (view.kind === 'routine' || view.kind === 'new-routine') return 'routines'
  return null
}

/** The page list's hover fill. A ref, as the list unmounts while a channel, webhook or routine shows. */
const attachNavGlide = glideRef(SETTINGS_NAV_GLIDE)

function isEditable(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  return el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA'
}

/**
 * Bot settings, paged like App Settings: the left list picks one page and only that page shows.
 * `openBotManage(botId, page)` opens a page by its key, older keys included.
 */
export default function BotSettings({ botId, page }: { botId: string; page: BotManagePage }) {
  const { t } = useTranslation('bots')
  const bot = useBotsStore((s) => s.byId[botId])
  const home = useBotsStore((s) => s.homes[botId] ?? null) ?? botHost(botId)
  const homeName = useHomeName(botId)
  const homeInfo = useHostInfo(home)
  const targetsQuery = useBotTargets(home)
  const { targets } = targetsQuery
  const homePlatform = homeInfo.platform || (targets.find((h) => h.hostId === null)?.platform ?? '')
  const counts = usePageCounts(bot, home)

  // Ensure the home host's routines are loaded so Bot-scoped routines appear immediately.
  useEffect(() => {
    const store = useRoutinesStore.getState()
    const loaded = home === null ? store.loaded : Boolean(store.others[home]?.loaded)
    if (!loaded) void store.load(home)
  }, [home])

  // The page is the view store's, so that Back and Forward go through the pages.
  const account = bot?.external
  const asked = resolveBotSettingsPage(page)
  const activePage = account ? externalSettingsPage(asked) : asked
  const externalText = useExternalSettingsText(bot)
  const [entryView, setEntryView] = useState<EntryView>({ kind: 'list' })
  const [madeSecret, setMadeSecret] = useState<MadeSecret | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  // Another page, from the list, Back, Forward or a link elsewhere, shows from its top.
  const [prevPage, setPrevPage] = useState(activePage)
  if (prevPage !== activePage) {
    setPrevPage(activePage)
    setEntryView({ kind: 'list' })
  }
  useLayoutEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 })
  }, [activePage])

  const backToList = useCallback(() => {
    const parent = entryParent(entryView)
    setEntryView({ kind: 'list' })
    if (parent) openBotManage(botId, parent)
  }, [botId, entryView])

  // Esc steps back from a channel/webhook/routine sub-page first, then returns to chat.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isEditable(event.target)) return
      if (Object.keys(useOverlayStore.getState().dismissible).length > 0) return
      if (Object.keys(useBackLayersStore.getState().layers).length > 0) return
      event.preventDefault()
      if (entryView.kind !== 'list') {
        backToList()
      } else {
        closeBotManage()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [entryView.kind, backToList])

  if (!bot) {
    return (
      <div className="kbs-scroll">
        <div className="ui-as kettu-settings kbs">
          <div className="kettu-settings__page kbm-missing">
            <p>{t('manage.missing')}</p>
          </div>
        </div>
      </div>
    )
  }

  const secretDialog = <WebhookSecretDialog made={madeSecret} onClose={() => setMadeSecret(null)} />

  if (entryView.kind !== 'list') {
    const subKey =
      entryView.kind === 'channel'
        ? `channel:${entryView.key}`
        : entryView.kind === 'hook'
          ? `hook:${entryView.id}`
          : entryView.kind === 'routine'
            ? `routine:${entryView.id}`
            : entryView.kind
    return (
      <div key={subKey} className="kbs-scroll">
        <BotSettingsStyles />
        <div className="ui-as kettu-settings kbs">
          <div className="ui-as-page ui-sg ui-ss kettu-settings__body kbm">
            {entryView.kind === 'channel' && (
              <ChannelEntryPage
                bot={bot}
                channelKey={entryView.key}
                homeName={homeName}
                onBack={backToList}
              />
            )}
            {entryView.kind === 'hook' && (
              <WebhookPage
                bot={bot}
                hookId={entryView.id}
                created={entryView.created}
                onBack={backToList}
                onSecret={setMadeSecret}
              />
            )}
            {entryView.kind === 'new-hook' && (
              <NewWebhookPage
                bot={bot}
                onBack={backToList}
                onCreated={(id, next) => {
                  setEntryView({ kind: 'hook', id, created: true })
                  setMadeSecret(next)
                }}
              />
            )}
            {entryView.kind === 'routine' && (
              <BotRoutinePage bot={bot} home={home} routineId={entryView.id} onBack={backToList} />
            )}
            {entryView.kind === 'new-routine' && (
              <NewBotRoutinePage
                bot={bot}
                home={home}
                onBack={backToList}
                onCreated={(routineId) => setEntryView({ kind: 'routine', id: routineId })}
              />
            )}
          </div>
        </div>
        {secretDialog}
      </div>
    )
  }

  const name = bot.name
  const pageBody: Record<BotSettingsPageId, () => ReactNode> = {
    role: () => <RoleSection bot={bot} homeName={homeName} homePlatform={homePlatform} />,
    agent: () => <ModelSection bot={bot} home={home} />,
    tools: () => <BotToolsPage bot={bot} home={home} />,
    projects: () => <ProjectsPage bot={bot} home={home} />,
    ssh: () => <SshPage bot={bot} home={home} />,
    space: () => <SpacePage bot={bot} home={home} />,
    channels: () => (
      <ChannelsPage
        bot={bot}
        home={home}
        homeName={homeName}
        onOpen={(key) => setEntryView({ kind: 'channel', key })}
      />
    ),
    webhooks: () => (
      <WebhooksPage
        bot={bot}
        home={home}
        onOpen={(id) => setEntryView({ kind: 'hook', id })}
        onNew={() => setEntryView({ kind: 'new-hook' })}
      />
    ),
    routines: () => (
      <RoutinesPage
        bot={bot}
        home={home}
        onOpen={(id) => setEntryView({ kind: 'routine', id })}
        onNew={() => setEntryView({ kind: 'new-routine' })}
      />
    ),
    bots: () => <OtherBotsPage bot={bot} />,
    notifications: () => <NotificationsSection bot={bot} />,
    limits: () => <LimitsSection bot={bot} />,
    computer: () => (
      <ComputerSection bot={bot} home={home} homeName={homeName} homePlatform={homePlatform} />
    ),
    lifecycle: () => <LifecycleSection bot={bot} />,
  }
  const pageGroups: readonly (readonly BotSettingsPageId[])[] = account
    ? EXTERNAL_SETTINGS_GROUPS
    : BOT_SETTINGS_PAGE_GROUPS
  const textOfPage = (id: BotSettingsPageId): { title: string; sub: string } =>
    account
      ? externalText(externalSettingsPage(id))
      : { title: t(`manage.pages.${id}`), sub: t(`manage.pageSubs.${id}`, { name }) }
  const head = textOfPage(activePage)

  return (
    <div ref={scrollRef} className="kbs-scroll kbs-scroll--paged">
      <BotSettingsStyles />
      <div className="ui-as kettu-settings kbs kbs--paged">
        <div className="ui-as-page ui-sg ui-ss kbs-shell kbm">
          <aside className="kbs-toc" aria-label={t('manage.title', { name })}>
            <button type="button" className="k-back kbs-toc__back" onClick={closeBotManage}>
              <Icon icon={ArrowLeft01Icon} size={14} />
              <span>{t('manage.backToChat')}</span>
            </button>
            <div className="kbs-toc__who">
              <BotAvatar
                avatar={bot.avatar}
                name={name}
                botId={bot.id}
                size={32}
                status={bot.paused ? 'paused' : undefined}
              />
              <div className="kbs-toc__who-text">
                <b className="truncate">{name}</b>
                <span className="truncate">
                  @{bot.handle} · {homeName}
                </span>
              </div>
            </div>
            <nav ref={attachNavGlide} className="kbs-toc__nav" aria-label={t('manage.tocLabel')}>
              <div className="kettu-settings__groups">
                {pageGroups.map((group, i) => (
                  <div key={i} className="kettu-settings__group">
                    {group.map((id) => {
                      const count = counts[id] ?? 0
                      const waiting =
                        (bot.grantAsks ?? []).filter((ask) => botGrantAskPage(ask) === id).length +
                        (bot.grantHolds ?? []).filter((hold) => botGrantHoldPage(hold) === id)
                          .length
                      return (
                        <button
                          key={id}
                          type="button"
                          data-bot-settings-page={id}
                          aria-current={activePage === id ? 'page' : undefined}
                          onClick={() => openBotManage(botId, id)}
                          className="ui-as-side__item"
                        >
                          <Icon
                            icon={account && id === 'agent' ? PlugSocketIcon : PAGE_ICON[id]}
                            size={15}
                          />
                          <span className="ui-as-side__text">{textOfPage(id).title}</span>
                          {waiting > 0 && (
                            <span
                              role="img"
                              aria-label={t('manage.pendingGrantsMark', { count: waiting })}
                              title={t('manage.pendingGrantsMark', { count: waiting })}
                              className="kettu-settings__dot"
                            />
                          )}
                          {count > 0 && <span className="ui-as-side__count">{count}</span>}
                        </button>
                      )
                    })}
                  </div>
                ))}
              </div>
            </nav>
          </aside>

          <div className="kbs-content">
            <section
              key={activePage}
              id={`bot-settings-${activePage}`}
              aria-labelledby={`bot-settings-heading-${activePage}`}
              className="kbs-sec"
            >
              <header
                className={activePage === 'tools' ? 'k-page-head kbs-head--act' : 'k-page-head'}
              >
                <h1 id={`bot-settings-heading-${activePage}`} className="ui-as-page-title">
                  {head.title}
                </h1>
                {activePage === 'tools' && <BotToolsAdd bot={bot} home={home} />}
                <p className="ui-as-page-sub k-page-sub">{head.sub}</p>
              </header>
              <div className="k-groups">
                {account ? (
                  <ExternalSettings
                    page={externalSettingsPage(activePage)}
                    bot={bot}
                    account={account}
                    home={home}
                    homeName={homeName}
                    homePlatform={homePlatform}
                    identity={
                      <BotIdentity bot={bot} homeName={homeName} homePlatform={homePlatform} />
                    }
                    description={<DescriptionSection key={bot.id} bot={bot} />}
                  />
                ) : (
                  pageBody[activePage]()
                )}
              </div>
            </section>
          </div>
        </div>
      </div>
      {secretDialog}
    </div>
  )
}

/** 立即提交单项修改到 Bot，失败时以 Toast 提示。 */
function useSave(botId: string) {
  const update = useBotsStore((s) => s.update)
  return async (
    changes: BotChanges,
    options?: {
      onError?: (detail: { message: string; descriptor: BotMutationErrorDescriptor | null }) => void
    },
  ): Promise<BotView | null> => {
    ensureBotHostRoute(botId)
    try {
      return await update(botId, changes)
    } catch (error) {
      const detail = formatBotHostError(error, changes.handle)
      options?.onError?.(detail)
      toast(detail.message, undefined, { tone: 'warning' })
      return null
    }
  }
}

function useHomeName(botId: string): string {
  const { t } = useTranslation('bots')
  const home = useBotsStore((s) => s.homes[botId] ?? null) ?? botHost(botId)
  const targets = useCachedBotTargets(home)
  const local = targets.find((h) => h.hostId === null)?.name
  return useResolvedHostLabel(null, local ?? (home === null ? t('thisComputer') : ''), home)
}

/** 归属于当前 Bot 的定时任务列表。 */
function useBotRoutines(botId: string | undefined, home: string | null) {
  const routinesById = useRoutinesStore((s) => s.byId)
  return useMemo(
    () =>
      botId
        ? Object.values(routinesById).filter((r) =>
            routineBelongsToBot(routineHost(r.id), r.botId, home, botId),
          )
        : [],
    [routinesById, botId, home],
  )
}

/** The counts the left list shows: grants, outside channels, webhooks and routines. */
function usePageCounts(
  bot: BotView | undefined,
  home: string | null,
): Partial<Record<BotSettingsPageId, number>> {
  const channels = useBotChannels(bot?.id ?? '')
  const routines = useBotRoutines(bot?.id, home)
  if (!bot) return {}
  const grants = Array.isArray(bot.grants) ? bot.grants : []
  return {
    projects: grants.filter(isBotPlaceGrant).length,
    ssh: grants.filter((grant) => grant.kind === 'ssh').length,
    channels: channels.filter(
      (channel) => usesChannel(bot, channel) && !isPrivateEntry(bot, channel),
    ).length,
    webhooks: bot.webhooks?.length ?? 0,
    routines: routines.length,
  }
}

/** Bot 实时工作状态标。 */
function BotState({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const running = useBotsStore(
    (s) =>
      Object.values(s.requestsById).filter((r) => r.botId === bot.id && r.status === 'running')
        .length,
  )
  if (running > 0) {
    return (
      <span className="kbs-state">
        <TurnDots phase="working" className="size-3 shrink-0" />
        {t('manage.stateWorking', { count: running })}
      </span>
    )
  }
  return (
    <span className="kbs-state">
      {bot.paused ? t('manage.statePaused') : t('manage.stateIdle')}
    </span>
  )
}

// ---------- 1. Role (Identity + ROLE.md) ----------

const DELIVERY_HEADING = /交付|deliver/i

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return ''
}

function RoleHeading({
  as: Tag,
  slot,
  children,
  className,
  id,
}: { as: 'h1' | 'h2' | 'h3'; slot: string } & ComponentProps<'h2'>) {
  const { t } = useTranslation('bots')
  return (
    <Tag data-streamdown={slot} className={className} id={id}>
      {children}
      {DELIVERY_HEADING.test(textOf(children)) && (
        <>
          {' '}
          <Pill tone="primary">{t('manage.deliveryTag')}</Pill>
        </>
      )}
    </Tag>
  )
}

type HeadingProps = ComponentProps<'h2'> & ExtraProps

const ROLE_COMPONENTS = {
  h1: ({ children, className, id }: HeadingProps) => (
    <RoleHeading as="h1" slot="heading-1" className={className} id={id}>
      {children}
    </RoleHeading>
  ),
  h2: ({ children, className, id }: HeadingProps) => (
    <RoleHeading as="h2" slot="heading-2" className={className} id={id}>
      {children}
    </RoleHeading>
  ),
  h3: ({ children, className, id }: HeadingProps) => (
    <RoleHeading as="h3" slot="heading-3" className={className} id={id}>
      {children}
    </RoleHeading>
  ),
}

function BotIdentity({
  bot,
  homeName,
  homePlatform,
}: {
  bot: BotView
  homeName: string
  homePlatform: string
}) {
  const { t, i18n } = useTranslation('bots')
  const save = useSave(bot.id)
  const botsById = useBotsStore((s) => s.byId)
  const botHomes = useBotsStore((s) => s.homes)
  const setPaused = useBotsStore((s) => s.setPaused)
  const home = botHomes[bot.id] ?? botHost(bot.id)
  const handleHintId = useId()
  const [name, setName] = useState(bot.name)
  const [seenName, setSeenName] = useState(bot.name)
  const [handle, setHandle] = useState(bot.handle)
  const [seenHandle, setSeenHandle] = useState(bot.handle)
  const [seenBotId, setSeenBotId] = useState(bot.id)
  const [handleSubmitError, setHandleSubmitError] = useState<string | null>(null)
  const skipHandleBlurRef = useRef(false)
  const provenance = formatBotCreator(bot, botsById, t, i18n.language)

  if (bot.id !== seenBotId) {
    setSeenBotId(bot.id)
    setHandleSubmitError(null)
  }
  if (bot.name !== seenName) {
    setSeenName(bot.name)
    setName(bot.name)
  }
  if (bot.handle !== seenHandle) {
    setSeenHandle(bot.handle)
    setHandle(bot.handle)
    setHandleSubmitError(null)
  }

  const handleValidation = validateBotHandle(handle, botsById, {
    hostId: home,
    homes: botHomes,
    excludeBotId: bot.id,
  })
  const liveHandleError =
    handleValidation.status === 'invalid'
      ? t('errors.invalidHandle')
      : handleValidation.status === 'taken'
        ? t('errors.handleTaken', { handle: handleValidation.normalized })
        : null
  const handleError = liveHandleError ?? handleSubmitError

  const saveName = () => {
    const next = name.trim()
    if (!next || next === bot.name) return setName(bot.name)
    void save({ name: next })
  }
  const saveHandle = () => {
    if (skipHandleBlurRef.current) {
      skipHandleBlurRef.current = false
      return
    }
    const next = handleValidation.normalized
    if (next === bot.handle) {
      setHandle(bot.handle)
      setHandleSubmitError(null)
      return
    }
    if (liveHandleError) {
      toast(liveHandleError, undefined, { tone: 'warning' })
      setHandleSubmitError(liveHandleError)
      setHandle(bot.handle)
      return
    }
    void save(
      { handle: next },
      {
        onError: ({ message, descriptor }) => {
          if (descriptor?.field === 'handle') setHandleSubmitError(message)
        },
      },
    ).then((ok) => {
      if (ok) setHandleSubmitError(null)
      else setHandle(bot.handle)
    })
  }
  const blurOnEnter = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur()
  }
  const onHandleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      skipHandleBlurRef.current = true
      setHandle(bot.handle)
      setHandleSubmitError(null)
      event.currentTarget.blur()
      return
    }
    if (event.key === 'Enter') {
      if (liveHandleError) {
        event.preventDefault()
        toast(liveHandleError, undefined, { tone: 'warning' })
        return
      }
      event.currentTarget.blur()
    }
  }
  const dot = (
    <span className="kbn-ident__dot" aria-hidden>
      ·
    </span>
  )

  return (
    <div className="kbn kbs-ident">
      <div className="kbn-ident">
        <IdentityAvatar bot={bot} home={home} onPick={(avatar) => void save({ avatar })} />
        <div className="kbn-ident__names">
          <input
            className="kbn-ident__name"
            value={name}
            maxLength={BOT_NAME_CHARS}
            spellCheck={false}
            autoComplete="off"
            aria-label={t('manage.name')}
            onChange={(e) => setName(e.target.value)}
            onBlur={saveName}
            onKeyDown={blurOnEnter}
          />
          <div className="kbn-ident__meta">
            <label
              className="kbn-ident__handle"
              data-bad={handleError !== null || undefined}
              title={t('create.handleHint')}
            >
              @
              <input
                value={handle}
                maxLength={32}
                spellCheck={false}
                autoComplete="off"
                aria-label={t('manage.handle')}
                aria-invalid={handleError !== null || undefined}
                aria-describedby={handleHintId}
                onChange={(e) => {
                  setHandle(sanitizeBotHandleInput(e.target.value))
                  setHandleSubmitError(null)
                }}
                onBlur={saveHandle}
                onKeyDown={onHandleKeyDown}
              />
            </label>
            {dot}
            <span className="kbs-home">
              <HostIcon platform={homePlatform} className="size-3.5" />
              {t('create.livesOn', { host: homeName })}
            </span>
            {dot}
            {bot.external ? <ExternalIdentityState bot={bot} /> : <BotState bot={bot} />}
            {provenance && (
              <span className="kbs-provenance-part">
                {dot}
                <span className="kbs-provenance" title={bot.createdBy?.request || provenance}>
                  {provenance}
                </span>
              </span>
            )}
          </div>
          <p
            id={handleHintId}
            className="kbn-ident__hint"
            data-bad={handleError !== null || undefined}
            role={handleError ? 'alert' : undefined}
          >
            {handleError ?? t('create.handleHint')}
          </p>
        </div>
        <div className="kbs-ident__acts">
          <SetButton
            variant={bot.paused ? 'primary' : 'secondary'}
            onClick={() =>
              void setPaused(bot.id, !bot.paused).catch((error: unknown) =>
                toast(errorMessage(error), undefined, { tone: 'warning' }),
              )
            }
          >
            {bot.paused ? t('resume') : t('pause')}
          </SetButton>
        </div>
      </div>
    </div>
  )
}

function DescriptionSection({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const save = useSave(bot.id)
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <BotDescriptionField
      value={draft ?? bot.description}
      note={t('manage.descriptionNote')}
      onChange={setDraft}
      onDone={() => {
        if (draft === null) return
        if (draft.trim() === bot.description) return setDraft(null)
        void save({ description: draft.trim() }).then((updated) => {
          // What was typed since stays; so does a description that could not be saved.
          if (updated) setDraft((now) => (now === draft ? null : now))
        })
      }}
    />
  )
}

function RoleSection({
  bot,
  homeName,
  homePlatform,
}: {
  bot: BotView
  homeName: string
  homePlatform: string
}) {
  const { t } = useTranslation('bots')
  const save = useSave(bot.id)
  const currentRole = bot.roleMarkdown ?? ''
  const [editing, setEditing] = useState(false)
  const [role, setRole] = useState(currentRole)
  const [roleConflict, setRoleConflict] = useState(false)
  const baseRoleHashRef = useRef<string | undefined>(bot.roleHash)
  const savingRoleRef = useRef<Promise<boolean> | null>(null)

  const saveRole = async (): Promise<boolean> => {
    if (role === currentRole) {
      setRoleConflict(false)
      return true
    }
    if (savingRoleRef.current) return savingRoleRef.current
    const expectedRoleHash = baseRoleHashRef.current
    const pending = save({
      roleMarkdown: role,
      ...(expectedRoleHash ? { expectedRoleHash } : {}),
    })
      .then((updated) => {
        if (!updated) {
          setRoleConflict(true)
          return false
        }
        baseRoleHashRef.current = updated.roleHash
        setRoleConflict(false)
        return true
      })
      .finally(() => {
        if (savingRoleRef.current === pending) savingRoleRef.current = null
      })
    savingRoleRef.current = pending
    return pending
  }

  const lines = currentRole.trim() ? currentRole.trim().split('\n').length : 0
  const facts = [
    ...(bot.roleChangedAt ? [t('manage.roleChanged', { when: mediumAgo(bot.roleChangedAt) })] : []),
    t('manage.roleLines', { count: lines }),
  ].join(' · ')

  return (
    <>
      <BotIdentity bot={bot} homeName={homeName} homePlatform={homePlatform} />
      <DescriptionSection key={bot.id} bot={bot} />
      <section aria-label="ROLE.md" className="k-group">
        <GroupLabel
          group={{
            id: 'role-doc',
            label: 'ROLE.md',
            description: facts,
            actions: editing ? (
              <>
                {roleConflict && (
                  <SetButton
                    onClick={() => {
                      setRole(currentRole)
                      baseRoleHashRef.current = bot.roleHash
                      setRoleConflict(false)
                      setEditing(false)
                    }}
                  >
                    {t('create.cancel')}
                  </SetButton>
                )}
                <SetButton
                  variant="primary"
                  onClick={() => {
                    void saveRole().then((ok) => {
                      if (ok) setEditing(false)
                    })
                  }}
                >
                  {t('manage.roleDone')}
                </SetButton>
              </>
            ) : (
              <SetButton
                icon={<Icon icon={Edit02Icon} size={14} />}
                onClick={() => {
                  setRole(currentRole)
                  baseRoleHashRef.current = bot.roleHash
                  setRoleConflict(false)
                  setEditing(true)
                }}
              >
                {t('manage.roleEdit')}
              </SetButton>
            ),
          }}
        />
        {editing ? (
          <RoleEditor
            value={role}
            onChange={setRole}
            onBlur={() => {
              void saveRole()
            }}
            foot={[
              `${t('manage.roleKeepsDescription')} · ${t('manage.roleWorkRulesHint')}`,
              t('manage.roleMarkdown'),
            ]}
          />
        ) : (
          <RowGroup>
            <div className="k-row">
              {currentRole.trim() ? (
                <div className="kbs-doc">
                  <Markdown
                    markdown={currentRole}
                    className="k-mem__prose"
                    components={ROLE_COMPONENTS}
                  />
                </div>
              ) : (
                <EmptyRow title={t('manage.roleEmpty')} hint={t('manage.roleEmptyHint')} />
              )}
            </div>
          </RowGroup>
        )}
        <GroupNote>{t('manage.roleFoot')}</GroupNote>
      </section>
    </>
  )
}

// ---------- 2. Model (Default Agent/Model/Effort + Chat Permission Level) ----------

const CHAT_LEVEL_FOLLOW_AGENT = 'follow_agent' as const
type ChatLevelChoice = typeof CHAT_LEVEL_FOLLOW_AGENT | BotAccess
const CHAT_LEVEL_CHOICES: readonly ChatLevelChoice[] = [CHAT_LEVEL_FOLLOW_AGENT, 'read', 'write']

function ModelSection({ bot, home }: { bot: BotView; home: string | null }) {
  const { t } = useTranslation('bots')
  const save = useSave(bot.id)
  return (
    <RowGroup>
      <PlainRow name={t('manage.agentAndModel')} line={t('manage.chatAgentHint')}>
        <AgentModelPicker
          hostId={home}
          owner={bot.name}
          value={{ agentId: bot.agentId, model: bot.model, effort: bot.effort }}
          onChange={(next) => void save(next)}
          side="bottom"
          align="end"
          className="kbs-agent-field"
        />
      </PlainRow>
      <PlainRow name={t('manage.chatLevel')} line={t('manage.chatLevelHint')}>
        <SettingSelect<ChatLevelChoice>
          label={t('manage.chatLevel')}
          value={bot.chatLevel ? botAccessOfLevel(bot.chatLevel) : CHAT_LEVEL_FOLLOW_AGENT}
          className="kbm-select"
          options={CHAT_LEVEL_CHOICES.map((choice) => ({
            value: choice,
            label:
              choice === CHAT_LEVEL_FOLLOW_AGENT
                ? t('manage.chatLevelFollowAgent')
                : t(`grants.access.${choice}`),
          }))}
          onChange={(choice) =>
            void save({
              chatLevel: choice === CHAT_LEVEL_FOLLOW_AGENT ? null : botLevelOfAccess(choice),
            })
          }
        />
      </PlainRow>
    </RowGroup>
  )
}

// ---------- 3. Access (Pending Grant Asks + Workspace + Grants + SSH) ----------

function PendingGrantAskRow({ bot, ask }: { bot: BotView; ask: BotGrantAsk }) {
  const { t } = useTranslation('bots')
  const now = useNow()
  const showChat = useBotsStore((s) => s.showChat)
  const request = useBotsStore((s) =>
    Object.values(s.requestsById).find(
      (item) => item.botId === bot.id && item.sessionId === ask.sessionId,
    ),
  )
  const targetEntry = useEntry(ask.sessionId, ask.entryId, 'bot_target_access')
  const [busy, setBusy] = useState(false)

  const botHome = useBotsStore((s) => s.homes[bot.id] ?? null) ?? botHost(bot.id)
  const askHostId = ask.ssh
    ? undefined
    : ask.hostId !== undefined
      ? ask.hostId
      : targetEntry?.hostId
  const hostName = useResolvedHostLabel(askHostId, ask.hostName, botHome)
  const chat = botChats(bot).find((item) => item.sessionId === ask.sessionId)
  const name = ask.ssh?.alias ?? ask.projectName ?? hostName
  const minutesLeft = Math.max(0, Math.ceil((ask.expiresAt - now) / 60_000))
  const requestedPath = targetEntry?.requestedProjectPath ?? null
  const canAnswerSsh = Boolean(ask.ssh)
  const canAnswerTarget = !ask.ssh && Boolean(requestedPath)

  const openSource = () => {
    if (!chat && request?.sessionId) {
      openSession(request.sessionId, onHost(request.targetHostId, request.projectPath))
      return
    }
    closeBotManage()
    if (chat) showChat(bot.id, chat.id)
  }

  const answerSsh = async (decision: BotSshAccessDecision) => {
    if (busy || !ask.ssh) return
    setBusy(true)
    try {
      await host('sessions.answerBotSshAccess', {
        sessionId: ask.sessionId,
        entryId: ask.entryId,
        decision,
        ...(decision === 'decline' ? {} : { level: 'exec' as const }),
      })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }

  const answerTarget = async (
    decision: BotTargetAccessDecision,
    options?: { registerProject?: boolean; unregisterProject?: boolean },
  ) => {
    if (busy) return
    const registerProject = options?.registerProject === true
    const unregisterProject = options?.unregisterProject === true
    setBusy(true)
    try {
      await host('sessions.answerBotTargetAccess', {
        sessionId: ask.sessionId,
        entryId: ask.entryId,
        decision,
        ...(decision === 'decline' || !requestedPath
          ? ask.handoff && { projectMode: 'all_projects' as const, projectPaths: [] }
          : {
              projectMode: 'selected_projects' as const,
              projectPaths: [requestedPath],
              ...(unregisterProject ? { unregisterProject: true } : { level: ask.level }),
              ...(registerProject ? { registerProject: true } : {}),
            }),
      })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }

  const isFolderMigration =
    !ask.ssh &&
    !ask.registerProjectOnly &&
    !ask.unregisterProjectOnly &&
    Boolean(ask.existingFolderGrantLevel)
  const what =
    ask.projectName === null
      ? t('targetAccess.askHost')
      : ask.level === 'read'
        ? t('targetAccess.askRead')
        : t('targetAccess.askWrite')
  const title = ask.ssh
    ? t('sshAccess.askRow', { name })
    : ask.handoff
      ? ask.handoff.external
        ? t('external.handoff.row', { name: ask.handoff.name })
        : t('targetAccess.handoffTitle', { handle: ask.handoff.handle })
      : ask.unregisterProjectOnly
        ? ask.projectName
          ? t('targetAccess.askRowUnregisterProject', { name })
          : t('targetAccess.askRowUnregisterProjects', {
              count: ask.unregisterProjectCount ?? 1,
            })
        : ask.registerProjectOnly
          ? t('targetAccess.askRowRegisterProject', { name })
          : isFolderMigration
            ? t('targetAccess.askRowMigrateProject', { name })
            : t('targetAccess.askRow', { what, name })
  const meta = [
    ...(isFolderMigration && ask.existingFolderGrantLevel
      ? [
          t('grants.folderKind'),
          t(`grants.access.${botAccessOfLevel(ask.existingFolderGrantLevel)}`),
        ]
      : []),
    hostName,
    ...(minutesLeft > 0 ? [t('profile.expiresIn', { count: minutesLeft })] : []),
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <PlainRow
      lead={<Icon icon={ask.ssh ? ServerStack01Icon : Shield01Icon} size={16} />}
      name={title}
      line={meta}
    >
      <div className="kbs-ask-acts">
        {canAnswerSsh ? (
          <>
            <SetButton disabled={busy} onClick={() => void answerSsh('allow_once')}>
              {t('profile.allowOnce')}
            </SetButton>
            <SetButton disabled={busy} onClick={() => void answerSsh('allow_permanent')}>
              {t('profile.alwaysAllow')}
            </SetButton>
            <SetButton variant="ghost" disabled={busy} onClick={() => void answerSsh('decline')}>
              {t('targetAccess.decline')}
            </SetButton>
          </>
        ) : ask.handoff?.external ? (
          <ExternalHandoffActs
            always={ask.handoff.external.always}
            busy={busy}
            onAnswer={(decision) => void answerTarget(decision)}
          />
        ) : ask.handoff ? (
          <>
            <SetButton disabled={busy} onClick={() => void answerTarget('allow_once')}>
              {t('targetAccess.handoffAllow')}
            </SetButton>
            <SetButton variant="ghost" disabled={busy} onClick={() => void answerTarget('decline')}>
              {t('targetAccess.handoffDecline')}
            </SetButton>
          </>
        ) : canAnswerTarget && ask.unregisterProjectOnly ? (
          <>
            <SetButton
              disabled={busy}
              onClick={() => void answerTarget('allow_permanent', { unregisterProject: true })}
            >
              {t('targetAccess.removeFromSidebar')}
            </SetButton>
            <SetButton variant="ghost" disabled={busy} onClick={() => void answerTarget('decline')}>
              {t('targetAccess.decline')}
            </SetButton>
          </>
        ) : canAnswerTarget && ask.registerProjectOnly ? (
          <>
            <SetButton
              disabled={busy}
              onClick={() => void answerTarget('allow_permanent', { registerProject: true })}
            >
              {t('targetAccess.addAsProjectAndAllow')}
            </SetButton>
            <SetButton variant="ghost" disabled={busy} onClick={() => void answerTarget('decline')}>
              {t('targetAccess.decline')}
            </SetButton>
          </>
        ) : canAnswerTarget && isFolderMigration ? (
          <>
            <SetButton disabled={busy} onClick={() => void answerTarget('allow_permanent')}>
              {t('targetAccess.migrateToProject')}
            </SetButton>
            <SetButton disabled={busy} onClick={() => void answerTarget('allow_once')}>
              {t('profile.allowOnce')}
            </SetButton>
            <SetButton variant="ghost" disabled={busy} onClick={() => void answerTarget('decline')}>
              {t('targetAccess.decline')}
            </SetButton>
          </>
        ) : canAnswerTarget ? (
          <>
            <SetButton disabled={busy} onClick={() => void answerTarget('allow_once')}>
              {t('profile.allowOnce')}
            </SetButton>
            <SetButton disabled={busy} onClick={() => void answerTarget('allow_permanent')}>
              {t('profile.alwaysAllow')}
            </SetButton>
            <SetButton variant="ghost" disabled={busy} onClick={() => void answerTarget('decline')}>
              {t('targetAccess.decline')}
            </SetButton>
          </>
        ) : (
          <>
            <SetButton disabled={busy} onClick={openSource}>
              {t('tasks.handleInChat')}
            </SetButton>
            <SetButton variant="ghost" disabled={busy} onClick={() => void answerTarget('decline')}>
              {t('targetAccess.decline')}
            </SetButton>
          </>
        )}
      </div>
    </PlainRow>
  )
}

/** The access requests waiting on one page, or nothing. */
function PendingGrantAsks({ bot, page }: { bot: BotView; page: 'projects' | 'ssh' }) {
  const { t } = useTranslation('bots')
  const asks = (bot.grantAsks ?? []).filter((ask) => botGrantAskPage(ask) === page)
  if (asks.length === 0) return null
  return (
    <Section label={t('manage.pendingGrants')} count={asks.length}>
      {asks.map((ask) => (
        <PendingGrantAskRow key={ask.entryId} bot={bot} ask={ask} />
      ))}
    </Section>
  )
}

/** Projects & computers: what waits for you first, then each place granted Read or Write. */
function ProjectsPage({ bot, home }: { bot: BotView; home: string | null }) {
  const { t } = useTranslation('bots')
  const save = useSave(bot.id)
  const targetsQuery = useBotTargetsSnapshot(home)
  const { targets } = targetsQuery
  const servers = useSshServers(home)
  const grants = Array.isArray(bot.grants) ? bot.grants : []
  const setGrants = (nextGrants: BotGrant[]) => void save({ grants: nextGrants })
  const places = grants
    .map((grant, index) => ({ grant, index }))
    .filter(({ grant }) => isBotPlaceGrant(grant))
  return (
    <>
      <PendingGrantAsks bot={bot} page="projects" />
      <Section
        label={t('manage.granted')}
        count={places.length || undefined}
        foot={t('manage.levelsNote')}
      >
        {places.length === 0 && (
          <div className="k-row">
            <EmptyRow
              title={t('manage.noGrants')}
              hint={t('manage.noGrantsHint', { name: bot.name })}
            />
          </div>
        )}
        {places.map(({ grant, index }) => (
          <GrantRow
            key={index}
            home={home}
            grant={grant}
            targets={targets}
            servers={servers}
            detail
            onChange={(next) => setGrants(grants.map((g, j) => (j === index ? next : g)))}
            onRemove={() => setGrants(grants.filter((_, j) => j !== index))}
          />
        ))}
        <AddGrantRow
          home={home}
          grants={grants}
          targets={targets}
          targetsQuery={targetsQuery}
          servers={servers}
          kind="projects"
          label={t('grants.addProjects')}
          onAdd={(added) => setGrants(mergeGrants(grants, added, targets))}
        />
      </Section>
    </>
  )
}

/**
 * SSH servers: what waits for you first, then each one granted, which is full access, drawn as
 * Settings › SSH servers draws it.
 */
function SshPage({ bot, home }: { bot: BotView; home: string | null }) {
  const { t } = useTranslation('bots')
  const save = useSave(bot.id)
  const targets = useCachedBotTargets(home)
  const servers = useSshServers(home)
  const grants = Array.isArray(bot.grants) ? bot.grants : []
  const ssh = grants
    .map((grant, index) => ({ grant, index }))
    .filter(
      (item): item is { grant: Extract<BotGrant, { kind: 'ssh' }>; index: number } =>
        item.grant.kind === 'ssh',
    )
  return (
    <>
      <PendingGrantAsks bot={bot} page="ssh" />
      <HeldGrants bot={bot} page="ssh" />
      <Section
        label={t('manage.sshGranted', { name: bot.name })}
        count={ssh.length || undefined}
        foot={t('manage.sshNote', { name: bot.name })}
      >
        {ssh.length === 0 && (
          <div className="k-row">
            <EmptyRow title={t('manage.noSshGrants')} />
          </div>
        )}
        {ssh.map(({ grant, index }) => (
          <SshGrantRow
            key={grant.serverId}
            botName={bot.name}
            grant={grant}
            server={servers.find((s) => s.id === grant.serverId)}
            held={Boolean(botGrantHold(bot, { kind: 'ssh', serverId: grant.serverId }))}
            onRemove={() => void save({ grants: grants.filter((_, j) => j !== index) })}
          />
        ))}
        <AddGrantRow
          home={home}
          grants={grants}
          targets={targets}
          servers={servers}
          kind="ssh"
          label={t('grants.addSsh')}
          onAdd={(added) => void save({ grants: mergeGrants(grants, added, targets) })}
        />
      </Section>
      <Section label={t('manage.sshRecord')}>
        <SshAuditRow home={home} botName={bot.name} />
      </Section>
    </>
  )
}

/** Its own place: the workspace, always writable, and whether its project work shows in the sidebar. */
function SpacePage({ bot, home }: { bot: BotView; home: string | null }) {
  const { t } = useTranslation('bots')
  const save = useSave(bot.id)
  const listWorkspace = useBotsStore((s) => s.listWorkspace)
  const revealWorkspace = useBotsStore((s) => s.revealWorkspace)
  const wslDistro = useLocalWslDistroForHost(home)
  const [bytes, setBytes] = useState<number | null>(null)
  const [workspaceDisplayPath, setWorkspaceDisplayPath] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    listWorkspace(bot.id)
      .then((list) => {
        if (live) {
          setBytes(list.totalBytes)
          setWorkspaceDisplayPath(list.displayPath ?? null)
        }
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [bot.id, listWorkspace])

  const reveal = () => {
    if (home !== null && wslDistro) {
      void (async () => {
        const raw = workspaceDisplayPath ?? (await listWorkspace(bot.id)).displayPath ?? null
        const mapped = raw ? mapWslPathToWindows(raw, wslDistro) : null
        if (!mapped) {
          toast(t('space.revealFailed'), undefined, { tone: 'warning' })
          return
        }
        await window.kettu.shell.showItem(mapped, mapped)
      })().catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
      return
    }
    void revealWorkspace(bot.id)
      .then((res) => {
        if (!res.ok) toast(t('space.revealFailed'), undefined, { tone: 'warning' })
      })
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }

  return (
    <RowGroup>
      <PlainRow
        lead={<ProjectMark size={18} />}
        name={t('manage.spaceName', { name: bot.name })}
        line={[t('manage.spaceHolds'), ...(bytes === null ? [] : [storageBytes(bytes)])].join(
          ' · ',
        )}
      >
        <div className="kbs-space-acts">
          <SetButton onClick={() => openBotColumn(bot.id, 'space')}>
            {t('manage.openSpaceInSide')}
          </SetButton>
          {(home === null || wslDistro !== null) && !isWeb && (
            <SetButton variant="ghost" onClick={reveal}>
              {t('manage.showIn', { name: fileManagerName() })}
            </SetButton>
          )}
        </div>
      </PlainRow>
      <PlainRow
        lead={<Icon icon={ArrowDataTransferHorizontalIcon} size={16} />}
        name={t('manage.showWorkInProjects')}
        line={t('manage.showWorkInProjectsHint', { name: bot.name })}
      >
        <SettingSwitch
          label={t('manage.showWorkInProjects')}
          checked={botShowsWorkInProjects(bot)}
          onChange={(on) => void save({ showWorkInProjects: on })}
        />
      </PlainRow>
    </RowGroup>
  )
}

/** A private Bot pauses its outside entries; the pages that list them say so first. */
function PrivateNotice({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  if (!normalizeBotCollab(bot.collab).private) return null
  return (
    <Notice
      variant="warning"
      icon={<Icon icon={SquareLock01Icon} size={16} />}
      title={t('manage.privateActiveTitle')}
    >
      {t('manage.privateActiveDesc', { name: bot.name })}
    </Notice>
  )
}

/** Channels: chats bound to you, then the outside channels, each opening its own page. */
function ChannelsPage({
  bot,
  home,
  homeName,
  onOpen,
}: {
  bot: BotView
  home: string | null
  homeName: string
  onOpen: (key: string) => void
}) {
  const { t } = useTranslation('bots')
  const channels = useBotChannels(bot.id)
  const isPrivate = normalizeBotCollab(bot.collab).private
  return (
    <>
      <PrivateNotice bot={bot} />
      <HeldGrants bot={bot} page="channels" />
      <Section label={t('manage.you')}>
        <PlainRow
          lead={<Icon icon={BubbleChatIcon} size={16} />}
          name={t('manage.botPage')}
          line={t('manage.botPageHint')}
        >
          <Fact>{t('manage.alwaysOn')}</Fact>
        </PlainRow>
        <ChannelEntryRows bot={bot} homeName={homeName} part="private" onOpen={onOpen} />
      </Section>
      <section
        aria-label={t('manage.channels')}
        className="k-group kbs-dimmable"
        data-dimmed={isPrivate ? '' : undefined}
      >
        <GroupLabel
          group={{
            id: 'bot-channels',
            label: t('manage.channels'),
            badge: isPrivate ? <Pill>{t('manage.pausedByPrivate')}</Pill> : undefined,
          }}
        />
        {channels.length === 0 ? (
          <RowGroup>
            <div className="k-row">
              <EmptyRow
                title={t('manage.noChannels')}
                hint={t('manage.noChannelsHint', { name: bot.name })}
                action={
                  <SetButton onClick={() => openMarketplace({ tab: 'plugins', hostId: home })}>
                    {t('manage.browsePlugins')}
                  </SetButton>
                }
              />
            </div>
          </RowGroup>
        ) : (
          <ChannelEntryRows bot={bot} homeName={homeName} part="external" onOpen={onOpen} />
        )}
      </section>
    </>
  )
}

function WebhooksPage({
  bot,
  home,
  onOpen,
  onNew,
}: {
  bot: BotView
  home: string | null
  onOpen: (id: string) => void
  onNew: () => void
}) {
  const isPrivate = normalizeBotCollab(bot.collab).private
  return (
    <>
      <PrivateNotice bot={bot} />
      <HeldGrants bot={bot} page="webhooks" />
      <section className="k-group kbs-dimmable" data-dimmed={isPrivate ? '' : undefined}>
        <WebhookRows bot={bot} home={home} onOpen={onOpen} onNew={onNew} />
      </section>
    </>
  )
}

function RoutinesPage({
  bot,
  home,
  onOpen,
  onNew,
}: {
  bot: BotView
  home: string | null
  onOpen: (id: string) => void
  onNew: () => void
}) {
  const routines = useBotRoutines(bot.id, home)
  return <BotRoutineRows bot={bot} home={home} routines={routines} onOpen={onOpen} onNew={onNew} />
}

/** Other Bots: whether they may hand work over, or whether this Bot keeps to itself. */
function OtherBotsPage({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const save = useSave(bot.id)
  const botsById = useBotsStore((s) => s.byId)
  const home = useBotsStore((s) => s.homes[bot.id] ?? null)
  const homes = useBotsStore((s) => s.homes)
  const collab = normalizeBotCollab(bot.collab)
  const isPrivate = collab.private
  const others = Object.values(botsById)
    .filter((other) => other.id !== bot.id && (homes[other.id] ?? null) === home)
    .sort((a, b) => a.name.localeCompare(b.name))
  const exceptions = collab.exceptions.flatMap((id) => {
    const other = botsById[id]
    return other ? [other] : []
  })
  const addable = others.filter((other) => !collab.exceptions.includes(other.id))
  const pairs = handoffPairs(bot)
  const nameOf = (id: string) => botsById[id]?.name ?? t('collab.goneBot')
  const sample = others
    .slice(0, 2)
    .map((other) => other.name)
    .join(t('manage.listSep'))

  return (
    <>
      <RowGroup>
        <PlainRow
          name={t('collab.privateSwitch')}
          line={t('collab.privateHint', { name: bot.name })}
        >
          <SettingSwitch
            label={t('collab.privateSwitch')}
            checked={isPrivate}
            onChange={(on) => void save({ collab: { private: on } })}
          />
        </PlainRow>
        {isPrivate ? (
          <PlainRow
            name={t('collab.exceptions')}
            line={t('collab.exceptionsHint', { name: bot.name })}
          >
            <span className="kbm-chips">
              {exceptions.map((other) => (
                <span key={other.id} className="kbm-chip">
                  <BotAvatar avatar={other.avatar} name={other.name} botId={other.id} size={16} />
                  {other.name}
                  <button
                    type="button"
                    className="kbm-chip__x"
                    aria-label={t('collab.removeException', { name: other.name })}
                    onClick={() =>
                      void save({
                        collab: {
                          exceptions: collab.exceptions.filter((id) => id !== other.id),
                        },
                      })
                    }
                  >
                    <Icon icon={Cancel01Icon} size={11} />
                  </button>
                </span>
              ))}
              <Dropdown
                align="end"
                title={t('collab.addException')}
                items={
                  addable.length > 0
                    ? addable.map((other) => ({
                        label: other.name,
                        description: `@${other.handle}`,
                        logo: (
                          <BotAvatar
                            avatar={other.avatar}
                            name={other.name}
                            botId={other.id}
                            size={16}
                          />
                        ),
                        onSelect: () =>
                          void save({
                            collab: { exceptions: [...collab.exceptions, other.id] },
                          }),
                      }))
                    : [{ label: t('collab.noOtherBots'), disabled: true }]
                }
                trigger={({ open, toggle }) => (
                  <SetButton
                    variant="ghost"
                    icon={<Icon icon={Add01Icon} size={14} />}
                    aria-label={t('collab.addException')}
                    title={t('collab.addException')}
                    aria-haspopup="menu"
                    aria-expanded={open}
                    onClick={toggle}
                  />
                )}
              />
            </span>
          </PlainRow>
        ) : (
          <PlainRow
            name={t('collab.accept')}
            line={
              sample
                ? t('collab.acceptHint', { name: bot.name, bots: sample })
                : t('collab.acceptHintAny', { name: bot.name })
            }
          >
            <SettingSwitch
              label={t('collab.accept')}
              checked={collab.acceptHandoffs}
              onChange={(on) => void save({ collab: { acceptHandoffs: on } })}
            />
          </PlainRow>
        )}
      </RowGroup>

      {pairs.length > 0 && (
        <Section label={t('collab.recent')} count={pairs.length}>
          {pairs.map((pair) => {
            const other = pair.fromBotId === bot.id ? pair.toBotId : pair.fromBotId
            const known = botsById[other]
            return (
              <PlainRow
                key={pair.key}
                lead={
                  <BotAvatar
                    avatar={known?.avatar ?? { kind: 'monogram', text: '?', palette: 'slate' }}
                    name={nameOf(other)}
                    botId={other}
                    size={20}
                  />
                }
                name={t('collab.pair', {
                  from: nameOf(pair.fromBotId),
                  to: nameOf(pair.toBotId),
                })}
                line={[
                  t('collab.pairCount', { count: pair.count }),
                  t('collab.pairLast', {
                    when: mediumAgo(pair.last.createdAt),
                    title: pair.last.title,
                  }),
                  t(`collab.outcome.${pair.last.status}`),
                ].join(' · ')}
              />
            )
          })}
        </Section>
      )}
    </>
  )
}

// ---------- 4. Who can call it (Direct entries, Private/Collab, Channels, Webhooks, Routines) ----------

interface HandoffPair {
  key: string
  fromBotId: string
  toBotId: string
  count: number
  last: BotHandoffView
}

function handoffPairs(bot: BotView): HandoffPair[] {
  const pairs = new Map<string, HandoffPair>()
  for (const handoff of bot.handoffs ?? []) {
    const from = handoff.fromBotId
    if (from === null || (from !== bot.id && handoff.toBotId !== bot.id)) continue
    const key = `${from}>${handoff.toBotId}`
    const pair = pairs.get(key)
    if (!pair) {
      pairs.set(key, { key, fromBotId: from, toBotId: handoff.toBotId, count: 1, last: handoff })
      continue
    }
    pair.count += 1
    if (handoff.createdAt > pair.last.createdAt) pair.last = handoff
  }
  return [...pairs.values()].sort((a, b) => b.last.createdAt - a.last.createdAt)
}

// ---------- 5. Notifications ----------

const NOTIFY: (keyof BotNotify)[] = ['waiting', 'done', 'failed']

function NotificationsSection({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const save = useSave(bot.id)
  const notify = normalizeBotNotify(bot.notify)
  return (
    <RowGroup>
      {NOTIFY.map((kind) => (
        <PlainRow
          key={kind}
          name={t(`manage.notifyKinds.${kind}`)}
          line={t(`manage.notifyHints.${kind}`)}
        >
          <SettingSwitch
            label={t(`manage.notifyKinds.${kind}`)}
            checked={notify[kind]}
            onChange={(on) => void save({ notify: { [kind]: on } })}
          />
        </PlainRow>
      ))}
    </RowGroup>
  )
}

// ---------- 6. Optional limits ----------

const UNLIMITED = 'unlimited'
const CONCURRENT_CHOICES = [1, 2, 3, 4, 5, 6, 8, 10]
const DAILY_CHOICES = [10, 20, 50, 100, 200, 500]
const UNATTENDED_ROUND_CHOICES = [5, 10, 20, 50]

function withCurrent(choices: readonly number[], current: number | null): string[] {
  const all =
    current === null || choices.includes(current)
      ? choices
      : [...choices, current].sort((a, b) => a - b)
  return [UNLIMITED, ...all.map(String)]
}

function LimitsSection({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const save = useSave(bot.id)
  const concurrent = bot.limits?.maxConcurrent ?? DEFAULT_BOT_LIMITS.maxConcurrent
  const daily = bot.limits?.maxDaily ?? DEFAULT_BOT_LIMITS.maxDaily
  const timeLimit = bot.limits?.timeLimitMinutes ?? DEFAULT_BOT_LIMITS.timeLimitMinutes
  const unattendedRounds = bot.limits?.maxUnattendedRounds ?? DEFAULT_BOT_LIMITS.maxUnattendedRounds

  return (
    <RowGroup>
      <PlainRow name={t('manage.concurrent')} line={t('manage.concurrentHint')}>
        <SettingSelect
          label={t('manage.concurrent')}
          value={concurrent === null ? UNLIMITED : String(concurrent)}
          className="kbm-select"
          options={withCurrent(CONCURRENT_CHOICES, concurrent).map((n) => ({
            value: n,
            label:
              n === UNLIMITED
                ? t('manage.unlimited')
                : t('manage.concurrentValue', { count: Number(n) }),
          }))}
          onChange={(n) =>
            void save({ limits: { maxConcurrent: n === UNLIMITED ? null : Number(n) } })
          }
        />
      </PlainRow>
      <PlainRow name={t('manage.daily')} line={t('manage.dailyHint')}>
        <SettingSelect
          label={t('manage.daily')}
          value={daily === null ? UNLIMITED : String(daily)}
          className="kbm-select"
          options={withCurrent(DAILY_CHOICES, daily).map((n) => ({
            value: n,
            label:
              n === UNLIMITED
                ? t('manage.unlimited')
                : t('manage.dailyValue', { count: Number(n) }),
          }))}
          onChange={(n) => void save({ limits: { maxDaily: n === UNLIMITED ? null : Number(n) } })}
        />
      </PlainRow>
      <PlainRow name={t('manage.timeLimit')} line={t('manage.timeLimitHint')}>
        <SettingSelect
          label={t('manage.timeLimit')}
          value={timeLimit === null ? UNLIMITED : String(timeLimit)}
          className="kbm-select"
          options={[UNLIMITED, ...TIME_LIMITS.map(String)].map((n) => ({
            value: n,
            label:
              n === UNLIMITED ? t('manage.unlimited') : minutesLabel(Number(n) as TimeLimitMinutes),
          }))}
          onChange={(n) =>
            void save({
              limits: {
                timeLimitMinutes: n === UNLIMITED ? null : (Number(n) as TimeLimitMinutes),
              },
            })
          }
        />
      </PlainRow>
      <PlainRow name={t('manage.unattendedRounds')} line={t('manage.unattendedRoundsHint')}>
        <SettingSelect
          label={t('manage.unattendedRounds')}
          value={unattendedRounds === null ? UNLIMITED : String(unattendedRounds)}
          className="kbm-select"
          options={withCurrent(UNATTENDED_ROUND_CHOICES, unattendedRounds).map((n) => ({
            value: n,
            label:
              n === UNLIMITED
                ? t('manage.unlimited')
                : t('manage.unattendedRoundsValue', { count: Number(n) }),
          }))}
          onChange={(n) =>
            void save({
              limits: { maxUnattendedRounds: n === UNLIMITED ? null : Number(n) },
            })
          }
        />
      </PlainRow>
    </RowGroup>
  )
}

// ---------- 7. Computer (Home host & Move) ----------

function ComputerSection({
  bot,
  home,
  homeName,
  homePlatform,
}: {
  bot: BotView
  home: string | null
  homeName: string
  homePlatform: string
}) {
  const { t } = useTranslation('bots')
  const moveHome = useBotsStore((s) => s.moveHome)
  const updateBot = useBotsStore((s) => s.update)
  const targetsQuery = useBotTargetsSnapshot(home)
  const { targets } = targetsQuery
  const resolveTargetName = useResolveHostLabel(home)
  const target = targets.find((h) => h.hostId === null)
  const homes = useMemo(
    () =>
      targets
        .filter((h) => h.hostId !== null && hostReachable(h))
        .map((h) => ({ ...h, name: resolveTargetName(h.hostId, h.name) })),
    [targets, resolveTargetName],
  )
  const requestsById = useBotsStore((s) => s.requestsById)
  const routines = useBotRoutines(bot.id, home)
  const [moveTo, setMoveTo] = useState<BotHostTarget | null>(null)
  const [moving, setMoving] = useState(false)
  const [savingSyncMode, setSavingSyncMode] = useState(false)
  const moveToName = moveTo ? resolveTargetName(moveTo.hostId, moveTo.name) : ''
  const currentSyncMode = botSyncMode(bot)
  const webhookNames = (bot.webhooks ?? []).map((w) => t('delete.webhook', { name: w.name }))
  const bold = { b: <b /> }
  const moveStopItems = [
    ...(webhookNames.length > 0
      ? [
          <Trans
            key="webhooks"
            t={t}
            i18nKey="manage.moveLedgerWebhooks"
            count={webhookNames.length}
            values={{ names: webhookNames.join(t('delete.sep')), host: moveToName }}
            components={bold}
          />,
        ]
      : []),
    ...(routines.length > 0
      ? [
          routines.length === 1 ? (
            <Trans
              key="routine"
              t={t}
              i18nKey="manage.moveLedgerRoutine"
              values={{ name: routines[0]!.name, host: homeName }}
              components={bold}
            />
          ) : (
            <Trans
              key="routines"
              t={t}
              i18nKey="manage.moveLedgerRoutines"
              count={routines.length}
              values={{ host: homeName }}
              components={bold}
            />
          ),
        ]
      : []),
  ]

  const changeSyncMode = async (nextMode: BotSyncMode) => {
    if (savingSyncMode || nextMode === currentSyncMode) return
    setSavingSyncMode(true)
    try {
      await updateBot(bot.id, { syncMode: nextMode })
    } catch (error) {
      toast(formatBotHostError(error).message, undefined, { tone: 'warning' })
    } finally {
      setSavingSyncMode(false)
    }
  }

  const busyWork = Object.values(requestsById).some(
    (r) => r.botId === bot.id && !BOT_TERMINAL_STATUSES.has(r.status),
  )

  const move = async () => {
    const dest = moveTo
    const destName = moveToName
    if (!dest?.hostId || moving) return
    setMoveTo(null)
    setMoving(true)
    try {
      await moveHome(bot.id, dest.hostId)
      closeBotManage()
      openNewSession(null, null)
      toast(t('manage.movedToast', { name: bot.name, host: destName }), undefined, {
        tone: 'success',
      })
    } catch (error) {
      toast(formatBotHostError(error, bot.handle).message, undefined, { tone: 'warning' })
    } finally {
      setMoving(false)
    }
  }

  const targetsFailed = targets.length === 0 && targetsQuery.error !== null
  const homeLine = targetsFailed
    ? t('manage.targetsLoadFailed')
    : [
        t('manage.homeHolds'),
        ...(target?.online === false ? [t('manage.homeOffline')] : []),
        ...(busyWork ? [t('manage.moveHomeBusy')] : []),
      ].join(t('manage.sentenceSep'))
  const noMoveTitle =
    targetsQuery.loading && targets.length === 0 ? t('grants.loading') : t('manage.moveHomeNone')

  return (
    <>
      <RowGroup>
        <PlainRow
          lead={<HostIcon platform={homePlatform} className="size-4" />}
          name={homeName}
          line={homeLine}
        >
          {targetsFailed ? (
            <SetButton onClick={targetsQuery.retry}>{t('unavailable.retry')}</SetButton>
          ) : (
            <Dropdown
              align="end"
              title={t('manage.moveHomeChoose')}
              items={homes.map((h) => ({
                label: h.name,
                logo: <HostIcon platform={h.platform} className="size-4" />,
                onSelect: () => setMoveTo(h),
              }))}
              trigger={({ open, toggle }) => (
                <SetButton
                  aria-haspopup="menu"
                  aria-expanded={open}
                  disabled={busyWork || moving || homes.length === 0}
                  title={homes.length === 0 ? noMoveTitle : undefined}
                  iconRight={<Icon icon={ArrowDown01Icon} size={13} />}
                  onClick={toggle}
                >
                  {t('manage.moveHome')}
                </SetButton>
              )}
            />
          )}
        </PlainRow>
        <PlainRow
          name={t('syncMode.title')}
          line={
            currentSyncMode === 'replica' ? t('syncMode.replicaHint') : t('syncMode.singleHostHint')
          }
        >
          <span className="kbn-sync-menu">
            <SettingSelect<BotSyncMode>
              label={t('syncMode.title')}
              value={currentSyncMode}
              disabled={savingSyncMode}
              className="kbm-select"
              options={[
                {
                  value: 'single_host',
                  label: t('syncMode.singleHostShort'),
                  hint: t('syncMode.singleHostHint'),
                },
                {
                  value: 'replica',
                  label: t('syncMode.replicaShort'),
                  hint: t('syncMode.replicaHint'),
                },
              ]}
              onChange={(nextMode) => void changeSyncMode(nextMode)}
            />
          </span>
        </PlainRow>
      </RowGroup>
      <AlertDialog open={moveTo !== null} onOpenChange={(open) => !open && setMoveTo(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('manage.moveConfirmTitle', { name: bot.name, host: moveToName })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('manage.moveConfirmBody', { name: bot.name, host: moveToName })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <DialogLedger
            rows={[
              {
                label: t('manage.moveLedgerMove'),
                items: [t('manage.moveLedgerMoveItem')],
              },
              {
                label: t('manage.moveLedgerStops'),
                tone: 'gone',
                items: moveStopItems,
              },
              {
                label: t('delete.stays'),
                items: [
                  t('manage.moveLedgerChatsItem', { host: homeName }),
                  t('manage.moveLedgerStaysItem', { name: bot.name }),
                ],
              },
            ]}
          />
          <AlertDialogFooter>
            <AlertDialogCancel>{t('create.cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void move()}>
              {t('manage.moveConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

import { BotTemplateLifecycleRows } from './bot-template-lifecycle'

// ---------- 8. Pause, export or delete ----------

function LifecycleSection({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const setPaused = useBotsStore((s) => s.setPaused)
  const exportBot = useBotsStore((s) => s.exportBot)
  const [exporting, setExporting] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)

  const handleExport = async () => {
    if (exporting) return
    setExporting(true)
    try {
      const saved = await exportBot(bot.id)
      if (saved) toast(t('sidebar.menu.exportedToast', { name: bot.name }))
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setExporting(false)
    }
  }

  return (
    <>
      <RowGroup>
        <PlainRow
          name={
            bot.paused
              ? t('manage.resumeTitle', { name: bot.name })
              : t('manage.pauseTitle', { name: bot.name })
          }
          line={bot.paused ? t('manage.resumeHint') : t('manage.pauseHint')}
        >
          <SetButton
            onClick={() =>
              void setPaused(bot.id, !bot.paused).catch((error: unknown) =>
                toast(errorMessage(error), undefined, { tone: 'warning' }),
              )
            }
          >
            {bot.paused ? t('resume') : t('pause')}
          </SetButton>
        </PlainRow>
        <BotTemplateLifecycleRows bot={bot} />
        <PlainRow name={t('manage.exportTitle', { name: bot.name })} line={t('manage.exportHint')}>
          <SetButton
            icon={<Icon icon={Download04Icon} size={14} />}
            disabled={exporting}
            onClick={() => void handleExport()}
          >
            {t('manage.export')}
          </SetButton>
        </PlainRow>
        <PlainRow name={t('manage.deleteTitle', { name: bot.name })} line={t('manage.deleteHint')}>
          <DangerButton onClick={() => setDeleteOpen(true)}>{t('manage.delete')}</DangerButton>
        </PlainRow>
      </RowGroup>
      <DeleteBotDialog
        bot={bot}
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        onDeleted={() => {
          closeBotManage()
          openNewSession(null, null)
        }}
      />
    </>
  )
}
