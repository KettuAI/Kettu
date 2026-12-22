// A Bot's chat channels in Manage > Entries: a row for each channel it uses, the menu that connects
// another, and a channel's own page with the Bot's own bot or app, the pairing code and the
// accounts that count as the owner, then what happens to a message: its chat, the agent a new chat
// starts on, the groups taken and how replies go back.

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  Add01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  Copy01Icon,
  Plug01Icon,
  RefreshIcon,
  Store01Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import {
  botAccessOfLevel,
  botChannelCeiling,
  botGrantHold,
  botChannelConnection,
  botChats,
  channelModeOf,
  formatChannelHowToAsk,
  isBotPrivate,
  type BotChannelBindingPatch,
  type BotChannelConnectionView,
  type BotChannelGroupView,
  type BotChat,
  type BotChannelView,
  type BotPairingCode,
  type BotView,
} from '@shared/bots'
import {
  pluginText,
  settingDescription,
  settingTitle,
  type PluginSetting,
  type PluginTexts,
} from '@shared/plugins'
import { Icon, Popover } from '@renderer/components/affect/app-shell'
import { eventOriginTarget } from '@renderer/lib/affect-popover'
import { attachGlideFill, supportsFineHover } from '@renderer/lib/glide-fill'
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
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Dialog } from '@renderer/components/ui/dialog'
import { RadioGroup, RadioGroupItem } from '@renderer/components/ui/radio-group'
import { toast } from '@renderer/components/ui/toast'
import { openPluginPage as openMarketplacePluginPage } from '@renderer/features/marketplace/plugin-landing'
import { TurnDots } from '@renderer/features/session/turn-dots'
import {
  DangerButton,
  IconAction,
  Pill,
  SetButton,
  SettingSelect,
  SettingSwitch,
} from '@renderer/features/settings/controls'
import {
  EmptyRow,
  GroupLabel,
  GroupNote,
  ItemLine,
  ItemPageHeader,
  ItemRow,
  RowGroup,
} from '@renderer/features/settings/rows'
import {
  DIALOG_FIELD,
  DIALOG_MONO_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from '@renderer/features/settings/settings-dialog'
import { countdown, mediumAgo, monthDay } from '@renderer/lib/format'
import { botHost, errorMessage } from '@renderer/lib/host'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { useBackLayersStore } from '@renderer/stores/back-layers'
import { useBotChannelGroups } from '@renderer/stores/bot-pages'
import { requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { useOverlayStore } from '@renderer/stores/overlays'
import { useSessionsStore } from '@renderer/stores/sessions'
import { closeBotManage, openMarketplace } from '@renderer/stores/view'
import { AgentModelPicker } from './agent-model-picker'
import { useBotChannels } from './bot-page-model'
import { botChannelTodayCount } from './bot-tasks'
import { PlaceMark } from './grant-rows'
import { LoadOlder } from './load-older'
import {
  grantedProjects,
  isPrivateEntry,
  projectKey,
  takesPrivateChats,
  usesChannel,
} from './channel-view'

type T = TFunction<'bots'>

function warn(error: unknown): void {
  toast(errorMessage(error), undefined, { tone: 'warning' })
}

function openPluginPage(pluginId: string, hostId: string | null): void {
  openMarketplacePluginPage(pluginId, { tab: 'plugins', hostId })
}

function useWords() {
  const { t, i18n } = useTranslation('bots')
  const text = (texts: PluginTexts | undefined) =>
    texts ? pluginText(texts, '', i18n.language) : ''
  return {
    t,
    title: (channel: BotChannelView) =>
      pluginText(channel.title, channel.pluginTitle, i18n.language),
    /** What the plugin calls a Bot's own bot or app: a bot, a Feishu app, a bridge. */
    noun: (channel: BotChannelView) => text(channel.connection?.noun) || t('channel.noun'),
    help: (channel: BotChannelView) => text(channel.connection?.help),
    /** A connection field's (or a select option's) title in the language shown. */
    field: (field: Pick<PluginSetting, 'title' | 'titles'>) => settingTitle(field, i18n.language),
    fieldHint: (field: PluginSetting) => settingDescription(field, i18n.language),
    /** A handle as it is, a name in quotes. */
    shown: (conn: BotChannelConnectionView) =>
      !conn.identity
        ? t('channel.unnamed')
        : conn.identity.label.startsWith('@')
          ? conn.identity.label
          : t('channel.named', { label: conn.identity.label }),
  }
}

/** What is wrong with a Bot's own connection, in a few words; null while it works. */
function trouble(conn: BotChannelConnectionView, t: T): string | null {
  if (conn.conflict) return t('channel.conflict')
  if (!conn.active) return t('channel.notReceiving')
  if (conn.state === 'error') {
    return conn.detail ? t('channel.errorWith', { detail: conn.detail }) : t('channel.error')
  }
  if (conn.state === 'connecting' || conn.state === 'reconnecting') {
    return t(`manage.channelState.${conn.state}`)
  }
  return null
}

function chatsLine(channel: BotChannelView, t: T): string {
  const { direct, group } = channel.capabilities
  if (direct && group) return t('channel.chatsBoth')
  if (group) return t('channel.chatsGroups')
  return t('channel.chatsPrivate')
}

function ChannelIcon({ channel, size }: { channel: BotChannelView; size: number }) {
  return channel.pluginIcon ? (
    <img src={channel.pluginIcon} alt="" width={size} height={size} className="kbc-icon" />
  ) : (
    <Icon icon={Plug01Icon} size={size} />
  )
}

/** A row with an icon before its words, drawn as the grants' rows are. */
function LeadRow({
  lead,
  name,
  line,
  dim,
  children,
}: {
  lead: ReactNode
  name: ReactNode
  line?: ReactNode
  /** An entry that is off for now, such as every outside entry of a private Bot. */
  dim?: boolean
  children?: ReactNode
}) {
  return (
    <div className="k-row">
      <div className="ui-sg-row kbg-row" data-dim={dim || undefined}>
        <span className="kbg-row__lead" aria-hidden>
          {lead}
        </span>
        <span className="ui-sg-label">
          <b>{name}</b>
          {line && <small title={typeof line === 'string' ? line : undefined}>{line}</small>}
        </span>
        {children && <span className="ui-sg-control">{children}</span>}
      </div>
    </div>
  )
}

/** A group on a Bot's settings: its head, its card and the line under it. */
export function Section({
  label,
  count,
  description,
  actions,
  foot,
  note,
  scrolls = false,
  children,
}: {
  label: string
  count?: number
  description?: ReactNode
  actions?: ReactNode
  foot?: ReactNode
  /** Under the card like `foot`, with paragraphs of its own. */
  note?: ReactNode
  /** For a list without an end: it scrolls in its card, so what is below it stays in reach. */
  scrolls?: boolean
  children: ReactNode
}) {
  return (
    <section aria-label={label} className="k-group" data-scrolls={scrolls || undefined}>
      <GroupLabel group={{ id: label, label, count, description, actions }} />
      <RowGroup>{children}</RowGroup>
      {foot && <GroupNote>{foot}</GroupNote>}
      {note}
    </section>
  )
}

/**
 * The rows of the channels a Bot uses. `private`: only the owner's private chats, as rows of the
 * You group; `external`: the rest on a card of their own, then the row that connects another.
 */
export function ChannelEntryRows({
  bot,
  homeName,
  part,
  onOpen,
}: {
  bot: BotView
  homeName: string
  part: 'private' | 'external'
  onOpen: (channelKey: string) => void
}) {
  const { t, title, shown } = useWords()
  const home = useBotsStore((s) => s.homes[bot.id] ?? null) ?? botHost(bot.id)
  const channels = useBotChannels(bot.id)
  const bindChannel = useBotsStore((s) => s.bindChannel)
  const bind = (channel: BotChannelView, binding: BotChannelBindingPatch) =>
    void bindChannel(bot.id, channel.channelKey, binding).catch(warn)

  const connectRow = (channel: BotChannelView, name: string) => (
    <LeadRow
      key={channel.channelKey}
      lead={<ChannelIcon channel={channel} size={16} />}
      name={name}
      line={t('channel.connectOwn')}
    >
      <SetButton onClick={() => onOpen(channel.channelKey)}>{t('channel.connect')}</SetButton>
    </LeadRow>
  )

  const closed = isBotPrivate(bot)
  const used = channels.filter(
    (channel) =>
      usesChannel(bot, channel) &&
      (part === 'external'
        ? !isPrivateEntry(bot, channel)
        : // A private Bot keeps its own bots' private chats, even where it also joined groups.
          closed
          ? takesPrivateChats(bot, channel)
          : isPrivateEntry(bot, channel)),
  )
  // A private Bot takes only private chats: its groups and shared apps are off while it is private.
  if (closed && part === 'external') {
    return (
      <RowGroup>
        {used.map((channel) => {
          const name = title(channel)
          const conn = botChannelConnection(channel, bot.id)
          if (channelModeOf(channel) === 'connections' && !conn && channel.capabilities.direct) {
            return connectRow(channel, name)
          }
          if (conn) {
            return (
              <div key={channel.channelKey} className="k-row">
                <ItemRow
                  item={`channel:${channel.channelKey}`}
                  label={t('channel.open', { name })}
                  tile={<ChannelIcon channel={channel} size={16} />}
                  name={name}
                  right={<Fact>{t('collab.entryOff')}</Fact>}
                  onOpen={() => onOpen(channel.channelKey)}
                >
                  <ItemLine>{t('collab.privateEntry')}</ItemLine>
                </ItemRow>
              </div>
            )
          }
          return (
            <LeadRow
              key={channel.channelKey}
              lead={<ChannelIcon channel={channel} size={16} />}
              name={name}
              line={t('collab.privateEntry')}
              dim
            >
              <Fact>{t('collab.entryOff')}</Fact>
            </LeadRow>
          )
        })}
        <ChannelPicker bot={bot} homeName={homeName} channels={channels} onOpen={onOpen} />
      </RowGroup>
    )
  }
  if (part === 'private') {
    return used.map((channel) => {
      const name = title(channel)
      const conn = botChannelConnection(channel, bot.id)!
      const parts = [
        shown(conn),
        ...(channel.capabilities.pairing !== false
          ? [conn.owners.length > 0 ? t('channel.paired') : t('channel.notPaired')]
          : []),
        trouble(conn, t) ?? t('channel.chatsPrivate'),
      ]
      return (
        <div key={channel.channelKey} className="k-row">
          <ItemRow
            item={`channel:${channel.channelKey}`}
            label={t('channel.open', { name })}
            tile={<ChannelIcon channel={channel} size={16} />}
            name={t('manage.privateChat', { name })}
            right={
              <SettingSwitch
                label={t('manage.channelEnabled', { name })}
                checked={bot.channels?.[channel.channelKey]?.enabled === true}
                onChange={(enabled) => bind(channel, { enabled })}
              />
            }
            onOpen={() => onOpen(channel.channelKey)}
          >
            <ItemLine>{parts.join(' · ')}</ItemLine>
          </ItemRow>
        </div>
      )
    })
  }

  return (
    <RowGroup>
      {used.map((channel) => {
        const name = title(channel)
        const mode = channelModeOf(channel)
        const binding = bot.channels?.[channel.channelKey]
        const conn = botChannelConnection(channel, bot.id)
        const lead = <ChannelIcon channel={channel} size={16} />
        if (mode === 'legacy') {
          return (
            <LeadRow
              key={channel.channelKey}
              lead={lead}
              name={name}
              line={t('channel.needsUpdate')}
            >
              <SetButton onClick={() => openPluginPage(channel.pluginId, home)}>
                {t('channel.update')}
              </SetButton>
            </LeadRow>
          )
        }
        if (mode === 'shared' && channel.missingRequiredSettings.length > 0) {
          return (
            <LeadRow
              key={channel.channelKey}
              lead={lead}
              name={name}
              line={t('manage.channelState.setup')}
            >
              <SetButton onClick={() => openPluginPage(channel.pluginId, home)}>
                {t('manage.channelSetup')}
              </SetButton>
            </LeadRow>
          )
        }
        if (mode === 'connections' && !conn) return connectRow(channel, name)
        const joined = (conn?.groups ?? [])
          .filter((group) => group.state === 'joined')
          .map((group) => group.title)
        const parts = conn
          ? [
              shown(conn),
              ...(joined.length > 0 ? [joined.join(t('manage.listSep'))] : []),
              trouble(conn, t) ?? chatsLine(channel, t),
            ]
          : [formatChannelHowToAsk(channel.howToAsk, bot.handle), t('channel.perThing')]
        const canChange = botAccessOfLevel(botChannelCeiling(bot, channel.channelKey)) === 'write'
        const controls = (
          <span className="kbm-pair">
            <Fact>{canChange ? t('channel.canChangeShort') : t('channel.readOnlyShort')}</Fact>
            <SettingSwitch
              label={t('manage.channelEnabled', { name })}
              checked={binding?.enabled === true}
              onChange={(enabled) => bind(channel, { enabled })}
            />
          </span>
        )
        if (conn) {
          return (
            <div key={channel.channelKey} className="k-row">
              <ItemRow
                item={`channel:${channel.channelKey}`}
                label={t('channel.open', { name })}
                tile={lead}
                name={name}
                right={controls}
                onOpen={() => onOpen(channel.channelKey)}
              >
                <ItemLine>{parts.join(' · ')}</ItemLine>
              </ItemRow>
            </div>
          )
        }
        return (
          <LeadRow key={channel.channelKey} lead={lead} name={name} line={parts.join(' · ')}>
            {controls}
          </LeadRow>
        )
      })}
      <ChannelPicker bot={bot} homeName={homeName} channels={channels} onOpen={onOpen} />
    </RowGroup>
  )
}

/** The group's last row, opening a menu of every channel plugin to connect one for this Bot. */
function ChannelPicker({
  bot,
  homeName,
  channels,
  onOpen,
}: {
  bot: BotView
  homeName: string
  channels: readonly BotChannelView[]
  onOpen: (channelKey: string) => void
}) {
  const { t, title, noun, shown } = useWords()
  const home = useBotsStore((s) => s.homes[bot.id] ?? null) ?? botHost(bot.id)
  const bindChannel = useBotsStore((s) => s.bindChannel)
  const [open, setOpen] = useState(false)

  const pick = (channel: BotChannelView) => {
    setOpen(false)
    const mode = channelModeOf(channel)
    if (mode === 'legacy') return openPluginPage(channel.pluginId, home)
    if (mode === 'connections') return onOpen(channel.channelKey)
    if (!bot.channels?.[channel.channelKey]?.enabled) {
      void bindChannel(bot.id, channel.channelKey, { enabled: true }).catch(warn)
    }
  }
  const menuRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const list = menuRef.current
    if (!open || !list || !supportsFineHover()) return
    return attachGlideFill(list, {
      resolve: (target) => {
        const row = target.closest('.kbc-mi')
        if (row && list.contains(row)) return row.matches(':disabled') ? null : row
        if (target.closest('.kbc-pop__h, .kbc-pop__note')) return null
        return undefined
      },
      followFocus: true,
    })
  }, [open])

  const item = (
    key: string,
    lead: ReactNode,
    name: string,
    line: string,
    end: ReactNode,
    onClick: () => void,
  ) => (
    <button key={key} type="button" role="menuitem" className="kbc-mi" onClick={onClick}>
      <span className="kbc-mi__lead" aria-hidden>
        {lead}
      </span>
      <span className="kbc-mi__main">
        <span className="kbc-mi__t">{name}</span>
        <span className="kbc-mi__d">{line}</span>
      </span>
      <span className="kbc-mi__end">
        {end}
        <Icon icon={ArrowRight01Icon} size={12} />
      </span>
    </button>
  )

  return (
    <div className="k-row kbg-add">
      <span className="ui-as-anchor kbg-add__anchor">
        <button
          type="button"
          className="kbg-add__row"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          <span className="kbg-add__fill" aria-hidden />
          <Icon icon={Add01Icon} size={15} />
          {t('channel.add')}
        </button>
        <Popover open={open} onClose={() => setOpen(false)} className="ui-as-menu kbc-pop">
          <div
            ref={menuRef}
            role="menu"
            className="kbc-pop__menu"
            aria-label={t('channel.pickTitle')}
          >
            <div className="kbc-pop__h">
              {t('channel.pickTitle')}
              <span>{t('channel.pickHint')}</span>
            </div>
            {channels.map((channel) => {
              const mode = channelModeOf(channel)
              const conn = botChannelConnection(channel, bot.id)
              const lead = <ChannelIcon channel={channel} size={18} />
              const go = () => pick(channel)
              if (mode === 'legacy') {
                return item(
                  channel.channelKey,
                  lead,
                  title(channel),
                  t('channel.needsUpdate'),
                  t('channel.update'),
                  go,
                )
              }
              if (mode === 'connections') {
                return item(
                  channel.channelKey,
                  lead,
                  title(channel),
                  t('channel.ownLine', { name: bot.name, noun: noun(channel) }),
                  conn ? t('channel.linkedAs', { label: shown(conn) }) : t('channel.connect'),
                  go,
                )
              }
              const on = bot.channels?.[channel.channelKey]?.enabled === true
              return item(
                channel.channelKey,
                lead,
                title(channel),
                t('channel.sharedLine', {
                  how: formatChannelHowToAsk(channel.howToAsk, bot.handle),
                }),
                on ? t('channel.turnedOn') : t('channel.turnOn'),
                go,
              )
            })}
            <div className="kbc-pop__sep" role="separator" />
            {item(
              'market',
              <Icon icon={Store01Icon} size={16} />,
              t('channel.findMore'),
              t('channel.findMoreHint'),
              null,
              () => {
                setOpen(false)
                openMarketplace({ tab: 'plugins', hostId: home })
              },
            )}
            <p className="kbc-pop__note">
              {t('channel.pickNote', { name: bot.name, home: homeName })}
            </p>
          </div>
        </Popover>
      </span>
    </div>
  )
}

