// A Bot's Manage dialog, in Settings' frame: Profile, Grants, Entries and Advanced, each change
// applied as it is made.

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog'
import {
  Add01Icon,
  Cancel01Icon,
  Key01Icon,
  MoreHorizontalIcon,
  Plug01Icon,
  Settings01Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  BOT_AVATAR_PRESETS,
  BOT_HANDLE_RE,
  BOT_NAME_CHARS,
  BOT_TERMINAL_STATUSES,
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
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Dialog, DialogPortal } from '@renderer/components/ui/dialog'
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
import { toast } from '@renderer/components/ui/toast'
import { openPlugin } from '@renderer/features/marketplace/plugin-hooks'
import { minutesLabel, scheduleWords } from '@renderer/features/routines/model'
import {
  DangerButton,
  SetButton,
  SetInput,
  SettingSelect,
  SettingSwitch,
} from '@renderer/features/settings/controls'
import { EmptyRow, PageHeader, RowFrame, RowGroup, RowText } from '@renderer/features/settings/rows'
import { errorMessage } from '@renderer/lib/host'
import { storageBytes } from '@renderer/lib/format'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { countBotHistoricalSessions, useBotsStore } from '@renderer/stores/bots'
import { hostScope, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  closeBotManage,
  openMarketplace,
  openNewSession,
  openRoutine,
  useViewStore,
  type BotManagePage,
} from '@renderer/stores/view'
import { AvatarPicker, type PendingAvatarUpload } from './avatar-picker'
import { BotAvatar } from './bot-avatar'
import { buildBotModelChoices, resolveBotModelChoice } from './bot-model-choices'
import { BotSettingsStyles } from './bot-settings-styles'
import {
  mergeGrants,
  summaryOf,
  useBotAgents,
  useBotTargets,
  useSshServers,
} from './bot-page-model'
import { AddGrantRow, GrantRow, GrantsCard } from './grant-rows'
import { RoleEditor } from './new-bot-page'
import { WebhookRows } from './webhook-entries'
import './bot-pages.css'

const PAGES: { id: BotManagePage; icon: typeof UserIcon }[] = [
  { id: 'profile', icon: UserIcon },
  { id: 'grants', icon: Key01Icon },
  { id: 'entries', icon: Plug01Icon },
  { id: 'advanced', icon: Settings01Icon },
]

function isEditable(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  return el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA'
}

