// A Bot's settings, shown in the main area in place of its chat: Role, Resources, Collaboration,
// Entries and Advanced, each change applied as it is made.

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import {
  Add01Icon,
  ArrowLeft01Icon,
  BubbleChatIcon,
  Cancel01Icon,
  Clock01Icon,
  Edit02Icon,
  FolderOpenIcon,
  LaptopIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ExtraProps } from 'streamdown'
import {
  BOT_HANDLE_RE,
  BOT_NAME_CHARS,
  BOT_TERMINAL_STATUSES,
  DEFAULT_BOT_CHAT_LEVEL,
  DEFAULT_BOT_LIMITS,
  normalizeBotCollab,
  normalizeBotNotify,
  type BotAvatar as BotAvatarSpec,
  type BotChanges,
  type BotGrant,
  type BotGrantLevel,
  type BotHandoffView,
  type BotHostTarget,
  type BotNotify,
  type BotView,
} from '@shared/bots'
import { TIME_LIMITS, type TimeLimitMinutes } from '@shared/routines'
import { Dropdown, Icon, Popover } from '@renderer/components/affect/app-shell'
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { toast } from '@renderer/components/ui/toast'
import { minutesLabel, scheduleWords } from '@renderer/features/routines/model'
import { Markdown } from '@renderer/features/session/markdown'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { DangerButton, Pill, SetButton, SettingSwitch } from '@renderer/features/settings/controls'
import { EmptyRow, GroupLabel, GroupNote, RowGroup } from '@renderer/features/settings/rows'
import { errorMessage } from '@renderer/lib/host'
import { mediumAgo, storageBytes } from '@renderer/lib/format'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import { useBackLayersStore } from '@renderer/stores/back-layers'
import { useBotsStore } from '@renderer/stores/bots'
import { useOverlayStore } from '@renderer/stores/overlays'
import { useRoutinesStore } from '@renderer/stores/routines'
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
import { DeleteBotDialog } from './delete-bot-dialog'
import {
  mergeGrants,
  summaryOf,
  useBotChannels,
  useBotTargets,
  useSshServers,
} from './bot-page-model'
import { ChannelEntryPage, ChannelEntryRows, Fact, PlainRow, Section } from './channel-entries'
import { isPrivateEntry, usesChannel } from './channel-view'
import { AddGrantRow, GrantRow, GrantsCard, LevelMenu } from './grant-rows'
import { RoleEditor } from './new-bot-page'
import {
  NewWebhookPage,
  WebhookPage,
  WebhookRows,
  WebhookSecretDialog,
  type MadeSecret,
} from './webhook-entries'
import './bot-pages.css'

const PAGES: BotManagePage[] = ['role', 'resources', 'collab', 'entries', 'advanced']

function isEditable(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  return el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA'
}

/**
 * A Bot's settings in the main area, in its page's place under its top bar: back to the chat, the
 * Bot's identity edited in place, and Role, Resources, Collaboration, Entries and Advanced as line
 * tabs. Each change is applied as it is made.
 */
export default function BotSettings({ botId, page }: { botId: string; page: BotManagePage }) {
  const { t } = useTranslation('bots')
  const bot = useBotsStore((s) => s.byId[botId])
  const home = useBotsStore((s) => s.homes[botId] ?? null)
  const homeName = useHomeName(botId)
  // The home host's computers, so grants name them and the add popover lists them.
  const targets = useBotTargets(home)
  const entryCount = useEntryCount(bot)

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
  const counts: Partial<Record<BotManagePage, number>> = {
    resources: grants.length,
    entries: entryCount,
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
                    {t(`manage.pages.${id}`)}
                    {(counts[id] ?? 0) > 0 && <span className="kbs-tabs__count">{counts[id]}</span>}
                  </TabsTrigger>
                ))}
              </TabsList>
            </div>
            <TabsContent value={page} key={page}>
              {page === 'role' && <RolePage bot={bot} />}
              {page === 'resources' && <ResourcesPage bot={bot} home={home} targets={targets} />}
              {page === 'collab' && <CollabPage bot={bot} />}
              {page === 'entries' && <EntriesPage bot={bot} homeName={homeName} />}
              {page === 'advanced' && <AdvancedPage bot={bot} home={home} homeName={homeName} />}
            </TabsContent>
          </Tabs>
        </div>
      </div>
    </div>
  )
}

