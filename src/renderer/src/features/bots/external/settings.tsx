// The settings of an external Bot. What its assistant is, may do and remembers is set at the
// service, so of the pages other Bots have it keeps the ones about its place in Kettu.

import { useEffect, useState, type ReactNode } from 'react'
import { ArrowUpRight01Icon, PlugSocketIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { normalizeBotCollab, normalizeBotNotify, type BotNotify, type BotView } from '@shared/bots'
import {
  EXTERNAL_LINKS,
  EXTERNAL_NAMES,
  externalTrouble,
  type ExternalBotAccount,
  type ExternalColor,
} from '@shared/external-bots'
import { Icon } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import { LinkButton, Pill, SetButton, SettingSwitch } from '@renderer/features/settings/controls'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { GroupNote, RowGroup } from '@renderer/features/settings/rows'
import { clockTime, daysBefore, mediumAgo, monthDayTime } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { refreshExternalBot, updateExternalBot } from '@renderer/stores/external-bots'
import { closeBotManage, openNewSession } from '@renderer/stores/view'
import { BotAvatar } from '../bot-avatar'
import { PlainRow, Section } from '../entry-rows'
import { useExternalStatus, useReceives, useRetry } from './account'
import { DisconnectDialog } from './disconnect-dialog'
import { ExternalFace } from './mark'
import type { ExternalSettingsPageId } from './settings-pages'
import { useExternalOptions } from './sign-in'
import { SignInAgainDialog } from './sign-in-dialog'
import { ColorSwatches } from './swatches'

interface PageProps {
  bot: BotView
  account: ExternalBotAccount
  home: string | null
  homeName: string
  homePlatform: string
}

/** How the account does, beside the name and handle. */
export function ExternalIdentityState({ bot }: { bot: BotView }) {
  const { label } = useExternalStatus(bot, false)
  return <span className="kbs-state">{label}</span>
}

export function ExternalSettings({
  page,
  identity,
  description,
  ...props
}: PageProps & {
  page: ExternalSettingsPageId
  /** The name and handle, and the line that says what the Bot is for, as every Bot has them. */
  identity: ReactNode
  description: ReactNode
}) {
  switch (page) {
    case 'role':
      return (
        <>
          {identity}
          <ColorGroup {...props} />
          {description}
        </>
      )
    case 'agent':
      return <ConnectionPage {...props} />
    case 'bots':
      return <OtherBotsPage {...props} />
    case 'notifications':
      return <NotificationsPage {...props} />
    case 'computer':
      return <ComputerPage {...props} />
    case 'lifecycle':
      return <LifecyclePage {...props} />
  }
}

const warn = (error: unknown): void => {
  toast(errorMessage(error), undefined, { tone: 'warning' })
}

function ColorGroup({ bot, account }: PageProps) {
  const { t } = useTranslation('bots')
  const [wanted, setWanted] = useState<ExternalColor | null>(null)
  const change = (color: ExternalColor): void => {
    setWanted(color)
    void updateExternalBot({ botId: bot.id, color })
      .catch(warn)
      .finally(() => setWanted(null))
  }
  return (
    <RowGroup>
      <PlainRow name={t('external.settings.color')} line={t('external.settings.colorNote')}>
        <ColorSwatches
          value={wanted ?? account.color ?? null}
          label={t('external.settings.color')}
          onChange={change}
        />
      </PlainRow>
    </RowGroup>
  )
}

function ConnectionPage({ bot, account, home, homeName }: PageProps) {
  const { t } = useTranslation('bots')
  const { provider } = account
  const service = EXTERNAL_NAMES[provider]
  const [signingIn, setSigningIn] = useState(false)
  const { busy, retry } = useRetry(bot.id)
  const [receives, setReceives] = useReceives(bot)
  const { options } = useExternalOptions(home, provider)
  const trouble = externalTrouble(bot)
  const { accountName = null, syncedAt = null } = bot.externalState ?? {}

  useEffect(() => {
    // The time it was last in step moves on without a word to the window.
    void refreshExternalBot(bot.id).catch(() => undefined)
  }, [bot.id])

  return (
    <>
      <Section label={t('external.settings.account')}>
        <PlainRow
          lead={
            <span className="kxb-tile">
              <ExternalFace provider={provider} away={trouble !== null} />
            </span>
          }
          name={
            <>
              {t(`external.account.${provider}`)}
              <Pill
                tone={
                  trouble === null ? 'success' : trouble === 'signed_out' ? 'warning' : 'neutral'
                }
              >
                {t(
                  trouble === null
                    ? 'external.status.ready'
                    : trouble === 'signed_out'
                      ? 'external.status.signedOut'
                      : 'external.status.unreachable',
                )}
              </Pill>
            </>
          }
          line={[
            ...(accountName ? [accountName] : []),
            t('external.settings.signedInOn', { host: homeName }),
            ...(syncedAt ? [t('external.settings.synced', { when: mediumAgo(syncedAt) })] : []),
          ].join(t('external.settings.sep'))}
        >
          {trouble === 'unreachable' && (
            <SetButton disabled={busy} onClick={retry}>
              {t('external.away.retry')}
            </SetButton>
          )}
          <SetButton
            variant={trouble === 'signed_out' ? 'primary' : 'secondary'}
            onClick={() => setSigningIn(true)}
          >
            {t(provider === 'cue' ? 'external.settings.newKey' : 'external.away.signIn')}
          </SetButton>
        </PlainRow>
        <PlainRow
          name={t('external.panel.receive')}
          line={t('external.settings.receiveNote', { name: service })}
        >
          <SettingSwitch
            label={t('external.panel.receive')}
            checked={receives}
            onChange={setReceives}
          />
        </PlainRow>
      </Section>
      <Section label={t(`external.settings.via.${provider === 'muse' ? 'program' : 'way'}`)}>
        <PlainRow
          lead={<Icon icon={PlugSocketIcon} size={16} />}
          name={
            <>
              {provider === 'muse'
                ? `mused ${options?.muse?.version ?? ''}`.trim()
                : t(`external.settings.through.${provider}`)}
              <Pill tone={provider === 'cue' ? 'success' : 'neutral'}>
                {t(`external.kind.${provider}`)}
              </Pill>
            </>
          }
          line={t(`external.settings.throughNote.${provider}`, { host: homeName })}
        />
      </Section>
      <Section label={t('external.settings.there', { name: service })}>
        <PlainRow
          name={t('external.settings.rights')}
          line={t('external.settings.rightsNote', { name: service })}
        >
          <LinkButton
            href={EXTERNAL_LINKS[provider]}
            icon={<Icon icon={ArrowUpRight01Icon} size={14} />}
          >
            {t(`external.settings.open.${provider}`)}
          </LinkButton>
        </PlainRow>
      </Section>
      <SignInAgainDialog
        bot={bot}
        provider={provider}
        hostId={home}
        open={signingIn}
        onOpenChange={setSigningIn}
      />
    </>
  )
}

function OtherBotsPage({ bot, account }: PageProps) {
  const { t } = useTranslation('bots')
  const byId = useBotsStore((s) => s.byId)
  const update = useBotsStore((s) => s.update)
  const [busy, setBusy] = useState<string | null>(null)
  const service = EXTERNAL_NAMES[account.provider]
  const allowed = account.handoffAllowed ?? []

  const revoke = (botId: string): void => {
    setBusy(botId)
    void updateExternalBot({ botId: bot.id, revokeHandoff: botId })
      .catch(warn)
      .finally(() => setBusy(null))
  }

  return (
    <>
      <section className="k-group">
        <RowGroup>
          <PlainRow
            name={t('external.settings.accept')}
            line={t(`external.settings.acceptNote.${account.provider}`)}
          >
            <SettingSwitch
              label={t('external.settings.accept')}
              checked={normalizeBotCollab(bot.collab).acceptHandoffs}
              onChange={(on) => void update(bot.id, { collab: { acceptHandoffs: on } }).catch(warn)}
            />
          </PlainRow>
        </RowGroup>
        <GroupNote>{t('external.settings.oneWay', { name: service })}</GroupNote>
      </section>
      {allowed.length > 0 && (
        <Section
          label={t('external.settings.allowed')}
          description={t('external.settings.allowedNote')}
        >
          {allowed.map(({ botId, at }) => {
            const other = byId[botId]
            const name = other?.name ?? t('collab.goneBot')
            return (
              <PlainRow
                key={botId}
                lead={
                  <BotAvatar
                    avatar={other?.avatar ?? { kind: 'monogram', text: '?', palette: 'slate' }}
                    name={name}
                    botId={botId}
                    size={28}
                  />
                }
                name={name}
                line={t('external.settings.allowedAt', { when: whenOf(at, t) })}
              >
                <SetButton disabled={busy === botId} onClick={() => revoke(botId)}>
                  {t('external.settings.askAgain')}
                </SetButton>
              </PlainRow>
            )
          })}
        </Section>
      )}
    </>
  )
}

function whenOf(at: number, t: ReturnType<typeof useTranslation<'bots'>>['t']): string {
  return daysBefore(at) === 0
    ? t('external.settings.today', { time: clockTime(at) })
    : monthDayTime(at)
}

const NOTIFY = ['waiting', 'done', 'failed'] as const satisfies readonly (keyof BotNotify)[]

function NotificationsPage({ bot }: PageProps) {
  const { t } = useTranslation('bots')
  const update = useBotsStore((s) => s.update)
  const notify = normalizeBotNotify(bot.notify)
  return (
    <RowGroup>
      {NOTIFY.map((kind) => (
        <PlainRow
          key={kind}
          name={t(`external.settings.notify.${kind}`)}
          line={t(`external.settings.notifyNote.${kind}`)}
        >
          <SettingSwitch
            label={t(`external.settings.notify.${kind}`)}
            checked={notify[kind]}
            onChange={(on) => void update(bot.id, { notify: { [kind]: on } }).catch(warn)}
          />
        </PlainRow>
      ))}
    </RowGroup>
  )
}

function ComputerPage({ homeName, homePlatform }: PageProps) {
  const { t } = useTranslation('bots')
  return (
    <section className="k-group">
      <RowGroup>
        <PlainRow
          lead={<HostIcon platform={homePlatform} className="size-4" />}
          name={homeName}
          line={t('external.settings.homeHolds')}
        />
      </RowGroup>
      <GroupNote>{t('external.settings.homeStays')}</GroupNote>
    </section>
  )
}

function LifecyclePage({ bot, account }: PageProps) {
  const { t } = useTranslation('bots')
  const setPaused = useBotsStore((s) => s.setPaused)
  const [disconnecting, setDisconnecting] = useState(false)
  const name = EXTERNAL_NAMES[account.provider]
  return (
    <>
      <RowGroup>
        <PlainRow
          name={t(bot.paused ? 'external.settings.paused' : 'pause')}
          line={t(bot.paused ? 'external.settings.pausedNote' : 'external.settings.pauseNote', {
            name,
          })}
        >
          <SetButton onClick={() => void setPaused(bot.id, !bot.paused).catch(warn)}>
            {bot.paused ? t('resume') : t('pause')}
          </SetButton>
        </PlainRow>
        <PlainRow
          name={t('external.settings.disconnect')}
          line={t('external.settings.disconnectNote', { name })}
        >
          <SetButton onClick={() => setDisconnecting(true)}>
            {t('external.settings.disconnectOpen')}
          </SetButton>
        </PlainRow>
      </RowGroup>
      <DisconnectDialog
        bot={bot}
        open={disconnecting}
        onOpenChange={setDisconnecting}
        onDeleted={() => {
          closeBotManage()
          openNewSession(null, null)
        }}
      />
    </>
  )
}