export default function BotManageDialog() {
  const shown = useViewStore((s) => s.botManage)
  return (
    <Dialog
      open={shown !== null}
      trackHistory={false}
      onOpenChange={(next, details) => {
        if (next) return
        // Esc leaves a field being typed in alone.
        if (details.reason === 'escape-key' && isEditable(details.event.target)) {
          details.cancel()
          return
        }
        closeBotManage()
      }}
    >
      <DialogPortal>
        <DialogPrimitive.Backdrop
          data-overlay-layer=""
          className="kettu-settings-scrim app-region-no-drag"
        />
        <DialogPrimitive.Popup
          data-overlay-layer=""
          data-settings-dialog=""
          className="ui-as kettu-settings app-region-no-drag"
        >
          <BotSettingsStyles />
          {shown && <ManageContent botId={shown.botId} page={shown.page} />}
        </DialogPrimitive.Popup>
      </DialogPortal>
    </Dialog>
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
  const targets = useBotsStore((s) => s.targets)
  const local = targets.find((h) => h.hostId === null)?.name
  return local ?? (home === null ? t('thisComputer') : '')
}

function ManageContent({ botId, page }: { botId: string; page: BotManagePage }) {
  const { t } = useTranslation('bots')
  const bot = useBotsStore((s) => s.byId[botId])
  const home = useBotsStore((s) => s.homes[botId] ?? null)
  const homeName = useHomeName(botId)
  // The home host's computers, so grants name them and the add popover lists them.
  const targets = useBotTargets(home)

  if (!bot) {
    return (
      <div className="kettu-settings__page kbm-missing">
        <p>{t('manage.missing')}</p>
      </div>
    )
  }
  const titles: Record<BotManagePage, string> = {
    profile: t('manage.pages.profile'),
    grants: t('manage.pages.grants'),
    entries: t('manage.pages.entries'),
    advanced: t('manage.pages.advanced'),
  }
  return (
    <>
      <nav aria-label={t('manage.title', { name: bot.name })} className="kettu-settings__nav">
        <div className="kettu-settings__head kbm-head">
          <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={36} />
          <span className="kbm-head__text">
            <DialogPrimitive.Title className="kettu-settings__title kbm-head__title">
              {bot.name}
            </DialogPrimitive.Title>
            <span className="kbm-head__sub">
              {t('manage.sub', { handle: bot.handle, host: homeName })}
            </span>
          </span>
        </div>
        <div className="kettu-settings__list">
          <div className="kettu-settings__group">
            {PAGES.map(({ id, icon }) => (
              <button
                key={id}
                type="button"
                aria-current={id === page ? 'page' : undefined}
                className="ui-as-side__item"
                onClick={() => useViewStore.setState({ botManage: { botId, page: id } })}
              >
                <Icon icon={icon} size={15} />
                <span className="ui-as-side__text">{titles[id]}</span>
                {id === 'grants' && bot.grants.length > 0 && (
                  <span className="ui-as-side__count">{bot.grants.length}</span>
                )}
              </button>
            ))}
          </div>
        </div>
      </nav>
      <div className="kettu-settings__page">
        <button
          type="button"
          className="ui-as-icon-btn kettu-settings__close"
          aria-label={t('manage.close')}
          onClick={closeBotManage}
        >
          <Icon icon={Cancel01Icon} size={16} />
        </button>
        <div key={page} className="ui-as-page ui-sg ui-ss ui-sm ui-spf kettu-settings__body kbm">
          <section aria-label={titles[page]}>
            {page === 'profile' && <ProfilePage bot={bot} title={titles.profile} />}
            {page === 'grants' && (
              <GrantsPage bot={bot} home={home} targets={targets} title={titles.grants} />
            )}
            {page === 'entries' && <EntriesPage bot={bot} home={home} title={titles.entries} />}
            {page === 'advanced' && (
              <AdvancedPage bot={bot} home={home} homeName={homeName} title={titles.advanced} />
            )}
          </section>
        </div>
      </div>
    </>
  )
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

// ---------- Profile ----------

function ProfilePage({ bot, title }: { bot: BotView; title: string }) {
  const { t } = useTranslation('bots')
  const save = useSave(bot.id)
  const uploadAvatar = useBotsStore((s) => s.uploadAvatar)
  const [name, setName] = useState(bot.name)
  const [handle, setHandle] = useState(bot.handle)
  const [role, setRole] = useState(bot.roleMarkdown)
  const [moreOpen, setMoreOpen] = useState(false)
  const [upload, setUpload] = useState<PendingAvatarUpload | null>(null)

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
  const saveRole = () => {
    if (role === bot.roleMarkdown) return
    void save({ roleMarkdown: role, description: summaryOf(role) })
  }
  const pickAvatar = (avatar: BotAvatarSpec) => {
    if (avatar.kind === 'image') return
    void save({ avatar })
  }

  return (
    <>
      <PageHeader title={title}>{t('manage.profileSub')}</PageHeader>
      <div className="k-groups">
        <Group label={t('manage.identity')}>
          <RowGroup>
            <RowFrame text={<RowText name={t('manage.avatar')} />}>
              <span className="kbm-avatars">
                {BOT_AVATAR_PRESETS.map((preset) => {
                  const palette = bot.avatar.kind === 'image' ? 'fox' : bot.avatar.palette
                  const on = bot.avatar.kind === 'preset' && bot.avatar.preset === preset
                  return (
                    <button
                      key={preset}
                      type="button"
                      className="kbm-avatar"
                      aria-pressed={on}
                      title={t(`avatar.presets.${preset}`)}
                      aria-label={t(`avatar.presets.${preset}`)}
                      onClick={() => pickAvatar({ kind: 'preset', preset, palette })}
                    >
                      <BotAvatar
                        avatar={{ kind: 'preset', preset, palette }}
                        name={bot.name}
                        size={28}
                      />
                    </button>
                  )
                })}
                <span className="ui-as-anchor">
                  <button
                    type="button"
                    className="kbm-avatar kbm-avatar--more"
                    aria-label={t('manage.moreAvatars')}
                    aria-haspopup="dialog"
                    aria-expanded={moreOpen}
                    aria-pressed={bot.avatar.kind !== 'preset'}
                    onClick={() => setMoreOpen((o) => !o)}
                  >
                    {bot.avatar.kind === 'preset' ? (
                      <Icon icon={MoreHorizontalIcon} size={16} />
                    ) : (
                      <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={28} />
                    )}
                  </button>
                  <Popover
                    open={moreOpen}
                    onClose={() => setMoreOpen(false)}
                    align="end"
                    className="ui-as-menu kbn-avatar-pop"
                  >
                    <div className="kbn-avatar-pop__body">
                      <AvatarPicker
                        value={bot.avatar}
                        name={bot.name}
                        botId={bot.id}
                        pendingUpload={upload}
                        onChange={pickAvatar}
                        onUploadReady={(ready) => {
                          setUpload(ready)
                          if (!ready) return
                          uploadAvatar(bot.id, ready.mimeType, ready.dataBase64).catch(
                            (error: unknown) =>
                              toast(errorMessage(error), undefined, { tone: 'warning' }),
                          )
                        }}
                      />
                    </div>
                  </Popover>
                </span>
              </span>
            </RowFrame>
            <RowFrame text={<RowText name={t('manage.name')} />}>
              <SetInput
                className="kbm-input"
                value={name}
                maxLength={BOT_NAME_CHARS}
                aria-label={t('manage.name')}
                onChange={(e) => setName(e.target.value)}
                onBlur={saveName}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur()
                }}
              />
            </RowFrame>
            <RowFrame
              text={<RowText name={t('manage.handle')} description={t('manage.handleHint')} />}
            >
              <SetInput
                className="kbm-input kbm-input--mono"
                value={`@${handle}`}
                maxLength={33}
                aria-label={t('manage.handle')}
                onChange={(e) => setHandle(e.target.value.replace(/^@/, '').toLowerCase())}
                onBlur={saveHandle}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur()
                }}
              />
            </RowFrame>
          </RowGroup>
        </Group>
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
  title,
}: {
  bot: BotView
  home: string | null
  targets: ReturnType<typeof useBotTargets>
  title: string
}) {
  const { t } = useTranslation('bots')
  const save = useSave(bot.id)
  const servers = useSshServers(home)
  const setGrants = (grants: BotGrant[]) => void save({ grants })
  const indexed = bot.grants.map((grant, index) => ({ grant, index }))
  const places = indexed.filter(({ grant }) => grant.kind !== 'ssh')
  const ssh = indexed.filter(({ grant }) => grant.kind === 'ssh')
  const row = ({ grant, index }: { grant: BotGrant; index: number }) => (
    <GrantRow
      key={index}
      grant={grant}
      targets={targets}
      servers={servers}
      detail
      onChange={(next) => setGrants(bot.grants.map((g, j) => (j === index ? next : g)))}
      onRemove={() => setGrants(bot.grants.filter((_, j) => j !== index))}
    />
  )
  return (
    <>
      <PageHeader title={title}>{t('manage.grantsSub', { name: bot.name })}</PageHeader>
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
              grants={bot.grants}
              targets={targets}
              servers={servers}
              tabs={['projects']}
              label={t('grants.addProjects')}
              onAdd={(added) => setGrants(mergeGrants(bot.grants, added))}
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
              grants={bot.grants}
              targets={targets}
              servers={servers}
              tabs={['ssh']}
              label={t('grants.addSsh')}
              onAdd={(added) => setGrants(mergeGrants(bot.grants, added))}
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

function EntriesPage({ bot, home, title }: { bot: BotView; home: string | null; title: string }) {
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
      <PageHeader title={title}>{t('manage.entriesSub', { name: bot.name })}</PageHeader>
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
  title,
}: {
  bot: BotView
  home: string | null
  homeName: string
  title: string
}) {
  const { t } = useTranslation('bots')
  const save = useSave(bot.id)
  const agents = useBotAgents(home)
  const options = useAgentOptionsStore((s) => optionsOn(s, home)[bot.agentId])
  const setPaused = useBotsStore((s) => s.setPaused)
  const listWorkspace = useBotsStore((s) => s.listWorkspace)
  const revealWorkspace = useBotsStore((s) => s.revealWorkspace)
  const removeBot = useBotsStore((s) => s.remove)
  const moveHome = useBotsStore((s) => s.moveHome)
  const refreshTargets = useBotsStore((s) => s.refreshTargets)
  const target = useBotsStore((s) => s.targets.find((h) => h.hostId === null))
  const requestsById = useBotsStore((s) => s.requestsById)
  const sessionsById = useSessionsStore((s) => s.byId)
  const [storage, setStorage] = useState<{ path: string; bytes: number } | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [keepSessions, setKeepSessions] = useState(true)
  const [deleting, setDeleting] = useState(false)
  const [homes, setHomes] = useState<BotHostTarget[]>([])
  const [moveTo, setMoveTo] = useState<BotHostTarget | null>(null)
  const [moving, setMoving] = useState(false)

  useEffect(() => {
    let live = true
    void refreshTargets(home).then((list) => {
      if (live) setHomes(list.filter((h) => h.hostId !== null && h.online))
    })
    return () => {
      live = false
    }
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

  const modelChoices = useMemo(() => buildBotModelChoices(options), [options])
  const model = resolveBotModelChoice(options, modelChoices, bot.model ?? '')
  const levelOption =
    (bot.model ? options?.levels[bot.model] : undefined) ??
    options?.config.find((o) => o.category === 'thought_level' && o.type === 'select')
  const efforts = (levelOption?.choices ?? []).map((c) => ({ value: c.value, label: c.name }))
  const sessionCount = countBotHistoricalSessions(bot.id, sessionsById, requestsById)
  const agentChoices = agents.some((a) => a.id === bot.agentId)
    ? agents
    : [...agents, { id: bot.agentId, name: bot.agentId } as (typeof agents)[number]]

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
      <PageHeader title={title}>{t('manage.advancedSub')}</PageHeader>
      <div className="k-groups">
        <Group label={t('manage.mainChat')}>
          <RowGroup>
            <RowFrame
              text={
                <RowText
                  name={t('manage.agent')}
                  description={t('manage.agentHint', { name: bot.name })}
                />
              }
            >
              <SettingSelect
                label={t('manage.agent')}
                value={bot.agentId}
                options={agentChoices.map((a) => ({
                  value: a.id,
                  label: a.name,
                  icon: <AgentMark agent={a.id} size={14} hostId={home} />,
                }))}
                onChange={(agentId) => void save({ agentId })}
              />
            </RowFrame>
            {modelChoices.length > 0 && (
              <RowFrame text={<RowText name={t('manage.model')} />}>
                <SettingSelect
                  label={t('manage.model')}
                  value={model?.value ?? ''}
                  options={[
                    { value: '', label: t('manage.defaultModel') },
                    ...modelChoices.map((c) => ({ value: c.value, label: c.name })),
                  ]}
                  onChange={(value) => void save({ model: value || null, effort: null })}
                />
              </RowFrame>
            )}
            {efforts.length > 0 && (
              <RowFrame text={<RowText name={t('manage.effort')} />}>
                <SettingSelect
                  label={t('manage.effort')}
                  value={bot.effort ?? ''}
                  options={[{ value: '', label: t('manage.defaultEffort') }, ...efforts]}
                  onChange={(value) => void save({ effort: value || null })}
                />
              </RowFrame>
            )}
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
                value={String(bot.limits.maxConcurrent)}
                options={withCurrent(CONCURRENT_CHOICES, bot.limits.maxConcurrent).map((n) => ({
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
                value={String(bot.limits.maxDaily)}
                options={withCurrent(DAILY_CHOICES, bot.limits.maxDaily).map((n) => ({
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
                value={String(bot.limits.timeLimitMinutes)}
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