const CHAT_LEVELS: readonly BotGrantLevel[] = ['read', 'write', 'commands', 'full']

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

/** The Routines that name a Bot. */
function useBotRoutines(botId: string | undefined) {
  const routinesById = useRoutinesStore((s) => s.byId)
  return useMemo(
    () => Object.values(routinesById).filter((r) => r.botId === botId),
    [routinesById, botId],
  )
}

/** What Entries counts on its tab: outside channels, webhooks and Routines, not the owner's own. */
function useEntryCount(bot: BotView | undefined): number {
  const channels = useBotChannels(bot?.id ?? '')
  const routines = useBotRoutines(bot?.id)
  if (!bot) return 0
  const outside = channels.filter(
    (channel) => usesChannel(bot, channel) && !isPrivateEntry(bot, channel),
  ).length
  return outside + (bot.webhooks?.length ?? 0) + routines.length
}

/** A page's one line under the tabs, in place of its own title. */
function Lede({ children }: { children: ReactNode }) {
  return <p className="ui-as-page-sub k-page-sub kbs-lede">{children}</p>
}

/** How much the Bot is doing now, as its header says it. */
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

/**
 * The Bot's identity, as New Bot shows it, on every tab: the avatar, whose pencil opens the avatar
 * picker, the name large and the handle, each edited in place, the computer it lives on and how
 * much it is doing.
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
  const dot = (
    <span className="kbn-ident__dot" aria-hidden>
      ·
    </span>
  )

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
            {dot}
            <span className="kbs-home">
              <Icon icon={LaptopIcon} size={14} />
              {t('create.livesOn', { host: homeName })}
            </span>
            {dot}
            <BotState bot={bot} />
            {provenance && (
              <span className="kbs-provenance-part">
                {dot}
                <span className="kbs-provenance" title={bot.createdBy?.request || provenance}>
                  {provenance}
                </span>
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

// ---------- Role ----------

const DELIVERY_HEADING = /交付|deliver/i

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return ''
}

/** A heading of the role; the one about delivery is marked, since delivery follows it. */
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