/**
 * A chat channel's page under a Bot's Entries: the Bot's own bot or app with its credentials,
 * binding the owner's account with a pairing code, the accounts that count as the owner, and
 * disconnecting.
 */
export function ChannelEntryPage({
  bot,
  channelKey,
  homeName,
  onBack,
}: {
  bot: BotView
  channelKey: string
  homeName: string
  onBack: () => void
}) {
  const { t, title, noun, help, shown, field: fieldTitle } = useWords()
  const home = useBotsStore((s) => s.homes[bot.id] ?? null) ?? botHost(bot.id)
  const channel = useBotChannels(bot.id).find((item) => item.channelKey === channelKey)
  const bindChannel = useBotsStore((s) => s.bindChannel)
  const testChannel = useBotsStore((s) => s.testChannel)
  const disconnectChannel = useBotsStore((s) => s.disconnectChannel)
  const [editing, setEditing] = useState(false)
  const [testing, setTesting] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const [disconnecting, setDisconnecting] = useState(false)
  const disconnectingRef = useRef(false)
  const now = useNow()
  const takenToday = useBotsStore((s) =>
    botChannelTodayCount(botChats(bot), requestsOfBot(s.requestsById, bot.id), channelKey, now),
  )

  // Esc goes back to Entries first; capturing it keeps the settings' own Esc from leaving them.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const el = eventOriginTarget(event) as HTMLElement | null
      if (el && (el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
        return
      }
      if (Object.keys(useOverlayStore.getState().dismissible).length > 0) return
      if (Object.keys(useBackLayersStore.getState().layers).length > 0) return
      event.preventDefault()
      onBack()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onBack])

  const entries = t('manage.pages.channels')
  if (!channel) {
    return (
      <>
        <button type="button" onClick={onBack} className="k-back">
          <Icon icon={ArrowLeft01Icon} size={14} />
          {entries}
        </button>
        <RowGroup>
          <div className="k-row">
            <EmptyRow title={t('channel.gone')} />
          </div>
        </RowGroup>
      </>
    )
  }

  const name = title(channel)
  const thing = noun(channel)
  const mode = channelModeOf(channel)
  const conn = botChannelConnection(channel, bot.id)
  const binding = bot.channels?.[channelKey]
  const pairs = channel.capabilities.pairing !== false
  const fields = channel.connection?.fields ?? []

  const test = async () => {
    setTesting(true)
    try {
      const res = await testChannel(channelKey, bot.id)
      if (res.ok) {
        toast(t('channel.testOk', { label: res.label ?? name }), undefined, { tone: 'success' })
      } else if (res.conflict) {
        toast(t('channel.conflict'), undefined, { tone: 'warning' })
      } else {
        toast(res.error ?? t('channel.testFailed'), undefined, { tone: 'warning' })
      }
    } catch (error) {
      warn(error)
    } finally {
      setTesting(false)
    }
  }

  const leave = async () => {
    if (disconnectingRef.current) return
    disconnectingRef.current = true
    setLeaving(false)
    setDisconnecting(true)
    try {
      await disconnectChannel(bot.id, channelKey)
    } catch (error) {
      warn(error)
    } finally {
      disconnectingRef.current = false
      setDisconnecting(false)
    }
  }

  const problem = conn ? trouble(conn, t) : null
  const status = !conn ? (
    <span>{t('channel.notConnected')}</span>
  ) : problem ? (
    <span className="kbc-problem" data-warn={conn.conflict || conn.state === 'error' || undefined}>
      {problem}
    </span>
  ) : (
    <Pill tone="success">{t('channel.connectedAs', { label: shown(conn) })}</Pill>
  )

  return (
    <>
      <ItemPageHeader
        back={entries}
        onBack={onBack}
        item={`channel:${channelKey}`}
        icon={<ChannelIcon channel={channel} size={28} />}
        title={name}
        actions={
          conn && (
            <>
              <SetButton loading={testing} onClick={() => void test()}>
                {t('channel.test')}
              </SetButton>
              <SettingSwitch
                label={t('manage.channelEnabled', { name })}
                checked={binding?.enabled === true}
                onChange={(enabled) =>
                  void bindChannel(bot.id, channelKey, { enabled }).catch(warn)
                }
              />
            </>
          )
        }
      >
        {status}
        {conn && pairs && conn.owners.length === 0 ? (
          <>
            <span aria-hidden>·</span>
            <span>{t('channel.notPaired')}</span>
          </>
        ) : takenToday > 0 ? (
          <>
            <span aria-hidden>·</span>
            <span>{t('channel.takenToday', { count: takenToday })}</span>
          </>
        ) : (
          conn &&
          pairs && (
            <>
              <span aria-hidden>·</span>
              <span>{t('channel.paired')}</span>
            </>
          )
        )}
      </ItemPageHeader>

      <div className="k-groups">
        {mode === 'connections' ? (
          <Section
            label={t('channel.ownTitle', { name: bot.name, noun: thing })}
            foot={[help(channel), t('channel.oneBot', { noun: thing })].filter(Boolean).join(' ')}
          >
            <LeadRow
              lead={<ChannelIcon channel={channel} size={16} />}
              name={
                conn ? (conn.identity?.label ?? t('channel.unnamed')) : t('channel.notConnected')
              }
              line={
                conn ? (
                  <ConnectionFacts channel={channel} conn={conn} homeName={homeName} />
                ) : (
                  t('channel.connectHint', { name: bot.name, noun: thing })
                )
              }
            >
              <SetButton variant={conn ? 'secondary' : 'primary'} onClick={() => setEditing(true)}>
                {!conn
                  ? t('channel.connectEllipsis')
                  : fields.length === 1
                    ? t('channel.changeField', { field: fieldTitle(fields[0]!) })
                    : t('channel.changeCredentials')}
              </SetButton>
            </LeadRow>
          </Section>
        ) : (
          <Section label={t('channel.ownTitle', { name: bot.name, noun: thing })}>
            <div className="k-row">
              <EmptyRow
                title={mode === 'legacy' ? t('channel.needsUpdateTitle') : t('channel.sharedTitle')}
                hint={
                  mode === 'legacy'
                    ? t('channel.needsUpdate')
                    : t('channel.sharedLine', {
                        how: formatChannelHowToAsk(channel.howToAsk, bot.handle),
                      })
                }
                action={
                  mode === 'legacy' ? (
                    <SetButton onClick={() => openPluginPage(channel.pluginId, home)}>
                      {t('channel.update')}
                    </SetButton>
                  ) : undefined
                }
              />
            </div>
          </Section>
        )}

        {conn && pairs && <OwnerSection bot={bot} channel={channel} conn={conn} />}

        {conn && <ChannelChatSections bot={bot} channel={channel} />}

        {conn && (
          <Section label={t('channel.leaveTitle')}>
            <div className="k-row">
              <div className="ui-sg-row">
                <span className="ui-sg-label">
                  <b>{t('channel.leave', { name: bot.name, channel: name })}</b>
                  <small>{t('channel.leaveHint', { noun: thing, channel: name })}</small>
                </span>
                <span className="ui-sg-control">
                  <DangerButton busy={disconnecting} onClick={() => setLeaving(true)}>
                    {t('channel.leaveButton')}
                  </DangerButton>
                </span>
              </div>
            </div>
          </Section>
        )}
      </div>

      <Dialog
        protected
        surface="secret-entry"
        open={editing}
        onOpenChange={(next) => !next && setEditing(false)}
      >
        {editing && (
          <CredentialsDialog
            bot={bot}
            channel={channel}
            conn={conn}
            homeName={homeName}
            onClose={() => setEditing(false)}
          />
        )}
      </Dialog>

      <AlertDialog protected surface="confirm" open={leaving} onOpenChange={setLeaving}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('channel.leave', { name: bot.name, channel: name })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('channel.leaveHint', { noun: thing, channel: name })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('channel.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={disconnecting}
              onClick={() => {
                if (!leaving) return
                void leave()
              }}
            >
              {t('channel.leaveConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/** The credentials that are not secrets, then where the secret ones are kept. */
function ConnectionFacts({
  channel,
  conn,
  homeName,
}: {
  channel: BotChannelView
  conn: BotChannelConnectionView
  homeName: string
}) {
  const { t, i18n } = useTranslation('bots')
  const shownFields = (channel.connection?.fields ?? []).filter(
    (field) => field.type !== 'secret' && field.type !== 'select' && conn.fields[field.key],
  )
  return (
    <>
      {shownFields.map((field) => (
        <span key={field.key}>
          {settingTitle(field, i18n.language)}{' '}
          <code className="k-code">{conn.fields[field.key]}</code>
          {' · '}
        </span>
      ))}
      {t('channel.keptOn', { home: homeName })}
    </>
  )
}

/**
 * Binding the owner: while no account is paired, a code to send in a private chat with the Bot's
 * bot; once one is, the accounts that count as the owner, each with Unbind.
 */
function OwnerSection({
  bot,
  channel,
  conn,
}: {
  bot: BotView
  channel: BotChannelView
  conn: BotChannelConnectionView
}) {
  const { t, title, noun, shown } = useWords()
  const startPairing = useBotsStore((s) => s.startPairing)
  const unbindOwner = useBotsStore((s) => s.unbindChannelOwner)
  const [busy, setBusy] = useState(false)
  const name = title(channel)
  const platform = channel.connection?.ownerIdentity === 'platform'
  const paired = conn.owners.length > 0
  const code = conn.pairingCode

  const newCode = async () => {
    setBusy(true)
    try {
      await startPairing(channel.channelKey, bot.id)
    } catch (error) {
      warn(error)
    } finally {
      setBusy(false)
    }
  }

  // With no owner yet there is nothing else to do here, so a code is made at once.
  const asked = useRef(false)
  useEffect(() => {
    if (paired || code || asked.current || !conn.active) return
    asked.current = true
    void startPairing(channel.channelKey, bot.id).catch(() => {})
  }, [paired, code, conn.active, channel.channelKey, bot.id, startPairing])

  const rules = [
    t('channel.pairRules'),
    platform
      ? t('channel.pairPlatform', { channel: name })
      : t('channel.pairPerApp', { channel: name, noun: noun(channel) }),
  ].join(' ')
  const card = (
    <div className="k-row">
      <PairingCard
        code={code}
        openLine={t('channel.step1', { name: bot.name, noun: noun(channel) })}
        botLabel={shown(conn)}
        channelName={name}
        busy={busy}
        onNew={() => void newCode()}
      />
    </div>
  )

  if (!paired) {
    return (
      <Section
        label={t('channel.pairTitle', { channel: name })}
        description={t('channel.pairNote')}
        foot={rules}
      >
        {card}
      </Section>
    )
  }
  return (
    <Section
      label={t('channel.ownersTitle')}
      actions={
        !code && (
          <SetButton loading={busy} onClick={() => void newCode()}>
            {t('channel.repair')}
          </SetButton>
        )
      }
      foot={[
        t('channel.ownersFoot'),
        platform ? t('channel.unbindPlatform', { channel: name }) : '',
        code ? rules : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {conn.owners.map((owner) => (
        <LeadRow
          key={owner.id}
          lead={<Icon icon={UserIcon} size={16} />}
          name={owner.label}
          line={[
            platform
              ? t('channel.ownerPlatform', { channel: name })
              : t('channel.ownerInApp', { label: shown(conn), channel: name }),
            owner.pairedAt > 0 ? t('channel.pairedOn', { date: monthDay(owner.pairedAt) }) : '',
          ]
            .filter(Boolean)
            .join(' · ')}
        >
          <SetButton
            onClick={() => void unbindOwner(bot.id, channel.channelKey, owner.id).catch(warn)}
          >
            {t('channel.unbind')}
          </SetButton>
        </LeadRow>
      ))}
      {code && card}
    </Section>
  )
}

/** The code to send, what to do with it, and how long it still works. */
function PairingCard({
  code,
  openLine,
  botLabel,
  channelName,
  busy,
  onNew,
}: {
  code: BotPairingCode | null
  openLine: string
  botLabel: string
  channelName: string
  busy: boolean
  onNew: () => void
}) {
  const { t } = useTranslation('bots')
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const left = code ? code.expiresAt - now : 0
  if (!code || left <= 0) {
    return (
      <div className="ui-sg-row">
        <span className="ui-sg-label">
          <b>{code ? t('channel.codeExpired') : t('channel.noCode')}</b>
        </span>
        <span className="ui-sg-control">
          <SetButton loading={busy} onClick={onNew}>
            {t('channel.getCode')}
          </SetButton>
        </span>
      </div>
    )
  }
  const command = `/pair ${code.code}`
  return (
    <>
      <div className="kbc-code">
        <span className="kbc-code__num">{`${code.code.slice(0, 3)} ${code.code.slice(3)}`}</span>
        <ol className="kbc-code__side">
          <li>
            {openLine} <b>{botLabel}</b>
          </li>
          <li>
            {t('channel.step2')} <code className="k-code">{command}</code>
          </li>
          <li>{t('channel.step3')}</li>
        </ol>
        <div className="kbc-code__acts">
          <SetButton
            icon={<Icon icon={Copy01Icon} size={14} />}
            onClick={() =>
              void navigator.clipboard.writeText(command).then(
                () => toast(t('channel.copied')),
                () => toast(t('channel.copyFailed'), undefined, { tone: 'warning' }),
              )
            }
          >
            {t('channel.copy')}
          </SetButton>
          <SetButton icon={<Icon icon={RefreshIcon} size={14} />} loading={busy} onClick={onNew}>
            {t('channel.newCode')}
          </SetButton>
        </div>
      </div>
      <div className="kbc-wait">
        <TurnDots phase="thinking" className="size-3 shrink-0" />
        <span>{t('channel.waiting', { channel: channelName })}</span>
        <span className="kbc-wait__left">{t('channel.expiresIn', { time: countdown(left) })}</span>
      </div>
    </>
  )
}

/** Connects the Bot's own bot or app, or changes its credentials; a secret left empty is kept. */
function CredentialsDialog({
  bot,
  channel,
  conn,
  homeName,
  onClose,
}: {
  bot: BotView
  channel: BotChannelView
  conn: BotChannelConnectionView | null
  homeName: string
  onClose: () => void
}) {
  const { t, title, noun, help, field: fieldTitle, fieldHint } = useWords()
  const connectChannel = useBotsStore((s) => s.connectChannel)
  const fields = channel.connection?.fields ?? []
  const baseId = useId()
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      fields.map((field) => [
        field.key,
        field.type === 'secret'
          ? ''
          : (conn?.fields[field.key] ?? (typeof field.default === 'string' ? field.default : '')),
      ]),
    ),
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const kept = (key: string) => conn?.set.includes(key) === true
  const ready = fields.every(
    (field) =>
      !field.required ||
      (values[field.key] ?? '').trim() !== '' ||
      (field.type === 'secret' && kept(field.key)),
  )

  const save = async () => {
    setBusy(true)
    setError(null)
    try {
      const sent: Record<string, string> = {}
      for (const field of fields) {
        const value = (values[field.key] ?? '').trim()
        if (value) sent[field.key] = value
      }
      await connectChannel(bot.id, channel.channelKey, sent)
      onClose()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingsDialogContent>
      <SettingsDialogHeader
        title={
          conn
            ? t('channel.changeTitle', { name: bot.name, noun: noun(channel) })
            : t('channel.connectTitle', { name: bot.name, channel: title(channel) })
        }
      >
        {help(channel) || t('channel.connectHint', { name: bot.name, noun: noun(channel) })}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        {fields.map((field, index) => {
          const id = `${baseId}-${field.key}`
          const secretKept = field.type === 'secret' && kept(field.key)
          const set = (value: string) => setValues((prev) => ({ ...prev, [field.key]: value }))
          return (
            <SettingsField
              key={field.key}
              label={fieldTitle(field)}
              htmlFor={field.type === 'select' ? undefined : id}
              hint={secretKept ? t('channel.secretKept') : fieldHint(field) || undefined}
            >
              {field.type === 'select' ? (
                <SettingSelect
                  label={fieldTitle(field)}
                  value={values[field.key] ?? ''}
                  fullWidth
                  options={(field.options ?? []).map((option) => ({
                    value: option.value,
                    label: fieldTitle(option),
                  }))}
                  onChange={set}
                />
              ) : (
                <input
                  id={id}
                  className={field.type === 'string' ? DIALOG_FIELD : DIALOG_MONO_FIELD}
                  type={
                    field.type === 'secret' ? 'password' : field.type === 'url' ? 'url' : 'text'
                  }
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus={index === 0}
                  value={values[field.key] ?? ''}
                  placeholder={
                    secretKept ? '••••••••' : field.type === 'url' ? 'https://' : undefined
                  }
                  onChange={(event) => set(event.target.value)}
                />
              )}
            </SettingsField>
          )
        })}
        <p className="kettu-sd__hint">{t('channel.dialogNote', { home: homeName })}</p>
        {error && (
          <p role="alert" className="kettu-sd__error">
            {error}
          </p>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter>
        <SetButton variant="ghost" onClick={onClose}>
          {t('channel.cancel')}
        </SetButton>
        <SetButton variant="primary" loading={busy} disabled={!ready} onClick={() => void save()}>
          {conn ? t('channel.save') : t('channel.connect')}
        </SetButton>
      </SettingsDialogFooter>
    </SettingsDialogContent>
  )
}

/** A row of words and a control, with an icon before its words when given one. */
export function PlainRow({
  name,
  line,
  lead,
  dim,
  children,
}: {
  name: ReactNode
  line?: ReactNode
  lead?: ReactNode
  /** An entry that is off for now, such as every outside entry of a private Bot. */
  dim?: boolean
  children?: ReactNode
}) {
  return (
    <div className="k-row">
      <div className={lead ? 'ui-sg-row kbg-row' : 'ui-sg-row'} data-dim={dim || undefined}>
        {lead && (
          <span className="kbg-row__lead" aria-hidden>
            {lead}
          </span>
        )}
        <span className="ui-sg-label">
          <b>{name}</b>
          {line && <small title={typeof line === 'string' ? line : undefined}>{line}</small>}
        </span>
        {children && <span className="ui-sg-control">{children}</span>}
      </div>
    </div>
  )
}

export function Fact({ children }: { children: ReactNode }) {
  return <span className="k-fact">{children}</span>
}

const REPLY_SENDS = ['review_first', 'auto', 'kettu_only'] as const
const REPLY_HINTS = {
  review_first: ['channel.reviewFirst', 'channel.reviewFirstHint'],
  auto: ['channel.autoReply', 'channel.autoReplyHint'],
  kettu_only: ['channel.kettuOnly', 'channel.kettuOnlyHint'],
} as const

/**
 * What happens to a message once it comes: the chat it goes into, the agent and model a new chat
 * starts on, the groups taken, where a group's chat works and how far, and how replies go back.
 */
function ChannelChatSections({ bot, channel }: { bot: BotView; channel: BotChannelView }) {
  const { t, title } = useWords()
  const bindChannel = useBotsStore((s) => s.bindChannel)
  const confirmGrant = useBotsStore((s) => s.confirmGrant)
  const home = useBotsStore((s) => s.homes[bot.id] ?? null)
  const binding = bot.channels?.[channel.channelKey]
  const name = title(channel)
  const { direct, group } = channel.capabilities
  const bind = (patch: BotChannelBindingPatch) =>
    void bindChannel(bot.id, channel.channelKey, patch).catch(warn)
  const start = binding?.start
  const directChat = botChats(bot).find(
    (chat) =>
      chat.kind === 'channel' &&
      !chat.archived &&
      chat.channel?.channelKey === channel.channelKey &&
      chat.channel.direct === true,
  )

  const picker = (
    <span className="kbm-pair">
      {start?.agentId && (
        <SetButton onClick={() => bind({ start: null })}>{t('channel.useBot')}</SetButton>
      )}
      <AgentModelPicker
        hostId={home}
        owner={bot.name}
        value={
          start?.agentId
            ? { agentId: start.agentId, model: start.model ?? null, effort: start.effort ?? null }
            : { agentId: bot.agentId, model: bot.model, effort: bot.effort }
        }
        onChange={(next) => bind({ start: next })}
        side="bottom"
        align="end"
      />
    </span>
  )
  const pickerLine = (hint: string) =>
    start?.agentId ? hint : `${t('channel.sameAsBot')} · ${hint}`

  return (
    <>
      {direct && (
        <Section label={t('channel.afterTitle')}>
          <PlainRow
            name={t('channel.whichChat')}
            line={t('channel.whichChatHint', { channel: name, name: bot.name })}
          >
            <Fact>{directChat?.title || t('channel.privateChat', { channel: name })}</Fact>
          </PlainRow>
          {!group && (
            <PlainRow name={t('channel.agentModel')} line={pickerLine(t('channel.agentModelHint'))}>
              {picker}
            </PlainRow>
          )}
          <PlainRow name={t('channel.replyTo')} line={t('channel.replyToHint')}>
            <Fact>{t('channel.replyToValue', { channel: name })}</Fact>
          </PlainRow>
          <PlainRow name={t('channel.level')} line={t('channel.levelOwnerHint')}>
            <Fact>{t('channel.levelOwner')}</Fact>
          </PlainRow>
        </Section>
      )}
      {group && (
        <>
          <Section label={t('channel.agentTitle')}>
            <PlainRow
              name={direct ? t('channel.newChatsUse') : t('channel.newGroupsUse')}
              line={pickerLine(t('channel.newGroupsHint', { name: bot.name }))}
            >
              {picker}
            </PlainRow>
          </Section>
          <GroupsSection bot={bot} channel={channel} />
          <Section label={t('channel.whereTitle')} foot={t('channel.whereFoot')}>
            <PlainRow
              name={t('channel.project')}
              line={t('channel.projectHint', { name: bot.name })}
            >
              <SettingSelect
                label={t('channel.project')}
                value={binding?.project ? projectKey(binding.project) : ''}
                className="kbm-select"
                options={[
                  { value: '', label: t('channel.projectNone', { name: bot.name }) },
                  ...grantedProjects(bot, binding?.project).map((project) => ({
                    value: projectKey(project),
                    label: project.name,
                    icon: (
                      <PlaceMark
                        kind="project"
                        hostId={project.hostId}
                        path={project.path}
                        home={home}
                        size={16}
                      />
                    ),
                  })),
                ]}
                onChange={(value) =>
                  bind({
                    project:
                      grantedProjects(bot, binding?.project).find(
                        (project) => projectKey(project) === value,
                      ) ?? null,
                  })
                }
              />
            </PlainRow>
            <PlainRow name={t('channel.canChange')} line={t('channel.canChangeHint')}>
              <SettingSwitch
                label={t('channel.canChange')}
                checked={botAccessOfLevel(botChannelCeiling(bot, channel.channelKey)) === 'write'}
                onChange={(on) => {
                  const ref = { kind: 'channel', channelKey: channel.channelKey } as const
                  if (on && botGrantHold(bot, ref)) void confirmGrant(bot.id, ref).catch(warn)
                  else bind({ maxLevel: on ? 'full' : 'read' })
                }}
              />
            </PlainRow>
          </Section>
          <section aria-label={t('channel.replyTitle')} className="k-group">
            <GroupLabel group={{ id: 'reply', label: t('channel.replyTitle') }} />
            <RowGroup>
              <RadioGroup
                aria-label={t('channel.replyTitle')}
                value={binding?.replyMode ?? 'review_first'}
                onValueChange={(next) => {
                  if (REPLY_SENDS.includes(next as (typeof REPLY_SENDS)[number])) {
                    bind({ replyMode: next as (typeof REPLY_SENDS)[number] })
                  }
                }}
                className="gap-0"
              >
                {REPLY_SENDS.map((mode) => (
                  <label key={mode} className="k-row cursor-pointer">
                    <div className="ui-sg-row kbg-row">
                      <span className="kbg-row__lead">
                        <RadioGroupItem value={mode} />
                      </span>
                      <span className="ui-sg-label">
                        <b>
                          {t(REPLY_HINTS[mode][0])}
                          {mode === 'review_first' && (
                            <Pill tone="primary">{t('channel.recommended')}</Pill>
                          )}
                        </b>
                        <small>{t(REPLY_HINTS[mode][1])}</small>
                      </span>
                    </div>
                  </label>
                ))}
              </RadioGroup>
              <PlainRow name={t('channel.replyLength')} line={t('channel.replyLengthHint')}>
                <SettingSelect
                  label={t('channel.replyLength')}
                  value={binding?.replyLength ?? 'summary'}
                  className="kbm-select"
                  options={(['summary', 'full'] as const).map((value) => ({
                    value,
                    label: t(`channel.lengths.${value}`),
                  }))}
                  onChange={(replyLength) => bind({ replyLength })}
                />
              </PlainRow>
            </RowGroup>
          </section>
        </>
      )}
    </>
  )
}

/**
 * The groups the Bot's own bot was mentioned in: each joined one with its chat, the ones asking to
 * be let in, and the ones declined.
 */
function GroupsSection({ bot, channel }: { bot: BotView; channel: BotChannelView }) {
  const { t } = useWords()
  const answer = useBotsStore((s) => s.answerChannelGroup)
  const remove = useBotsStore((s) => s.removeChannelGroup)
  const showChat = useBotsStore((s) => s.showChat)
  const home = useBotsStore((s) => s.homes[bot.id] ?? null)
  const summaries = useSessionsStore((s) => s.byId)
  const now = useNow()
  const { items, load, drop } = useBotChannelGroups(
    bot,
    channel.channelKey,
    botChannelConnection(channel, bot.id)?.groups ?? NO_GROUPS,
  )
  const groups = [...items].sort((a, b) => (b.lastAt ?? b.at) - (a.lastAt ?? a.at))
  const act = (run: () => Promise<unknown>) => void run().catch(warn)
  return (
    <Section
      label={t('channel.groupsTitle')}
      foot={t('channel.groupsFoot', { name: bot.name })}
      scrolls
    >
      {groups.length === 0 && (
        <div className="k-row">
          <EmptyRow
            title={t('channel.groupsEmpty')}
            hint={t('channel.groupsEmptyHint', { name: bot.name })}
          />
        </div>
      )}
      {groups.map((group) => {
        const chat = botChannelChatOf(bot, channel.channelKey, group.chatId)
        const summary = chat?.sessionId ? summaries[chat.sessionId] : undefined
        const line =
          group.state === 'asking'
            ? t('channel.groupAsking', { text: group.ask?.text ?? '' })
            : group.state === 'declined'
              ? t('channel.groupDeclined', { name: bot.name })
              : chat
                ? t('channel.groupLine', {
                    name: bot.name,
                    when: mediumAgo(group.lastAt ?? group.at, now),
                  })
                : t('channel.groupNoChat')
        const removeButton = (
          <IconAction
            label={t('channel.remove', { group: group.title })}
            icon={Cancel01Icon}
            danger
            onClick={() =>
              act(async () => {
                await remove(bot.id, channel.channelKey, group.chatId)
                drop(group.chatId)
              })
            }
          />
        )
        return (
          <LeadRow
            key={group.chatId}
            lead={<ChannelIcon channel={channel} size={16} />}
            name={group.title}
            line={line}
          >
            <span className="kbm-pair">
              {group.state === 'asking' ? (
                <>
                  <SetButton
                    onClick={() =>
                      act(() => answer(bot.id, channel.channelKey, group.chatId, false))
                    }
                  >
                    {t('channel.decline')}
                  </SetButton>
                  <SetButton
                    variant="primary"
                    onClick={() =>
                      act(() => answer(bot.id, channel.channelKey, group.chatId, true))
                    }
                  >
                    {t('channel.join')}
                  </SetButton>
                </>
              ) : group.state === 'declined' ? (
                <>
                  <SetButton
                    onClick={() =>
                      act(() => answer(bot.id, channel.channelKey, group.chatId, true))
                    }
                  >
                    {t('channel.join')}
                  </SetButton>
                  {removeButton}
                </>
              ) : (
                <>
                  {summary && (
                    <span className="flex items-center gap-1.5 text-control text-secondary">
                      <AgentMark agent={summary.agentId} size={14} hostId={home} />
                      {agentName(summary.agentId, home)}
                    </span>
                  )}
                  {chat && (
                    <SetButton
                      onClick={() => {
                        closeBotManage()
                        showChat(bot.id, chat.id)
                      }}
                    >
                      {t('channel.openChat')}
                    </SetButton>
                  )}
                  {removeButton}
                </>
              )}
            </span>
          </LeadRow>
        )
      })}
      {load && <LoadOlder load={load} scroller=".ui-sg-card" />}
    </Section>
  )
}

const NO_GROUPS: readonly BotChannelGroupView[] = []

function botChannelChatOf(bot: BotView, channelKey: string, chatId: string): BotChat | undefined {
  return botChats(bot).find(
    (chat) =>
      chat.kind === 'channel' &&
      !chat.archived &&
      chat.channel?.channelKey === channelKey &&
      chat.channel.chatId === chatId,
  )
}
