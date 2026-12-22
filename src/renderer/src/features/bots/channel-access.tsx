// What each role on a channel may do: the table on the channel's page, where the roles a plugin
// update added wait for the owner to agree, the same table while connecting, and a group's own.

import { useState } from 'react'
import {
  BOT_ROLE_ACCESS,
  botRolesToAgree,
  type BotRoleAccess,
  type BotRoleChoices,
  type PluginBotChannelRole,
} from '@shared/bot-channel-roles'
import { isBotPrivate, type BotChannelView, type BotView } from '@shared/bots'
import { useTranslation } from 'react-i18next'
import { toast } from '@renderer/components/ui/toast'
import { SetButton, SettingSelect } from '@renderer/features/settings/controls'
import { RowGroup } from '@renderer/features/settings/rows'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from '@renderer/features/settings/settings-dialog'
import { errorMessage } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { roleChange, useRoleWords, type EntryRoles } from './channel-roles'
import { PlainRow, Section } from './entry-rows'

/** A group's role with no choice of its own. */
const AS_CHANNEL = 'channel'

function AccessSelect({
  label,
  role,
  value,
  held,
  grouped = false,
  onChange,
}: {
  label: string
  role: PluginBotChannelRole
  value: BotRoleAccess | typeof AS_CHANNEL
  /** Acting without asking waits for the user to confirm the entry. */
  held: boolean
  /** In a group, which may keep to what the channel gives the role. */
  grouped?: boolean
  onChange: (value: BotRoleAccess | typeof AS_CHANNEL) => void
}) {
  const { t } = useTranslation('bots')
  const choices = role.choices ?? BOT_ROLE_ACCESS
  return (
    <SettingSelect<BotRoleAccess | typeof AS_CHANNEL>
      label={label}
      value={value}
      className="kbc-access"
      // An entry on hold may ask first where the plugin offers no such choice.
      selected={value === AS_CHANNEL ? undefined : { label: t(`channel.access.${value}`) }}
      options={[
        ...(grouped ? [{ value: AS_CHANNEL, label: t('channel.groupSameShort') } as const] : []),
        ...choices.map((access) => {
          const waits = held && access === 'act'
          return {
            value: access,
            label: t(`channel.access.${access}`),
            hint: waits ? t('channel.accessHeld') : t(`channel.accessHints.${access}`),
            disabled: waits,
          }
        }),
      ]}
      onChange={onChange}
    />
  )
}

/** Each role with what it may do, as rows of a card. */
export function RoleRows({
  roles,
  held = false,
  accessOf,
  onChange,
}: {
  roles: readonly PluginBotChannelRole[]
  held?: boolean
  accessOf: (role: string) => BotRoleAccess
  onChange: (role: string, access: BotRoleAccess) => void
}) {
  const { title, description } = useRoleWords()
  return roles.map((role) => (
    <PlainRow key={role.id} name={title(role)} line={description(role) || undefined}>
      <AccessSelect
        label={title(role)}
        role={role}
        value={accessOf(role.id)}
        held={held}
        onChange={(access) => access !== AS_CHANNEL && onChange(role.id, access)}
      />
    </PlainRow>
  ))
}