function RolePage({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const save = useSave(bot.id)
  const currentRole = bot.roleMarkdown ?? ''
  const [editing, setEditing] = useState(false)
  const [role, setRole] = useState(currentRole)
  const saveRole = () => {
    if (role === currentRole) return
    void save({ roleMarkdown: role, description: summaryOf(role) })
  }
  const lines = currentRole.trim() ? currentRole.trim().split('\n').length : 0
  const facts = [
    ...(bot.roleChangedAt ? [t('manage.roleChanged', { when: mediumAgo(bot.roleChangedAt) })] : []),
    t('manage.roleLines', { count: lines }),
  ].join(' · ')
  return (
    <>
      <Lede>{t('manage.roleSub', { name: bot.name })}</Lede>
      <div className="k-groups">
        <section aria-label="ROLE.md" className="k-group">
          <GroupLabel
            group={{
              id: 'role',
              label: 'ROLE.md',
              description: facts,
              actions: editing ? (
                <SetButton
                  variant="primary"
                  onClick={() => {
                    saveRole()
                    setEditing(false)
                  }}
                >
                  {t('manage.roleDone')}
                </SetButton>
              ) : (
                <SetButton
                  icon={<Icon icon={Edit02Icon} size={14} />}
                  onClick={() => {
                    setRole(currentRole)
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
              onBlur={saveRole}
              foot={[t('create.roleSummary'), t('manage.roleMarkdown')]}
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
      </div>
    </>
  )
}

// ---------- Resources ----------

function ResourcesPage({
  bot,
  home,
  targets,
}: {
  bot: BotView
  home: string | null
  targets: BotHostTarget[]
}) {
  const { t } = useTranslation('bots')
  const save = useSave(bot.id)
  const servers = useSshServers(home)
  const listWorkspace = useBotsStore((s) => s.listWorkspace)
  const revealWorkspace = useBotsStore((s) => s.revealWorkspace)
  const [bytes, setBytes] = useState<number | null>(null)
  const grants = Array.isArray(bot.grants) ? bot.grants : []
  const setGrants = (nextGrants: BotGrant[]) => void save({ grants: nextGrants })
  const indexed = grants.map((grant, index) => ({ grant, index }))
  const places = indexed.filter(({ grant }) => grant.kind !== 'ssh')
  const ssh = indexed.filter(({ grant }) => grant.kind === 'ssh')

  useEffect(() => {
    let live = true
    listWorkspace(bot.id)
      .then((list) => {
        if (live) setBytes(list.totalBytes)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [bot.id, listWorkspace])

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
  const add = (tabs: ('projects' | 'ssh')[], label: string) => (
    <AddGrantRow
      home={home}
      grants={grants}
      targets={targets}
      servers={servers}
      tabs={tabs}
      label={label}
      onAdd={(added) => setGrants(mergeGrants(grants, added))}
    />
  )
  return (
    <>
      <Lede>{t('manage.resourcesSub', { name: bot.name })}</Lede>
      <div className="k-groups">
        <Section label={t('manage.space')} description={t('manage.spaceNote')}>
          <PlainRow
            lead={<Icon icon={FolderOpenIcon} size={16} />}
            name={t('manage.spaceName', { name: bot.name })}
            line={[t('manage.spaceHolds'), ...(bytes === null ? [] : [storageBytes(bytes)])].join(
              ' · ',
            )}
          >
            {home === null && !isWeb && (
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
          </PlainRow>
        </Section>
        <Section label={t('manage.projectsAndComputers')} count={places.length || undefined}>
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
            {add(['projects', 'ssh'], t('grants.addProjects'))}
          </GrantsCard>
        </Section>
        <Section
          label={t('manage.sshServers')}
          count={ssh.length || undefined}
          description={t('manage.sshNote', { name: bot.name })}
        >
          <GrantsCard>
            {ssh.length === 0 && (
              <div className="k-row">
                <EmptyRow title={t('manage.noSshGrants')} />
              </div>
            )}
            {ssh.map(row)}
            {add(['ssh', 'projects'], t('grants.addSsh'))}
          </GrantsCard>
        </Section>
      </div>
    </>
  )
}

// ---------- Collaboration ----------

/** One pair of Bots that handed each other work, newest job first. */
interface HandoffPair {
  key: string
  fromBotId: string
  toBotId: string
  count: number
  last: BotHandoffView
}

/** The Bots that handed `bot` work, or that it handed work to, as pairs, the latest first. */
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

/**
 * Who else works with the Bot: whether other Bots may hand it work, whether it is private and
 * which Bots are its exceptions, and the Bots it recently worked with.
 */
function CollabPage({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const save = useSave(bot.id)
  const botsById = useBotsStore((s) => s.byId)
  const home = useBotsStore((s) => s.homes[bot.id] ?? null)
  const homes = useBotsStore((s) => s.homes)
  const collab = normalizeBotCollab(bot.collab)
  // Only Bots on the same computer can hand it work.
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
    <div className="k-groups" data-bot-collab="">
      {!collab.private && (
        <Section label={t('collab.fromOthers', { name: bot.name })} foot={t('collab.outsideFoot')}>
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
        </Section>
      )}
      <Section
        label={t('collab.private')}
        foot={collab.private ? t('collab.privateFoot', { name: bot.name }) : undefined}
      >
        <PlainRow
          name={t('collab.privateSwitch')}
          line={t('collab.privateHint', { name: bot.name })}
        >
          <SettingSwitch
            label={t('collab.privateSwitch')}
            checked={collab.private}
            onChange={(on) => void save({ collab: { private: on } })}
          />
        </PlainRow>
        {collab.private && (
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
                          void save({ collab: { exceptions: [...collab.exceptions, other.id] } }),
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
        )}
      </Section>
      <Section label={t('collab.recent')}>
        {pairs.length === 0 ? (
          <div className="k-row">
            <EmptyRow title={t('collab.noRecent')} hint={t('collab.noRecentHint')} />
          </div>
        ) : (
          pairs.map((pair) => {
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
                name={t('collab.pair', { from: nameOf(pair.fromBotId), to: nameOf(pair.toBotId) })}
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
          })
        )}
      </Section>
    </div>
  )
}

// ---------- Entries ----------

type EntryView =
  | { kind: 'list' }
  | { kind: 'channel'; key: string }
  | { kind: 'hook'; id: string }
  | { kind: 'new-hook' }

function EntriesPage({ bot, homeName }: { bot: BotView; homeName: string }) {
  const { t } = useTranslation('bots')
  const routines = useBotRoutines(bot.id)
  const channels = useBotChannels(bot.id)
  const [view, setView] = useState<EntryView>({ kind: 'list' })
  const [made, setMade] = useState<MadeSecret | null>(null)
  const back = useCallback(() => setView({ kind: 'list' }), [])
  const openChannel = useCallback((key: string) => setView({ kind: 'channel', key }), [])
  const outside = channels.filter(
    (channel) => usesChannel(bot, channel) && !isPrivateEntry(bot, channel),
  ).length
  const hooks = bot.webhooks ?? []

  const secret = <WebhookSecretDialog made={made} onClose={() => setMade(null)} />
  if (view.kind === 'channel') {
    return <ChannelEntryPage bot={bot} channelKey={view.key} homeName={homeName} onBack={back} />
  }
  if (view.kind === 'hook') {
    return (
      <>
        <WebhookPage
          bot={bot}
          hookId={view.id}
          homeName={homeName}
          onBack={back}
          onSecret={setMade}
        />
        {secret}
      </>
    )
  }
  if (view.kind === 'new-hook') {
    return (
      <NewWebhookPage
        bot={bot}
        homeName={homeName}
        onBack={back}
        onCreated={(next) => {
          setView({ kind: 'list' })
          setMade(next)
        }}
      />
    )
  }
  return (
    <>
      <Lede>{t('manage.entriesSub')}</Lede>
      <div className="k-groups">
        <Section label={t('manage.you')}>
          <PlainRow
            lead={<Icon icon={BubbleChatIcon} size={16} />}
            name={t('manage.botPage')}
            line={t('manage.botPageHint')}
          >
            <Fact>{t('manage.alwaysOn')}</Fact>
          </PlainRow>
          <ChannelEntryRows bot={bot} homeName={homeName} part="private" onOpen={openChannel} />
        </Section>
        <section aria-label={t('manage.channels')} className="k-group">
          <SectionHead label={t('manage.channels')} count={outside} />
          {channels.length === 0 ? (
            <RowGroup>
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
            </RowGroup>
          ) : (
            <ChannelEntryRows bot={bot} homeName={homeName} part="external" onOpen={openChannel} />
          )}
          <p className="ui-sg-hint">{t('manage.channelsNote')}</p>
        </section>
        <section aria-label={t('manage.webhooks')} className="k-group">
          <SectionHead label={t('manage.webhooks')} count={hooks.length} />
          <WebhookRows
            bot={bot}
            onOpen={(id) => setView({ kind: 'hook', id })}
            onNew={() => setView({ kind: 'new-hook' })}
          />
        </section>
        <Section label={t('manage.routines')} count={routines.length || undefined}>
          {routines.map((routine) => (
            <PlainRow
              key={routine.id}
              lead={<Icon icon={Clock01Icon} size={16} />}
              name={routine.name}
              line={[
                scheduleWords(routine.trigger.schedule),
                ...(routine.enabled ? [] : [t('manage.routineOff')]),
              ].join(' · ')}
            >
              <SetButton
                variant="ghost"
                onClick={() => {
                  closeBotManage()
                  openRoutine(routine.id)
                }}
              >
                {t('manage.routineEdit')}
              </SetButton>
            </PlainRow>
          ))}
          <div className="k-row kbg-add">
            <button
              type="button"
              className="kbg-add__row"
              onClick={() => {
                closeBotManage()
                openRoutine(null, { botId: bot.id })
              }}
            >
              <Icon icon={Add01Icon} size={15} />
              {t('manage.routineAssign', { name: bot.name })}
            </button>
          </div>
        </Section>
      </div>
      {secret}
    </>
  )
}

/** A group's head when its card is drawn by another component. */
function SectionHead({ label, count }: { label: string; count: number }) {
  return (
    <header className="ui-sg-head">
      <h2>
        {label}
        {count > 0 && <span className="k-num">· {count}</span>}
      </h2>
    </header>
  )
}

// ---------- Advanced ----------

const CONCURRENT_CHOICES = [1, 2, 3, 4, 5, 6, 8, 10]
const DAILY_CHOICES = [10, 20, 50, 100, 200, 500]
const NOTIFY: (keyof BotNotify)[] = ['waiting', 'done', 'failed']

function withCurrent(choices: readonly number[], current: number): string[] {
  const all = choices.includes(current) ? choices : [...choices, current].sort((a, b) => a - b)
  return all.map(String)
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
  const moveHome = useBotsStore((s) => s.moveHome)
  const refreshTargets = useBotsStore((s) => s.refreshTargets)
  const targets = useBotsStore((s) => s.targets)
  const target = targets.find((h) => h.hostId === null)
  const homes = useMemo(() => targets.filter((h) => h.hostId !== null && h.online), [targets])
  const requestsById = useBotsStore((s) => s.requestsById)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [moveTo, setMoveTo] = useState<BotHostTarget | null>(null)
  const [moving, setMoving] = useState(false)
  const notify = normalizeBotNotify(bot.notify)
  const concurrent = bot.limits?.maxConcurrent ?? DEFAULT_BOT_LIMITS.maxConcurrent
  const daily = bot.limits?.maxDaily ?? DEFAULT_BOT_LIMITS.maxDaily
  const timeLimit = bot.limits?.timeLimitMinutes ?? DEFAULT_BOT_LIMITS.timeLimitMinutes

  useEffect(() => {
    void refreshTargets(home)
  }, [home, refreshTargets])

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

  const homeLine = [
    t('manage.homeHolds'),
    ...(target?.online === false ? [t('manage.homeOffline')] : []),
    ...(busyWork ? [t('manage.moveHomeBusy')] : []),
  ].join(t('manage.sentenceSep'))

  return (
    <>
      <div className="k-groups">
        <Section label={t('manage.chatsGroup')}>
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
            <LevelMenu
              label={t('manage.chatLevel')}
              value={bot.chatLevel ?? DEFAULT_BOT_CHAT_LEVEL}
              levels={CHAT_LEVELS}
              words={(level) => t(`grants.levels.${level}`)}
              onChange={(chatLevel) => void save({ chatLevel })}
            />
          </PlainRow>
        </Section>
        <Section label={t('manage.home')}>
          <PlainRow lead={<Icon icon={LaptopIcon} size={16} />} name={homeName} line={homeLine}>
            <Dropdown
              align="end"
              title={t('manage.moveHomeChoose')}
              items={homes.map((h) => ({ label: h.name, onSelect: () => setMoveTo(h) }))}
              trigger={({ open, toggle }) => (
                <SetButton
                  aria-haspopup="menu"
                  aria-expanded={open}
                  disabled={busyWork || homes.length === 0}
                  title={homes.length === 0 ? t('manage.moveHomeNone') : undefined}
                  onClick={toggle}
                >
                  {t('manage.moveHome')}
                </SetButton>
              )}
            />
          </PlainRow>
        </Section>
        <Section label={t('manage.limits')}>
          <PlainRow name={t('manage.concurrent')} line={t('manage.concurrentHint')}>
            <LevelMenu
              label={t('manage.concurrent')}
              value={String(concurrent)}
              levels={withCurrent(CONCURRENT_CHOICES, concurrent)}
              words={(n) => t('manage.concurrentValue', { count: Number(n) })}
              onChange={(n) => void save({ limits: { maxConcurrent: Number(n) } })}
            />
          </PlainRow>
          <PlainRow name={t('manage.daily')} line={t('manage.dailyHint')}>
            <LevelMenu
              label={t('manage.daily')}
              value={String(daily)}
              levels={withCurrent(DAILY_CHOICES, daily)}
              words={(n) => t('manage.dailyValue', { count: Number(n) })}
              onChange={(n) => void save({ limits: { maxDaily: Number(n) } })}
            />
          </PlainRow>
          <PlainRow name={t('manage.timeLimit')} line={t('manage.timeLimitHint')}>
            <LevelMenu
              label={t('manage.timeLimit')}
              value={String(timeLimit)}
              levels={TIME_LIMITS.map(String)}
              words={(n) => minutesLabel(Number(n) as TimeLimitMinutes)}
              onChange={(n) =>
                void save({ limits: { timeLimitMinutes: Number(n) as TimeLimitMinutes } })
              }
            />
          </PlainRow>
        </Section>
        <Section label={t('manage.notify')}>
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
        </Section>
        <Section label={t('manage.pauseAndDelete')}>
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
          <PlainRow
            name={t('manage.deleteTitle', { name: bot.name })}
            line={t('manage.deleteHint')}
          >
            <DangerButton onClick={() => setDeleteOpen(true)}>{t('manage.delete')}</DangerButton>
          </PlainRow>
        </Section>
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
