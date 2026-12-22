// A Bot's chat channels in Manage > Channels: a row for each channel it uses, the menu that connects
// another, and a channel's own page with the Bot's own bot or app, the pairing code and the
// accounts that count as the owner, who else may call it, its groups, how answers go back and the
// agent a new chat starts on.

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  Add01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Copy01Icon,
  Plug01Icon,
  RefreshIcon,
  Store01Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { BOT_OWNER_ROLE, suggestedRoleAccess, type BotRoleChoices } from '@shared/bot-channel-roles'
import {
  botAccessOfLevel,
  botChannelCeiling,
  botChannelConnection,
  botChats,
  channelModeOf,
  formatChannelHowToAsk,
  isBotPrivate,
  type BotChannelBindingPatch,
  type BotChannelConnectionView,
  type BotChannelView,
  type BotChatStart,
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
import { Dialog } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { openPluginPage as openMarketplacePluginPage } from '@renderer/features/marketplace/plugin-landing'
import { TurnDots } from '@renderer/features/session/turn-dots'
import {
  DangerButton,
  Pill,
  SetButton,
  SettingSelect,
  SettingSwitch,
} from '@renderer/features/settings/controls'
import {
  EmptyRow,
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
import { countdown, monthDay } from '@renderer/lib/format'
import { botHost, errorMessage } from '@renderer/lib/host'
import { useNow } from '@renderer/lib/use-now'
import { useBackLayersStore } from '@renderer/stores/back-layers'
import { requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { useOverlayStore } from '@renderer/stores/overlays'
import { openMarketplace } from '@renderer/stores/view'
import { useBotChannels } from './bot-page-model'
import { botChannelTodayCount } from './bot-tasks'
import { RoleRows, WhoSection } from './channel-access'
import { ChannelSectionsBeforeRoles } from './channel-before-roles'
import { GroupsSection } from './channel-groups'
import { ProjectSelect } from './channel-project-select'
import { entryRolesOf, useRoleWords } from './channel-roles'
import { isPrivateEntry, takesPrivateChats, usesChannel } from './channel-view'
import { Fact, PlainRow, Section } from './entry-rows'
import { HeldGrants } from './held-grants'
import { StartAgentPicker } from './start-agent-picker'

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

/** The first groups a Bot is in by name, and how many more. */
function joinedLine(joined: readonly string[], t: T): string {
  const names = joined.slice(0, 2).join(t('manage.listSep'))
  return joined.length > 2 ? t('channel.joinedMore', { names, count: joined.length - 2 }) : names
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
  const roleWords = useRoleWords()
  const home = useBotsStore((s) => s.homes[bot.id] ?? null) ?? botHost(bot.id)
  const channels = useBotChannels(bot.id)
  const bindChannel = useBotsStore((s) => s.bindChannel)
  const bind = (channel: BotChannelView, binding: BotChannelBindingPatch) =>
    void bindChannel(bot.id, channel.channelKey, binding).catch(warn)

  /** Who may call it, on a line of its own under what it is connected to. */
  const accessLine = (channel: BotChannelView) => {
    const entry = entryRolesOf(bot, channel)
    return entry ? roleWords.summary(entry) : null
  }

  const connectRow = (channel: BotChannelView, name: string) => (
    <PlainRow
      key={channel.channelKey}
      lead={<ChannelIcon channel={channel} size={16} />}
      name={name}
      line={t('channel.connectOwn')}
    >
      <SetButton onClick={() => onOpen(channel.channelKey)}>{t('channel.connect')}</SetButton>
    </PlainRow>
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
            <PlainRow
              key={channel.channelKey}
              lead={<ChannelIcon channel={channel} size={16} />}
              name={name}
              line={t('collab.privateEntry')}
              dim
            >
              <Fact>{t('collab.entryOff')}</Fact>
            </PlainRow>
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
      const access = accessLine(channel)
      const parts = [
        shown(conn),
        ...(channel.capabilities.pairing !== false
          ? [conn.owners.length > 0 ? t('channel.paired') : t('channel.notPaired')]
          : []),
        trouble(conn, t) ?? (access === null ? t('channel.chatsPrivate') : ''),
      ].filter(Boolean)
      return (
        <div key={channel.channelKey} className="k-row">
          <ItemRow
            item={`channel:${channel.channelKey}`}
            label={t('channel.open', { name })}
            tile={<ChannelIcon channel={channel} size={16} />}
            name={t('manage.privateChat', { name })}
            className="kbc-row"
            right={
              <SettingSwitch
                label={t('manage.channelEnabled', { name })}
                checked={bot.channels?.[channel.channelKey]?.enabled === true}
                onChange={(enabled) => bind(channel, { enabled })}
              />
            }
            onOpen={() => onOpen(channel.channelKey)}
          >
            <ItemLine wrap>{parts.join(' · ')}</ItemLine>
            {access && <ItemLine wrap>{access}</ItemLine>}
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
            <PlainRow
              key={channel.channelKey}
              lead={lead}
              name={name}
              line={t('channel.needsUpdate')}
            >
              <SetButton onClick={() => openPluginPage(channel.pluginId, home)}>
                {t('channel.update')}
              </SetButton>
            </PlainRow>
          )
        }
        if (mode === 'shared' && channel.missingRequiredSettings.length > 0) {
          return (
            <PlainRow
              key={channel.channelKey}
              lead={lead}
              name={name}
              line={t('manage.channelState.setup')}
            >
              <SetButton onClick={() => openPluginPage(channel.pluginId, home)}>
                {t('manage.channelSetup')}
              </SetButton>
            </PlainRow>
          )
        }
        if (mode === 'connections' && !conn) return connectRow(channel, name)
        const access = accessLine(channel)
        const joined = (conn?.groups ?? [])
          .filter((group) => group.state === 'joined')
          .map((group) => group.title)
        const parts = conn
          ? [
              shown(conn),
              ...(joined.length > 0 ? [joinedLine(joined, t)] : []),
              trouble(conn, t) ?? (access === null ? chatsLine(channel, t) : ''),
            ].filter(Boolean)
          : [formatChannelHowToAsk(channel.howToAsk, bot.handle), t('channel.perThing')]
        const canChange = botAccessOfLevel(botChannelCeiling(bot, channel.channelKey)) === 'write'
        const controls = (
          <span className="kbm-pair">
            {access === null && (
              <Fact>{canChange ? t('channel.canChangeShort') : t('channel.readOnlyShort')}</Fact>
            )}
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
                className="kbc-row"
                right={controls}
                onOpen={() => onOpen(channel.channelKey)}
              >
                <ItemLine wrap>{parts.join(' · ')}</ItemLine>
                {access && <ItemLine wrap>{access}</ItemLine>}
              </ItemRow>
            </div>
          )
        }
        return (
          <PlainRow
            key={channel.channelKey}
            lead={lead}
            name={name}
            line={[...parts, ...(access ? [access] : [])].join(' · ')}
          >
            {controls}
          </PlainRow>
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
 * A chat channel's page under a Bot's Channels: the Bot's own bot or app with its credentials,
 * binding the owner's account with a pairing code, the accounts that count as the owner, who may
 * call it, its groups, its answers, the agent new chats start on, and disconnecting.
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
  const entry = entryRolesOf(bot, channel)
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

      <div className="k-groups kbc-page">
        {conn && entry && <HeldGrants bot={bot} page="channels" channelKey={channelKey} />}
        {mode === 'connections' ? (
          <Section
            label={t('channel.ownTitle', { name: bot.name, noun: thing })}
            foot={[help(channel), t('channel.oneBot', { noun: thing })].filter(Boolean).join(' ')}
          >
            <PlainRow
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
            </PlainRow>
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

        {conn &&
          (entry ? (
            <>
              <WhoSection bot={bot} channel={channel} entry={entry} />
              {channel.capabilities.group && (
                <GroupsSection bot={bot} channel={channel} entry={entry} />
              )}
              <AnswersSection bot={bot} channel={channel} />
              <AgentSection bot={bot} channel={channel} />
            </>
          ) : (
            <ChannelSectionsBeforeRoles bot={bot} channel={channel} />
          ))}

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
        description={channel.roles ? t('channel.pairNoteRoles') : t('channel.pairNote')}
        foot={rules}
      >
        {card}
      </Section>
    )
  }
  return (
    <Section
      label={channel.roles ? t('channel.accountsTitle') : t('channel.ownersTitle')}
      actions={
        !code && (
          <SetButton loading={busy} onClick={() => void newCode()}>
            {t('channel.repair')}
          </SetButton>
        )
      }
      foot={[
        channel.roles ? '' : t('channel.ownersFoot'),
        platform ? t('channel.unbindPlatform', { channel: name }) : '',
        code ? rules : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {conn.owners.map((owner) => (
        <PlainRow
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
        </PlainRow>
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

/**
 * Connects the Bot's own bot or app, with who may call it and the agent its chats start on, or
 * changes its credentials alone; a secret left empty is kept.
 */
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
  const bindChannel = useBotsStore((s) => s.bindChannel)
  const fields = channel.connection?.fields ?? []
  // Connecting again starts from what the owner chose the last time.
  const before = bot.channels?.[channel.channelKey]
  const [entry] = useState(() => (conn ? null : entryRolesOf(bot, channel)))
  const [access, setAccess] = useState<BotRoleChoices>(() => ({
    ...suggestedRoleAccess(entry?.roles ?? []),
    ...(entry && before ? { [BOT_OWNER_ROLE]: entry.accessOf(BOT_OWNER_ROLE) } : {}),
    ...before?.access,
  }))
  const [start, setStart] = useState<BotChatStart | null>(before?.start ?? null)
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
      // The choices are in place before the first message can come.
      if (entry) {
        await bindChannel(bot.id, channel.channelKey, {
          access: Object.fromEntries(
            entry.roles.map((role) => [role.id, access[role.id] ?? role.default]),
          ),
          start,
        })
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
        {entry && (
          <>
            <SettingsField label={t('channel.who.title')} hint={t('channel.who.foot')}>
              <RowGroup>
                <RoleRows
                  roles={entry.roles}
                  accessOf={(role) => access[role] ?? 'ignore'}
                  onChange={(role, next) => setAccess((prev) => ({ ...prev, [role]: next }))}
                />
              </RowGroup>
            </SettingsField>
            <SettingsField
              label={t('channel.agentModel')}
              hint={start?.agentId ? undefined : t('channel.sameAsBot')}
            >
              <StartAgentPicker bot={bot} start={start} onChange={setStart} />
            </SettingsField>
            <p className="kettu-sd__hint">{t('channel.speaksForYou')}</p>
          </>
        )}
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

/**
 * How answers go back: to those whose changes wait, shown to the owner first or not, unless every
 * answer stays in Kettu.
 */
function AnswersSection({ bot, channel }: { bot: BotView; channel: BotChannelView }) {
  const { t } = useTranslation('bots')
  const bindChannel = useBotsStore((s) => s.bindChannel)
  const binding = bot.channels?.[channel.channelKey]
  const bind = (patch: BotChannelBindingPatch) =>
    void bindChannel(bot.id, channel.channelKey, patch).catch(warn)
  const usual = channel.replyReview === false ? 'auto' : 'review_first'
  const mode = binding?.replyMode ?? usual
  const kept = mode === 'kettu_only'
  return (
    <Section label={t('channel.answersTitle')} foot={kept ? undefined : t('channel.answersFoot')}>
      <PlainRow name={t('channel.reviewAsked')}>
        <SettingSwitch
          label={t('channel.reviewAsked')}
          checked={mode === 'review_first'}
          disabled={kept}
          onChange={(on) => bind({ replyMode: on ? 'review_first' : 'auto' })}
        />
      </PlainRow>
      <PlainRow name={t('channel.keepAnswers')} line={t('channel.keepAnswersHint')}>
        <SettingSwitch
          label={t('channel.keepAnswers')}
          checked={kept}
          onChange={(on) => bind({ replyMode: on ? 'kettu_only' : usual })}
        />
      </PlainRow>
      {channel.capabilities.group && (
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
      )}
    </Section>
  )
}

/** The agent and model new chats start on, and the project a group's chats work in. */
function AgentSection({ bot, channel }: { bot: BotView; channel: BotChannelView }) {
  const { t } = useTranslation('bots')
  const bindChannel = useBotsStore((s) => s.bindChannel)
  const binding = bot.channels?.[channel.channelKey]
  const bind = (patch: BotChannelBindingPatch) =>
    void bindChannel(bot.id, channel.channelKey, patch).catch(warn)
  const start = binding?.start ?? null
  return (
    <Section label={t('channel.agentModel')}>
      <PlainRow
        name={t('channel.newChatsUse')}
        line={start?.agentId ? undefined : t('channel.sameAsBot')}
      >
        <StartAgentPicker bot={bot} start={start} onChange={(next) => bind({ start: next })} />
      </PlainRow>
      {channel.capabilities.group && (
        <PlainRow name={t('channel.where')}>
          <ProjectSelect
            bot={bot}
            project={binding?.project ?? null}
            onChange={(project) => bind({ project })}
          />
        </PlainRow>
      )}
    </Section>
  )
}