/** Who may call the Bot here and what each may do. */
export function WhoSection({
  bot,
  channel,
  entry,
}: {
  bot: BotView
  channel: BotChannelView
  entry: EntryRoles
}) {
  const { t } = useTranslation('bots')
  const { title } = useRoleWords()
  const bindChannel = useBotsStore((s) => s.bindChannel)
  const save = (access: Record<string, BotRoleAccess>) =>
    void bindChannel(bot.id, channel.channelKey, roleChange(bot, channel, entry, access)).catch(
      (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }),
    )
  const waiting = botRolesToAgree(entry.roles, bot.channels?.[channel.channelKey])
  return (
    <Section
      label={t('channel.who.title')}
      actions={
        waiting.length > 1 && (
          <SetButton
            onClick={() =>
              save(Object.fromEntries(waiting.map((role) => [role.id, role.default] as const)))
            }
          >
            {t('channel.who.agreeAll')}
          </SetButton>
        )
      }
      foot={
        isBotPrivate(bot)
          ? t('channel.who.footPrivate', { name: bot.name })
          : entry.tellsNobodyApart
            ? t('channel.who.footNobody')
            : t('channel.who.foot')
      }
    >
      {waiting.map((role) => {
        const now = entry.accessOf(role.id)
        return (
          <PlainRow
            key={role.id}
            name={t('channel.who.added', {
              role: title(role),
              access: t(`channel.access.${role.default}`),
            })}
            line={
              now === role.default
                ? t('channel.who.addedSame')
                : t('channel.who.addedNow', { access: t(`channel.access.${now}`) })
            }
          >
            <span className="kbc-agree">
              <SetButton onClick={() => save({ [role.id]: 'ignore' })}>
                {t('channel.who.refuse')}
              </SetButton>
              <SetButton variant="primary" onClick={() => save({ [role.id]: role.default })}>
                {t('channel.who.agree')}
              </SetButton>
            </span>
          </PlainRow>
        )
      })}
      <RoleRows
        roles={entry.roles.filter((role) => !waiting.includes(role))}
        held={entry.held}
        accessOf={entry.accessOf}
        onChange={(role, access) => save({ [role]: access })}
      />
    </Section>
  )
}

/** A group's or a repository's own choices, each role as the channel until the owner sets it. */
export function GroupAccessDialog({
  bot,
  channel,
  entry,
  group,
  onClose,
}: {
  bot: BotView
  channel: BotChannelView
  entry: EntryRoles
  group: { chatId: string; title: string }
  onClose: () => void
}) {
  const { t } = useTranslation('bots')
  const { title } = useRoleWords()
  const bindChannel = useBotsStore((s) => s.bindChannel)
  const kept = bot.channels?.[channel.channelKey]?.chatAccess?.[group.chatId]
  const [own, setOwn] = useState<Partial<BotRoleChoices>>(() => ({ ...kept }))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const changes = Object.fromEntries(
    entry.roles
      .filter((role) => own[role.id] !== kept?.[role.id])
      .map((role) => [role.id, own[role.id] ?? null]),
  )

  const save = async () => {
    setBusy(true)
    setError(null)
    try {
      if (Object.keys(changes).length > 0) {
        await bindChannel(bot.id, channel.channelKey, {
          chatAccess: { [group.chatId]: changes },
        })
      }
      onClose()
    } catch (e) {
      setError(errorMessage(e))
      setBusy(false)
    }
  }

  return (
    <SettingsDialogContent>
      <SettingsDialogHeader title={t('channel.groupAccessTitle', { group: group.title })} />
      <SettingsDialogBody>
        <RowGroup>
          {entry.roles.map((role) => {
            const mine = own[role.id]
            return (
              <PlainRow
                key={role.id}
                name={title(role)}
                line={t('channel.groupChannel', {
                  access: t(`channel.access.${entry.accessOf(role.id)}`),
                })}
              >
                <AccessSelect
                  label={title(role)}
                  role={role}
                  value={
                    mine === undefined ? AS_CHANNEL : entry.held && mine === 'act' ? 'ask' : mine
                  }
                  held={entry.held}
                  grouped
                  onChange={(access) =>
                    setOwn((now) => ({
                      ...now,
                      [role.id]: access === AS_CHANNEL ? undefined : access,
                    }))
                  }
                />
              </PlainRow>
            )
          })}
        </RowGroup>
        {error && (
          <p role="alert" className="kettu-sd__error">
            {error}
          </p>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter
        start={
          entry.roles.some((role) => own[role.id] !== undefined) && (
            <SetButton variant="ghost" onClick={() => setOwn({})}>
              {t('channel.groupReset')}
            </SetButton>
          )
        }
      >
        <SetButton variant="ghost" onClick={onClose}>
          {t('channel.cancel')}
        </SetButton>
        <SetButton variant="primary" loading={busy} onClick={() => void save()}>
          {t('channel.save')}
        </SetButton>
      </SettingsDialogFooter>
    </SettingsDialogContent>
  )
}
