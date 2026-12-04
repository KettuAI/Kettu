// A Bot's settings, shown in the main area in place of its chat: Profile, Grants, Entries and
// Advanced, each change applied as it is made.

import {
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { Add01Icon, ArrowLeft01Icon, Edit02Icon, LaptopIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  BOT_HANDLE_RE,
  BOT_NAME_CHARS,
  BOT_TERMINAL_STATUSES,
  DEFAULT_BOT_LIMITS,
  type BotAvatar as BotAvatarSpec,
  type BotChannelView,
  type BotChanges,
  type BotGrant,
  type BotGrantLevel,
  type BotHostTarget,
  type BotView,
} from '@shared/bots'
import { pluginText } from '@shared/plugins'
import { TIME_LIMITS, type TimeLimitMinutes } from '@shared/routines'
import { Icon, Popover } from '@renderer/components/affect/app-shell'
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
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { toast } from '@renderer/components/ui/toast'
import { openPlugin } from '@renderer/features/marketplace/plugin-hooks'
import { minutesLabel, scheduleWords } from '@renderer/features/routines/model'
import {
  DangerButton,
  SetButton,
  SettingSelect,
  SettingSwitch,
} from '@renderer/features/settings/controls'
import { EmptyRow, RowFrame, RowGroup, RowText } from '@renderer/features/settings/rows'
import { errorMessage } from '@renderer/lib/host'
import { storageBytes } from '@renderer/lib/format'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import { useBackLayersStore } from '@renderer/stores/back-layers'
import { countBotHistoricalSessions, useBotsStore } from '@renderer/stores/bots'
import { hostScope, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { useOverlayStore } from '@renderer/stores/overlays'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  closeBotManage,
  openBotManage,
  openMarketplace,
  openNewSession,
  openRoutine,
  type BotManagePage,
} from '@renderer/stores/view'
import { AgentModelPicker } from './agent-model-picker'
import { AvatarPicker, type PendingAvatarUpload } from './avatar-picker'
import { BotAvatar } from './bot-avatar'
import { formatBotCreator } from './bot-provenance'
import { BotSettingsStyles } from './bot-settings-styles'
import { mergeGrants, summaryOf, useBotTargets, useSshServers } from './bot-page-model'
import { AddGrantRow, GrantRow, GrantsCard } from './grant-rows'
import { RoleEditor } from './new-bot-page'
import { WebhookRows } from './webhook-entries'
import './bot-pages.css'

const PAGES: BotManagePage[] = ['profile', 'grants', 'entries', 'advanced']

function isEditable(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  return el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA'
}

/**
 * A Bot's settings in the main area, in its page's place under its top bar: back to the chat, the
 * Bot's identity edited in place, and Profile, Grants, Entries and Advanced as line tabs. Each
 * change is applied as it is made.
 */
export default function BotSettings({ botId, page }: { botId: string; page: BotManagePage }) {
  const { t } = useTranslation('bots')
  const bot = useBotsStore((s) => s.byId[botId])
  const home = useBotsStore((s) => s.homes[botId] ?? null)
  const homeName = useHomeName(botId)
  // The home host's computers, so grants name them and the add popover lists them.
  const targets = useBotTargets(home)

  // Esc goes back to the chat, unless a field is being typed in or a menu, popover or dialog is
  // open; a tooltip does not count.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isEditable(event.target)) return
      if (Object.keys(useOverlayStore.getState().dismissible).length > 0) return
      if (Object.keys(useBackLayersStore.getState().layers).length > 0) return
      event.preventDefault()
      closeBotManage()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  if (!bot) {
    return (
      <div className="kbs-scroll">
        <div className="kettu-settings__page kbm-missing">
          <p>{t('manage.missing')}</p>
        </div>
      </div>
    )
  }
  const grants = Array.isArray(bot.grants) ? bot.grants : []
  const titles: Record<BotManagePage, string> = {
    profile: t('manage.pages.profile'),
    grants: t('manage.pages.grants'),
    entries: t('manage.pages.entries'),
    advanced: t('manage.pages.advanced'),
  }
  return (
    <div className="kbs-scroll">
      <BotSettingsStyles />
      <div className="kettu-settings kbs">
        <div className="ui-as-page ui-sg ui-ss ui-sm ui-spf kettu-settings__body kbm">
          <button type="button" className="kbs-back" onClick={closeBotManage}>
            <Icon icon={ArrowLeft01Icon} size={15} />
            {t('manage.backToChat')}
          </button>
          <BotIdentity bot={bot} homeName={homeName} />
          <Tabs value={page} onValueChange={(next) => openBotManage(botId, next as BotManagePage)}>
            <div className="kbs-tabbar">
              <TabsList variant="line" aria-label={t('manage.title', { name: bot.name })}>
                {PAGES.map((id) => (
                  <TabsTrigger key={id} value={id}>
                    {titles[id]}
                    {id === 'grants' && grants.length > 0 && (
                      <span className="kbs-tabs__count">{grants.length}</span>
                    )}
                  </TabsTrigger>
                ))}
              </TabsList>
            </div>
            <TabsContent value={page} key={page}>
              {page === 'profile' && <ProfilePage bot={bot} />}
              {page === 'grants' && <GrantsPage bot={bot} home={home} targets={targets} />}
              {page === 'entries' && <EntriesPage bot={bot} home={home} />}
              {page === 'advanced' && <AdvancedPage bot={bot} home={home} homeName={homeName} />}
            </TabsContent>
          </Tabs>
        </div>
      </div>
    </div>
  )
}

/** Applies a change to the Bot, telling the user when it fails. */
function useSave(botId: string) {
  const update = useBotsStore((s) => s.update)
  return async (changes: BotChanges): Promise<boolean> => {
    try {
      await update(botId, changes)
      return true
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
      return false
    }
  }
}

function useHomeName(botId: string): string {
  const { t } = useTranslation('bots')
  const home = useBotsStore((s) => s.homes[botId] ?? null)
  const targets = useBotsStore((s) => ((s.targetsHome ?? null) === home ? s.targets : null))
  const local = targets?.find((h) => h.hostId === null)?.name
  return local ?? (home === null ? t('thisComputer') : '')
}

/** A page's one line under the tabs, in place of its own title. */
function Lede({ children }: { children: ReactNode }) {
  return <p className="ui-as-page-sub k-page-sub kbs-lede">{children}</p>
}

function Group({
  label,
  note,
  children,
}: {
  label: string
  note?: ReactNode
  children: ReactNode
}) {
  return (
    <section aria-label={label} className="k-group">
      <header className="ui-sg-head">
        <h2>{label}</h2>
        {note && <p>{note}</p>}
      </header>
      {children}
    </section>
  )
}

/**
 * The Bot's identity, as New Bot shows it, on every tab: the avatar, whose pencil opens the avatar
 * picker, the name large and the handle, each edited in place, and the computer it lives on.
 */
function BotIdentity({ bot, homeName }: { bot: BotView; homeName: string }) {
  const { t, i18n } = useTranslation('bots')
  const save = useSave(bot.id)
  const botsById = useBotsStore((s) => s.byId)
  const uploadAvatar = useBotsStore((s) => s.uploadAvatar)
  const [name, setName] = useState(bot.name)
  const [handle, setHandle] = useState(bot.handle)
  const [avatarOpen, setAvatarOpen] = useState(false)
  const [upload, setUpload] = useState<PendingAvatarUpload | null>(null)
  const provenance = formatBotCreator(bot, botsById, t, i18n.language)

  const saveName = () => {
    const next = name.trim()
    if (!next || next === bot.name) return setName(bot.name)
    void save({ name: next })
  }
  const saveHandle = () => {
    const next = handle.trim().toLowerCase()
    if (next === bot.handle) return
    if (!BOT_HANDLE_RE.test(next)) {
      toast(t('create.badHandle'), undefined, { tone: 'warning' })
      return setHandle(bot.handle)
    }
    void save({ handle: next }).then((ok) => {
      if (!ok) setHandle(bot.handle)
    })
  }
  const blurOnEnter = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur()
  }

  return (
    <div className="kbn kbs-ident">
      <div className="kbn-ident">
        <span className="ui-as-anchor">
          <button
            type="button"
            className="kbn-ident__avatar"
            aria-label={t('create.changeAvatar')}
            aria-haspopup="dialog"
            aria-expanded={avatarOpen}
            onClick={() => setAvatarOpen((o) => !o)}
          >
            <BotAvatar
              avatar={bot.avatar}
              name={bot.name}
              botId={bot.id}
              imageDataUrl={upload?.previewUrl ?? null}
              size={56}
            />
            <span className="kbn-ident__edit" aria-hidden>
              <Icon icon={Edit02Icon} size={11} />
            </span>
          </button>
          <Popover
            open={avatarOpen}
            onClose={() => setAvatarOpen(false)}
            className="ui-as-menu kbn-avatar-pop"
          >
            <div className="kbn-avatar-pop__body">
              <AvatarPicker
                value={bot.avatar}
                name={bot.name}
                botId={bot.id}
                pendingUpload={upload}
                onChange={(avatar: BotAvatarSpec) => {
                  if (avatar.kind !== 'image') void save({ avatar })
                }}
                onUploadReady={(ready) => {
                  setUpload(ready)
                  if (!ready) return
                  uploadAvatar(bot.id, ready.mimeType, ready.dataBase64).catch((error: unknown) =>
                    toast(errorMessage(error), undefined, { tone: 'warning' }),
                  )
                }}
              />
            </div>
          </Popover>
        </span>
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
            <label className="kbn-ident__handle">
              @
              <input
                value={handle}
                maxLength={32}
                spellCheck={false}
                autoComplete="off"
                aria-label={t('manage.handle')}
                onChange={(e) => setHandle(e.target.value.replace(/^@/, '').toLowerCase())}
                onBlur={saveHandle}
                onKeyDown={blurOnEnter}
              />
            </label>
            <span className="kbn-ident__dot" aria-hidden>
              ·
            </span>
            <span className="kbs-home">
              <Icon icon={LaptopIcon} size={14} />
              {t('create.livesOn', { host: homeName })}
            </span>
            {provenance && (
              <>
                <span className="kbn-ident__dot" aria-hidden>
                  ·
                </span>
                <span className="kbs-provenance" title={bot.createdBy?.request || provenance}>
                  {provenance}
                </span>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

// ---------- Profile ----------

function ProfilePage({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const save = useSave(bot.id)
  const currentRole = bot.roleMarkdown ?? ''
  const [role, setRole] = useState(currentRole)
  const saveRole = () => {
    if (role === currentRole) return
    void save({ roleMarkdown: role, description: summaryOf(role) })
  }
  return (
    <>
      <Lede>{t('manage.profileSub')}</Lede>
      <div className="k-groups">
        <Group label={t('create.role')}>
          <RoleEditor
            value={role}
            onChange={setRole}
            onBlur={saveRole}
            foot={[t('create.roleSummary'), t('manage.roleFoot')]}
          />
        </Group>
      </div>
    </>
  )
}

// ---------- Grants ----------

function GrantsPage({
  bot,
  home,
  targets,
}: {
  bot: BotView
  home: string | null
  targets: ReturnType<typeof useBotTargets>
}) {
  const { t } = useTranslation('bots')
  const save = useSave(bot.id)
  const servers = useSshServers(home)
  const grants = Array.isArray(bot.grants) ? bot.grants : []
  const setGrants = (nextGrants: BotGrant[]) => void save({ grants: nextGrants })
  const indexed = grants.map((grant, index) => ({ grant, index }))
  const places = indexed.filter(({ grant }) => grant.kind !== 'ssh')
  const ssh = indexed.filter(({ grant }) => grant.kind === 'ssh')
  const row = ({ grant, index }: { grant: BotGrant; index: number }) => (
    <GrantRow
      key={index}
      grant={grant}
      targets={targets}
      servers={servers}
      detail
      onChange={(next) => setGrants(grants.map((g, j) => (j === index ? next : g)))}
      onRemove={() => setGrants(grants.filter((_, j) => j !== index))}
    />
  )
  return (
    <>
      <Lede>{t('manage.grantsSub', { name: bot.name })}</Lede>
      <div className="k-groups">
        <Group label={t('manage.projectsAndComputers')}>
          <GrantsCard>
            {places.length === 0 && (
              <div className="k-row">
                <EmptyRow
                  title={t('manage.noGrants')}
                  hint={t('manage.noGrantsHint', { name: bot.name })}
                />
              </div>
            )}
            {places.map(row)}
            <AddGrantRow
              home={home}
              grants={grants}
              targets={targets}
              servers={servers}
              tabs={['projects']}
              label={t('grants.addProjects')}
              onAdd={(added) => setGrants(mergeGrants(grants, added))}
            />
          </GrantsCard>
        </Group>
        <Group label={t('manage.sshServers')} note={t('manage.sshNote', { name: bot.name })}>
          <GrantsCard>
            {ssh.length === 0 && (
              <div className="k-row">
                <EmptyRow title={t('manage.noSshGrants')} />
              </div>
            )}
            {ssh.map(row)}
            <AddGrantRow
              home={home}
              grants={grants}
              targets={targets}
              servers={servers}
              tabs={['ssh']}
              label={t('grants.addSsh')}
              onAdd={(added) => setGrants(mergeGrants(grants, added))}
            />
          </GrantsCard>
        </Group>
      </div>
    </>
  )
}

// ---------- Entries ----------

const CHANNEL_LEVELS = ['read', 'write', 'commands'] as const satisfies readonly BotGrantLevel[]
type ChannelLevel = (typeof CHANNEL_LEVELS)[number]

function EntriesPage({ bot, home }: { bot: BotView; home: string | null }) {
  const { t, i18n } = useTranslation('bots')
  const scope = home === null ? LOCAL_SCOPE : hostScope(home)
  const handoffOn = scope.useSettingsStore((s) => s.settings.bots.allowAgentHandoff)
  const routinesById = useRoutinesStore((s) => s.byId)
  const routines = useMemo(
    () => Object.values(routinesById).filter((r) => r.botId === bot.id),
    [routinesById, bot.id],
  )
  const channels = useBotsStore((s) => s.channels)
  const bindChannel = useBotsStore((s) => s.bindChannel)

  const bind = (channel: BotChannelView, binding: Parameters<typeof bindChannel>[2]) =>
    bindChannel(bot.id, channel.channelKey, binding).catch((error: unknown) =>
      toast(errorMessage(error), undefined, { tone: 'warning' }),
    )

  return (
    <>
      <Lede>{t('manage.entriesSub', { name: bot.name })}</Lede>
      <div className="k-groups">
        <Group label={t('manage.you')}>
          <RowGroup>
            <RowFrame
              text={<RowText name={t('manage.botPage')} description={t('manage.botPageHint')} />}
            >
              <span className="kbm-static">{t('manage.alwaysOn')}</span>
            </RowFrame>
            <RowFrame
              text={
                <RowText
                  name={t('manage.mention', { handle: bot.handle })}
                  description={t('manage.mentionHint')}
                />
              }
            >
              <span className="kbm-static">{t('manage.alwaysOn')}</span>
            </RowFrame>
            <RowFrame
              text={<RowText name={t('manage.handoff')} description={t('manage.handoffHint')} />}
            >
              <span className="kbm-static">{handoffOn ? t('manage.on') : t('manage.off')}</span>
            </RowFrame>
          </RowGroup>
        </Group>
        <Group label={t('manage.routines')}>
          <RowGroup>
            {routines.map((routine) => (
              <RowFrame
                key={routine.id}
                text={
                  <RowText
                    name={routine.name}
                    description={[
                      scheduleWords(routine.trigger.schedule),
                      routine.enabled ? t('manage.routineOn') : t('manage.routineOff'),
                    ].join(' · ')}
                  />
                }
              >
                <SetButton
                  onClick={() => {
                    closeBotManage()
                    openRoutine(routine.id)
                  }}
                >
                  {t('manage.routineEdit')}
                </SetButton>
              </RowFrame>
            ))}
            <div className="k-row kbg-add">
              <button
                type="button"
                className="kbg-add__row"
                onClick={() => {
                  closeBotManage()
                  openRoutine(null)
                }}
              >
                <Icon icon={Add01Icon} size={15} />
                {t('manage.routineAssign', { name: bot.name })}
              </button>
            </div>
          </RowGroup>
        </Group>
        <Group label={t('manage.webhooks')} note={t('manage.webhooksNote')}>
          <WebhookRows bot={bot} />
        </Group>
        <Group label={t('manage.channels')} note={t('manage.channelsNote')}>
          <RowGroup>
            {channels.length === 0 ? (
              <div className="k-row">
                <EmptyRow
                  title={t('manage.noChannels')}
                  hint={t('manage.noChannelsHint', { name: bot.name })}
                  action={
                    <SetButton
                      onClick={() => {
                        closeBotManage()
                        openMarketplace({ tab: 'plugins' })
                      }}
                    >
                      {t('manage.browsePlugins')}
                    </SetButton>
                  }
                />
              </div>
            ) : (
              channels.map((channel) => {
                const name = pluginText(channel.title, channel.pluginTitle, i18n.language)
                const binding = bot.channels?.[channel.channelKey]
                const needsSetup = channel.missingRequiredSettings.length > 0
                const state = needsSetup ? 'setup' : channel.state
                const level: ChannelLevel = binding?.maxLevel ?? 'read'
                return (
                  <RowFrame
                    key={channel.channelKey}
                    text={
                      <span className="kbm-channel">
                        {channel.pluginIcon && (
                          <img src={channel.pluginIcon} alt="" className="kbm-channel__icon" />
                        )}
                        <RowText name={name} description={t(`manage.channelState.${state}`)} />
                      </span>
                    }
                  >
                    {needsSetup ? (
                      <SetButton
                        onClick={() => {
                          closeBotManage()
                          openPlugin(channel.pluginId, 'plugins')
                        }}
                      >
                        {t('manage.channelSetup')}
                      </SetButton>
                    ) : (
                      <span className="kbm-pair">
                        <SettingSelect
                          label={t('manage.channelLevel', { name })}
                          value={level}
                          className="kbm-select"
                          options={CHANNEL_LEVELS.map((value) => ({
                            value,
                            label: t(`manage.channelMax.${value}`),
                          }))}
                          onChange={(maxLevel) => void bind(channel, { maxLevel })}
                        />
                        <SettingSwitch
                          label={t('manage.channelEnabled', { name })}
                          checked={binding?.enabled === true}
                          onChange={(enabled) => void bind(channel, { enabled })}
                        />
                      </span>
                    )}
                  </RowFrame>
                )
              })
            )}
          </RowGroup>
        </Group>
      </div>
    </>
  )
}

// ---------- Advanced ----------

const CONCURRENT_CHOICES = [1, 2, 3, 4, 5, 6, 8, 10]
const DAILY_CHOICES = [10, 20, 50, 100, 200, 500]

function withCurrent(choices: number[], current: number): number[] {
  return choices.includes(current) ? choices : [...choices, current].sort((a, b) => a - b)
}

function AdvancedPage({
  bot,
  home,
  homeName,
}: {
  bot: BotView
  home: string | null
  homeName: string
}) {
  const { t } = useTranslation('bots')
  const save = useSave(bot.id)
  const setPaused = useBotsStore((s) => s.setPaused)
  const listWorkspace = useBotsStore((s) => s.listWorkspace)
  const revealWorkspace = useBotsStore((s) => s.revealWorkspace)
  const removeBot = useBotsStore((s) => s.remove)
  const moveHome = useBotsStore((s) => s.moveHome)
  const refreshTargets = useBotsStore((s) => s.refreshTargets)
  const targets = useBotsStore((s) => s.targets)
  const target = targets.find((h) => h.hostId === null)
  const homes = useMemo(() => targets.filter((h) => h.hostId !== null && h.online), [targets])
  const requestsById = useBotsStore((s) => s.requestsById)
  const sessionsById = useSessionsStore((s) => s.byId)
  const [storage, setStorage] = useState<{ path: string; bytes: number } | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [keepSessions, setKeepSessions] = useState(true)
  const [deleting, setDeleting] = useState(false)
  const [moveTo, setMoveTo] = useState<BotHostTarget | null>(null)
  const [moving, setMoving] = useState(false)

  useEffect(() => {
    void refreshTargets(home)
  }, [home, refreshTargets])

  useEffect(() => {
    let live = true
    listWorkspace(bot.id)
      .then((list) => {
        if (live) setStorage({ path: list.displayPath, bytes: list.totalBytes })
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [bot.id, listWorkspace])

  const sessionCount = countBotHistoricalSessions(bot.id, sessionsById, requestsById)

  const remove = async () => {
    if (deleting) return
    setDeleting(true)
    try {
      await removeBot(bot.id, keepSessions)
      setDeleteOpen(false)
      closeBotManage()
      openNewSession(null, null)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setDeleting(false)
    }
  }

  const busyWork = Object.values(requestsById).some(
    (r) => r.botId === bot.id && !BOT_TERMINAL_STATUSES.has(r.status),
  )

  const move = async () => {
    if (!moveTo?.hostId || moving) return
    setMoving(true)
    try {
      await moveHome(bot.id, moveTo.hostId)
      setMoveTo(null)
      closeBotManage()
      openNewSession(null, null)
      toast(t('manage.movedToast', { name: bot.name, host: moveTo.name }), undefined, {
        tone: 'success',
      })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setMoving(false)
    }
  }

  const storagePath = storage?.path.split('/').filter(Boolean).join(' › ') ?? ''
  const localHome = home === null && !isWeb

  return (
    <>
      <Lede>{t('manage.advancedSub')}</Lede>
      <div className="k-groups">
        <Group label={t('manage.mainChat')}>
          <RowGroup>
            <RowFrame
              text={
                <RowText
                  name={t('manage.agentAndModel')}
                  description={t('manage.agentHint', { name: bot.name })}
                />
              }
            >
              <AgentModelPicker
                hostId={home}
                owner={bot.name}
                value={{ agentId: bot.agentId, model: bot.model, effort: bot.effort }}
                onChange={(next) => void save(next)}
                side="bottom"
                align="end"
                className="kbs-agent-field"
              />
            </RowFrame>
          </RowGroup>
        </Group>
        <Group label={t('manage.home')}>
          <RowGroup>
            <RowFrame
              text={
                <RowText
                  name={t('manage.livesOn')}
                  description={t('manage.homeState', {
                    host: home === null ? t('manage.thisOne', { host: homeName }) : homeName,
                    state: target?.online === false ? t('manage.offline') : t('manage.online'),
                  })}
                />
              }
            />
            <RowFrame
              text={
                <RowText
                  name={t('manage.storage')}
                  description={
                    storage
                      ? t('manage.storageLine', {
                          path: storagePath,
                          size: storageBytes(storage.bytes),
                        })
                      : undefined
                  }
                />
              }
            >
              {localHome && (
                <SetButton
                  onClick={() =>
                    void revealWorkspace(bot.id).catch((error: unknown) =>
                      toast(errorMessage(error), undefined, { tone: 'warning' }),
                    )
                  }
                >
                  {t('manage.showIn', { name: fileManagerName() })}
                </SetButton>
              )}
            </RowFrame>
            <RowFrame
              text={
                <RowText
                  name={t('manage.moveHome')}
                  description={busyWork ? t('manage.moveHomeBusy') : t('manage.moveHomeHint')}
                />
              }
            >
              <SettingSelect
                label={t('manage.moveHome')}
                value=""
                disabled={busyWork || homes.length === 0}
                options={[
                  { value: '', label: t('manage.moveHomeChoose') },
                  ...homes.map((h) => ({ value: h.hostId ?? '', label: h.name })),
                ]}
                onChange={(hostId) => setMoveTo(homes.find((h) => h.hostId === hostId) ?? null)}
              />
            </RowFrame>
          </RowGroup>
        </Group>
        <Group label={t('manage.limits')}>
          <RowGroup>
            <RowFrame
              text={
                <RowText name={t('manage.concurrent')} description={t('manage.concurrentHint')} />
              }
            >
              <SettingSelect
                label={t('manage.concurrent')}
                value={String(bot.limits?.maxConcurrent ?? DEFAULT_BOT_LIMITS.maxConcurrent)}
                options={withCurrent(
                  CONCURRENT_CHOICES,
                  bot.limits?.maxConcurrent ?? DEFAULT_BOT_LIMITS.maxConcurrent,
                ).map((n) => ({
                  value: String(n),
                  label: t('manage.concurrentValue', { count: n }),
                }))}
                onChange={(value) => void save({ limits: { maxConcurrent: Number(value) } })}
              />
            </RowFrame>
            <RowFrame
              text={<RowText name={t('manage.daily')} description={t('manage.dailyHint')} />}
            >
              <SettingSelect
                label={t('manage.daily')}
                value={String(bot.limits?.maxDaily ?? DEFAULT_BOT_LIMITS.maxDaily)}
                options={withCurrent(
                  DAILY_CHOICES,
                  bot.limits?.maxDaily ?? DEFAULT_BOT_LIMITS.maxDaily,
                ).map((n) => ({
                  value: String(n),
                  label: t('manage.dailyValue', { count: n }),
                }))}
                onChange={(value) => void save({ limits: { maxDaily: Number(value) } })}
              />
            </RowFrame>
            <RowFrame
              text={
                <RowText name={t('manage.timeLimit')} description={t('manage.timeLimitHint')} />
              }
            >
              <SettingSelect
                label={t('manage.timeLimit')}
                value={String(bot.limits?.timeLimitMinutes ?? DEFAULT_BOT_LIMITS.timeLimitMinutes)}
                options={TIME_LIMITS.map((n) => ({ value: String(n), label: minutesLabel(n) }))}
                onChange={(value) =>
                  void save({ limits: { timeLimitMinutes: Number(value) as TimeLimitMinutes } })
                }
              />
            </RowFrame>
          </RowGroup>
        </Group>
        <Group label={t('manage.other')}>
          <RowGroup>
            <RowFrame
              text={
                <RowText
                  name={
                    bot.paused
                      ? t('manage.resumeTitle', { name: bot.name })
                      : t('manage.pauseTitle', { name: bot.name })
                  }
                  description={bot.paused ? t('manage.resumeHint') : t('manage.pauseHint')}
                />
              }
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
            </RowFrame>
            <RowFrame
              text={
                <RowText
                  name={t('manage.deleteTitle', { name: bot.name })}
                  description={t('manage.deleteHint')}
                />
              }
            >
              <DangerButton onClick={() => setDeleteOpen(true)}>{t('manage.delete')}</DangerButton>
            </RowFrame>
          </RowGroup>
        </Group>
      </div>
      <AlertDialog open={moveTo !== null} onOpenChange={(open) => !open && setMoveTo(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('manage.moveConfirmTitle', { name: bot.name, host: moveTo?.name ?? '' })}
            </AlertDialogTitle>
            <AlertDialogDescription>{t('manage.moveConfirmBody')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('create.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              disabled={moving}
              onClick={(e) => {
                e.preventDefault()
                void move()
              }}
            >
              {t('manage.moveConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('deleteConfirmTitle', { name: bot.name })}</AlertDialogTitle>
            <AlertDialogDescription>{t('deleteConfirmBody')}</AlertDialogDescription>
          </AlertDialogHeader>
          {sessionCount > 0 && (
            <label className="flex items-start gap-2 text-small text-secondary">
              <Checkbox
                checked={keepSessions}
                onCheckedChange={(checked) => setKeepSessions(checked === true)}
              />
              <span>
                {t('keepSessionsLabel', { count: sessionCount })}
                <small className="block text-tertiary">{t('keepSessionsHint')}</small>
              </span>
            </label>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>{t('create.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleting}
              onClick={(e) => {
                e.preventDefault()
                void remove()
              }}
            >
              {t('deleteBot')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
