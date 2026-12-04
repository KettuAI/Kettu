// A Bot's chat channels in Manage > Entries: a row for each channel it uses, the menu that connects
// another, and a channel's own page with the Bot's own bot or app, the pairing code and the
// accounts that count as the owner. Groups, reply modes and the agent a chat starts on come later.

import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import {
  Add01Icon,
  ArrowRight01Icon,
  Copy01Icon,
  Plug01Icon,
  RefreshIcon,
  Store01Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import {
  botChannelConnection,
  channelModeOf,
  formatChannelHowToAsk,
  type BotChannelBinding,
  type BotChannelConnectionView,
  type BotChannelView,
  type BotGrantLevel,
  type BotPairingCode,
  type BotView,
} from '@shared/bots'
import { pluginText, type PluginTexts } from '@shared/plugins'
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
import { Dialog } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { openPlugin } from '@renderer/features/marketplace/plugin-hooks'
import { TurnDots } from '@renderer/features/session/turn-dots'
import {
  DangerButton,
  SetButton,
  SettingSelect,
  SettingSwitch,
} from '@renderer/features/settings/controls'
import { EmptyRow, GroupLabel, GroupNote, RowGroup } from '@renderer/features/settings/rows'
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
import { errorMessage } from '@renderer/lib/host'
import { useBackLayersStore } from '@renderer/stores/back-layers'
import { useBotsStore } from '@renderer/stores/bots'
import { useOverlayStore } from '@renderer/stores/overlays'
import { closeBotManage, openMarketplace } from '@renderer/stores/view'
import { useBotChannels } from './bot-page-model'

const LEVELS = ['read', 'write', 'commands'] as const satisfies readonly BotGrantLevel[]
type Level = (typeof LEVELS)[number]
type T = TFunction<'bots'>

/** Whether a Bot uses a channel: it has its own bot there, or the channel is on for it. */
function usesChannel(bot: BotView, channel: BotChannelView): boolean {
  if (bot.channels?.[channel.channelKey]?.enabled) return true
  return channelModeOf(channel) === 'connections' && !!botChannelConnection(channel, bot.id)
}

function warn(error: unknown): void {
  toast(errorMessage(error), undefined, { tone: 'warning' })
}

function openPluginPage(pluginId: string): void {
  closeBotManage()
  openPlugin(pluginId, 'plugins')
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
  children,
}: {
  lead: ReactNode
  name: ReactNode
  line?: ReactNode
  children?: ReactNode
}) {
  return (
    <div className="k-row">
      <div className="ui-sg-row kbg-row">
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

/** A group on a channel's page: its head, its card and the line under it. */
function Section({
  label,
  description,
  actions,
  foot,
  children,
}: {
  label: string
  description?: ReactNode
  actions?: ReactNode
  foot?: ReactNode
  children: ReactNode
}) {
  return (
    <section aria-label={label} className="k-group">
      <GroupLabel group={{ id: label, label, description, actions }} />
      <RowGroup>{children}</RowGroup>
      {foot && <GroupNote>{foot}</GroupNote>}
    </section>
  )
}

/** The rows of the channels a Bot uses, then the row that connects another. */
export function ChannelEntryRows({
  bot,
  homeName,
  onOpen,
}: {
  bot: BotView
  homeName: string
  onOpen: (channelKey: string) => void
}) {
  const { t, title, shown } = useWords()
  const channels = useBotChannels(bot.id)
  const bindChannel = useBotsStore((s) => s.bindChannel)
  const bind = (channel: BotChannelView, binding: Partial<BotChannelBinding>) =>
    void bindChannel(bot.id, channel.channelKey, binding).catch(warn)

  return (
    <RowGroup>
      {channels
        .filter((channel) => usesChannel(bot, channel))
        .map((channel) => {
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
                <SetButton onClick={() => openPluginPage(channel.pluginId)}>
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
                <SetButton onClick={() => openPluginPage(channel.pluginId)}>
                  {t('manage.channelSetup')}
                </SetButton>
              </LeadRow>
            )
          }
          if (mode === 'connections' && !conn) {
            return (
              <LeadRow
                key={channel.channelKey}
                lead={lead}
                name={name}
                line={t('channel.connectOwn')}
              >
                <SetButton onClick={() => onOpen(channel.channelKey)}>
                  {t('channel.connect')}
                </SetButton>
              </LeadRow>
            )
          }
          const parts = conn
            ? [
                shown(conn),
                ...(channel.capabilities.pairing !== false
                  ? [conn.owners.length > 0 ? t('channel.paired') : t('channel.notPaired')]
                  : []),
                trouble(conn, t) ?? chatsLine(channel, t),
              ]
            : [formatChannelHowToAsk(channel.howToAsk, bot.handle), t('channel.perThing')]
          const level: Level = binding?.maxLevel ?? 'read'
          return (
            <LeadRow key={channel.channelKey} lead={lead} name={name} line={parts.join(' · ')}>
              <span className="kbm-pair">
                <SettingSelect
                  label={t('manage.channelLevel', { name })}
                  value={level}
                  className="kbm-select"
                  options={LEVELS.map((value) => ({
                    value,
                    label: t(`manage.channelMax.${value}`),
                  }))}
                  onChange={(maxLevel) => bind(channel, { maxLevel })}
                />
                <SettingSwitch
                  label={t('manage.channelEnabled', { name })}
                  checked={binding?.enabled === true}
                  onChange={(enabled) => bind(channel, { enabled })}
                />
                {conn && (
                  <button
                    type="button"
                    className="kbc-chev"
                    aria-label={t('channel.open', { name })}
                    onClick={() => onOpen(channel.channelKey)}
                  >
                    <Icon icon={ArrowRight01Icon} size={14} />
                  </button>
                )}
              </span>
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
  const bindChannel = useBotsStore((s) => s.bindChannel)
  const [open, setOpen] = useState(false)

  const pick = (channel: BotChannelView) => {
    setOpen(false)
    const mode = channelModeOf(channel)
    if (mode === 'legacy') return openPluginPage(channel.pluginId)
    if (mode === 'connections') return onOpen(channel.channelKey)
    if (!bot.channels?.[channel.channelKey]?.enabled) {
      void bindChannel(bot.id, channel.channelKey, { enabled: true }).catch(warn)
    }
  }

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
          <Icon icon={Add01Icon} size={15} />
          {t('channel.add')}
        </button>
        <Popover open={open} onClose={() => setOpen(false)} side="top" className="kbc-pop">
          <div role="menu" aria-label={t('channel.pickTitle')}>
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
                closeBotManage()
                openMarketplace({ tab: 'plugins' })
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
  const { t, title, noun, help, shown } = useWords()
  const channel = useBotChannels(bot.id).find((item) => item.channelKey === channelKey)
  const bindChannel = useBotsStore((s) => s.bindChannel)
  const testChannel = useBotsStore((s) => s.testChannel)
  const disconnectChannel = useBotsStore((s) => s.disconnectChannel)
  const [editing, setEditing] = useState(false)
  const [testing, setTesting] = useState(false)
  const [leaving, setLeaving] = useState(false)

  // Esc goes back to Entries first; capturing it keeps the settings' own Esc from leaving them.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const el = event.target as HTMLElement | null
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

  const entries = t('manage.pages.entries')
  if (!channel) {
    return (
      <>
        <Crumb label={entries} onBack={onBack} />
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

  const problem = conn ? trouble(conn, t) : null
  const status = !conn ? (
    <span>{t('channel.notConnected')}</span>
  ) : problem ? (
    <span className="kbc-problem" data-warn={conn.conflict || conn.state === 'error' || undefined}>
      {problem}
    </span>
  ) : (
    <span className="kbc-online">
      <span className="kbc-online__dot" aria-hidden />
      {t('channel.connectedAs', { label: shown(conn) })}
    </span>
  )

  return (
    <>
      <Crumb label={entries} here={name} onBack={onBack} />
      <div className="kbc-hero">
        <span className="kbc-hero__icon" aria-hidden>
          <ChannelIcon channel={channel} size={24} />
        </span>
        <div className="kbc-hero__main">
          <div className="kbc-hero__title">{name}</div>
          <div className="kbc-hero__line">
            {status}
            {conn && pairs && (
              <>
                <span aria-hidden>·</span>
                <span>{conn.owners.length > 0 ? t('channel.paired') : t('channel.notPaired')}</span>
              </>
            )}
          </div>
        </div>
        {conn && (
          <div className="kbc-hero__end">
            <SetButton loading={testing} onClick={() => void test()}>
              {t('channel.test')}
            </SetButton>
            <SettingSwitch
              label={t('manage.channelEnabled', { name })}
              checked={binding?.enabled === true}
              onChange={(enabled) => void bindChannel(bot.id, channelKey, { enabled }).catch(warn)}
            />
          </div>
        )}
      </div>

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
                    ? t('channel.changeField', { field: fields[0]!.title })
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
                    <SetButton onClick={() => openPluginPage(channel.pluginId)}>
                      {t('channel.update')}
                    </SetButton>
                  ) : undefined
                }
              />
            </div>
          </Section>
        )}

        {conn && pairs && <OwnerSection bot={bot} channel={channel} conn={conn} />}

        {conn && (
          <Section label={t('channel.leaveTitle')}>
            <div className="k-row">
              <div className="ui-sg-row">
                <span className="ui-sg-label">
                  <b>{t('channel.leave', { name: bot.name, channel: name })}</b>
                  <small>{t('channel.leaveHint', { noun: thing, channel: name })}</small>
                </span>
                <span className="ui-sg-control">
                  <DangerButton onClick={() => setLeaving(true)}>
                    {t('channel.leaveButton')}
                  </DangerButton>
                </span>
              </div>
            </div>
          </Section>
        )}
      </div>

      <Dialog open={editing} onOpenChange={(next) => !next && setEditing(false)}>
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

      <AlertDialog open={leaving} onOpenChange={setLeaving}>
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
              onClick={() => void disconnectChannel(bot.id, channelKey).catch(warn)}
            >
              {t('channel.leaveConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

function Crumb({ label, here, onBack }: { label: string; here?: string; onBack: () => void }) {
  return (
    <nav className="kbc-crumb" aria-label={label}>
      <button type="button" onClick={onBack}>
        {label}
      </button>
      {here && (
        <>
          <Icon icon={ArrowRight01Icon} size={13} />
          <b>{here}</b>
        </>
      )}
    </nav>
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
  const { t } = useTranslation('bots')
  const shownFields = (channel.connection?.fields ?? []).filter(
    (field) => field.type !== 'secret' && field.type !== 'select' && conn.fields[field.key],
  )
  return (
    <>
      {shownFields.map((field) => (
        <span key={field.key}>
          {field.title} <span className="kbc-mono">{conn.fields[field.key]}</span>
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
            {t('channel.step2')} <code>{command}</code>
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
  const { t, title, noun, help } = useWords()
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
              label={field.title}
              htmlFor={field.type === 'select' ? undefined : id}
              hint={secretKept ? t('channel.secretKept') : field.description}
            >
              {field.type === 'select' ? (
                <SettingSelect
                  label={field.title}
                  value={values[field.key] ?? ''}
                  options={(field.options ?? []).map((option) => ({
                    value: option.value,
                    label: option.title,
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
        <p className="kbc-dialog-note">{t('channel.dialogNote', { home: homeName })}</p>
        {error && (
          <p role="alert" className="kbc-dialog-error">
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
