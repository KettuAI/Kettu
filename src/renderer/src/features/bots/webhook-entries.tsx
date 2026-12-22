// A Bot's webhook entries in its settings' Entries: a row for each, a page for one (its address and
// signing, what it does, where and how far, its callback and the calls it got), a page to add one,
// and the dialog that shows a secret, once, right after it is made.

import { useEffect, useId, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import {
  Add01Icon,
  ArrowLeft01Icon,
  Copy01Icon,
  InformationCircleIcon,
  RefreshIcon,
  Tick02Icon,
  WebhookIcon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import {
  BOT_WEBHOOK_AUTH_HEADER_CHARS,
  BOT_WEBHOOK_AUTH_MODES,
  BOT_WEBHOOK_HTTP_STATUS,
  BOT_WEBHOOK_IDLE_MINUTES,
  BOT_WEBHOOK_INSTRUCTION_CHARS,
  BOT_WEBHOOK_NAME_CHARS,
  BOT_WEBHOOK_SESSIONS_MAX,
  BOT_WEBHOOK_SESSION_KEY_CHARS,
  BOT_WEBHOOK_URL_CHARS,
  botAccessOfLevel,
  botGrantHold,
  botWebhookCeiling,
  isBotPrivate,
  type BotChannelProject,
  type BotView,
  type BotWebhook,
  type BotWebhookAuthMode,
  type BotWebhookDelivery,
} from '@shared/bots'
import { Icon, Popover } from '@renderer/components/affect/app-shell'
import { eventOriginTarget } from '@renderer/lib/affect-popover'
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
import { DialogSub } from '@renderer/components/ui/dialog-parts'
import { toast } from '@renderer/components/ui/toast'
import {
  ControlError,
  DangerButton,
  Pill,
  SetButton,
  SetInput,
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
  DIALOG_MONO_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from '@renderer/features/settings/settings-dialog'
import { clockTime, daysBefore, monthDay, monthDayTime } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { onHost } from '@renderer/lib/host-paths'
import { relayHostLabel } from '@shared/remote/relay-ui-model'
import { isWeb } from '@renderer/lib/platform'
import { useBackLayersStore } from '@renderer/stores/back-layers'
import { useBotWebhookCalls } from '@renderer/stores/bot-pages'
import { useBotsStore } from '@renderer/stores/bots'
import { useOverlayStore } from '@renderer/stores/overlays'
import { useSettingsStore } from '@renderer/stores/settings'
import { openSession, openSettingsRow } from '@renderer/stores/view'
import { Fact, PlainRow, Section } from './channel-entries'
import { grantedProjects, projectKey } from './channel-view'
import { PlaceMark } from './grant-rows'
import { LoadOlder } from './load-older'
import { hostKeepsWebhookSessions } from '@shared/project-menu'
import { useProjectHostVersion } from '@renderer/features/sidebar/project-menu-model'

/** A secret just made, with the address and verification mode it belongs to. */
export interface MadeSecret {
  url: string
  secret: string
  authMode: BotWebhookAuthMode
  authHeader?: string
}

function warn(error: unknown): void {
  toast(errorMessage(error), undefined, { tone: 'warning' })
}

function hookUrl(bot: BotView, hook: BotWebhook): string | null {
  return bot.webhookBaseUrl ? `${bot.webhookBaseUrl}${hook.id}` : null
}

function useCallTime() {
  const { t } = useTranslation('bots')
  return (at: number) => {
    const days = daysBefore(at)
    if (days === 0) return t('manage.webhookAtToday', { time: clockTime(at) })
    if (days === 1) return t('manage.webhookAtYesterday', { time: clockTime(at) })
    return monthDayTime(at)
  }
}

/** Each webhook as a row with its state and a chevron to its page, then ingress selector & New webhook. */
export function WebhookRows({
  bot,
  home = null,
  onOpen,
  onNew,
}: {
  bot: BotView
  home?: string | null
  onOpen: (id: string) => void
  onNew: () => void
}) {
  const { t } = useTranslation('bots')
  const hooks = bot.webhooks ?? []
  const ownRelays = useSettingsStore((s) => s.settings.remote.ownRelays)
  const webhookRelayId = useSettingsStore((s) => s.settings.remote.webhookRelayId)
  const showRelayStatus =
    !isWeb && home === null && (ownRelays.length >= 2 || webhookRelayId !== null)
  // A private Bot turns every call away, whatever each hook's own switch says.
  const off = isBotPrivate(bot)

  const selectedRelay = webhookRelayId
    ? ownRelays.find((entry) => entry.id === webhookRelayId)
    : null
  const relayLabel = selectedRelay
    ? selectedRelay.name?.trim()
      ? `${selectedRelay.name.trim()} (${relayHostLabel(selectedRelay.url)})`
      : relayHostLabel(selectedRelay.url)
    : t('manage.webhookRelayAuto')

  return (
    <RowGroup>
      {showRelayStatus && (
        <PlainRow
          name={t('manage.webhookRelayName')}
          line={t('manage.webhookRelayConnectedVia', { relay: relayLabel })}
        >
          <SetButton
            variant="ghost"
            size="sm"
            onClick={() => openSettingsRow('remote', null, 'webhook-relay')}
          >
            {t('manage.webhookRelayChangeInSettings')}
          </SetButton>
        </PlainRow>
      )}
      {hooks.map((hook) => (
        <div key={hook.id} className="k-row">
          <ItemRow
            item={`hook:${hook.id}`}
            label={t('manage.webhookOpen', { name: hook.name })}
            tile={<Icon icon={WebhookIcon} size={16} />}
            name={hook.name}
            right={off ? <Fact>{t('collab.entryOff')}</Fact> : <HookState hook={hook} />}
            onOpen={() => onOpen(hook.id)}
          >
            <ItemLine>
              {off
                ? t('collab.privateEntry')
                : [
                    t('manage.webhookWhen', { instruction: hook.instruction }),
                    ...(hook.callbackUrl ? [t('manage.webhookCalledBack')] : []),
                  ].join(' · ')}
            </ItemLine>
          </ItemRow>
        </div>
      ))}
      {bot.webhookBaseUrl ? (
        <div className="k-row kbg-add">
          <button type="button" className="kbg-add__row" onClick={onNew}>
            <span className="kbg-add__fill" aria-hidden />
            <Icon icon={Add01Icon} size={15} />
            <span>{t('manage.webhookAdd')}</span>
            {bot.webhookSource === 'own-relay' && (
              <Pill tone="primary" className="ml-auto">
                {t('manage.webhookSelfHostedRelay')}
              </Pill>
            )}
          </button>
        </div>
      ) : bot.webhookUnavailable === 'own_relay_upgrade_required' ? (
        <div className="k-row">
          <EmptyRow
            title={t('manage.webhookRelayUpgrade')}
            hint={t('manage.webhookRelayUpgradeHint')}
          />
        </div>
      ) : (
        <div className="k-row">
          <EmptyRow title={t('manage.webhookSignIn')} hint={t('manage.webhookSignInHint')} />
        </div>
      )}
    </RowGroup>
  )
}

function HookState({ hook }: { hook: BotWebhook }) {
  const { t } = useTranslation('bots')
  return hook.enabled ? (
    <Pill tone="success">{t('manage.webhookStateOn')}</Pill>
  ) : (
    <Fact>{t('manage.webhookStateOff')}</Fact>
  )
}

/** Goes back with Esc while nothing else on the page wants it, as a channel's page does. */
function useEscBack(onBack: () => void) {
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
}

function blurOnEnter(event: ReactKeyboardEvent<HTMLInputElement>) {
  if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur()
}

/** The project a webhook's work runs in, or the Bot's own space. */
function ProjectSelect({
  bot,
  value,
  fullWidth,
  onChange,
}: {
  bot: BotView
  value: BotChannelProject | null
  fullWidth?: boolean
  onChange: (project: BotChannelProject | null) => void
}) {
  const { t } = useTranslation('bots')
  const home = useBotsStore((s) => s.homes[bot.id] ?? null)
  const projects = grantedProjects(bot, value ?? undefined)
  return (
    <SettingSelect
      label={t('manage.webhookProject')}
      value={value ? projectKey(value) : ''}
      fullWidth={fullWidth}
      className={fullWidth ? undefined : 'kbm-select'}
      options={[
        { value: '', label: t('manage.webhookProjectNone', { name: bot.name }) },
        ...projects.map((project) => ({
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
      onChange={(key) => onChange(projects.find((project) => projectKey(project) === key) ?? null)}
    />
  )
}

function idleLabel(t: TFunction<'bots'>, minutes: number): string {
  if (minutes === 0) return t('manage.webhookSessionIdleNever')
  if (minutes < 60) return t('manage.webhookSessionIdleMinutes', { count: minutes })
  if (minutes < 24 * 60) return t('manage.webhookSessionIdleHours', { count: minutes / 60 })
  return t('manage.webhookSessionIdleDays', { count: minutes / (24 * 60) })
}

function AuthModeSelect({
  value,
  fullWidth,
  onChange,
}: {
  value: BotWebhookAuthMode
  fullWidth?: boolean
  onChange: (mode: BotWebhookAuthMode) => void
}) {
  const { t } = useTranslation('bots')
  return (
    <SettingSelect
      label={t('manage.webhookAuthMode')}
      value={value}
      fullWidth={fullWidth}
      className={fullWidth ? undefined : 'kbm-select'}
      options={BOT_WEBHOOK_AUTH_MODES.map((mode) => ({
        value: mode,
        label: t(`manage.webhookAuthModes.${mode}`),
      }))}
      onChange={onChange}
    />
  )
}

/** One webhook's page under Entries. */
export function WebhookPage({
  bot,
  hookId,
  homeName,
  onBack,
  onSecret,
}: {
  bot: BotView
  hookId: string
  homeName: string
  onBack: () => void
  onSecret: (made: MadeSecret) => void
}) {
  const { t } = useTranslation('bots')
  const updateWebhook = useBotsStore((s) => s.updateWebhook)
  const confirmGrant = useBotsStore((s) => s.confirmGrant)
  const rotateWebhook = useBotsStore((s) => s.rotateWebhook)
  const removeWebhook = useBotsStore((s) => s.removeWebhook)
  const hook = (bot.webhooks ?? []).find((item) => item.id === hookId)
  const { items: deliveries, load: loadOlder } = useBotWebhookCalls(bot, hookId)
  const home = useBotsStore((s) => s.homes[bot.id] ?? null)
  const keepsSessions = hostKeepsWebhookSessions(useProjectHostVersion(home))
  const callTime = useCallTime()
  const [name, setName] = useState(hook?.name ?? '')
  const [instruction, setInstruction] = useState(hook?.instruction ?? '')
  const [authHeader, setAuthHeader] = useState<string | null>(null)
  const [callback, setCallback] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<'rotate' | 'remove' | null>(null)
  const [busy, setBusy] = useState(false)
  useEscBack(onBack)

  const entries = t('manage.pages.webhooks')
  if (!hook) {
    return (
      <>
        <button type="button" onClick={onBack} className="k-back">
          <Icon icon={ArrowLeft01Icon} size={14} />
          {entries}
        </button>
        <RowGroup>
          <div className="k-row">
            <EmptyRow title={t('manage.webhookGone')} />
          </div>
        </RowGroup>
      </>
    )
  }

  const url = hookUrl(bot, hook)
  const save = (changes: Parameters<typeof updateWebhook>[2]) =>
    updateWebhook(bot.id, hook.id, changes).then(
      () => true,
      (error: unknown) => {
        warn(error)
        return false
      },
    )
  const saveName = () => {
    const next = name.trim()
    if (!next || next === hook.name) return setName(hook.name)
    void save({ name: next }).then((ok) => !ok && setName(hook.name))
  }
  const saveInstruction = () => {
    const next = instruction.trim()
    if (!next || next === hook.instruction) return setInstruction(hook.instruction)
    void save({ instruction: next }).then((ok) => !ok && setInstruction(hook.instruction))
  }
  const saveCallback = () => {
    if (callback === null) return
    const next = callback.trim()
    if (next === (hook.callbackUrl ?? '')) return setCallback(null)
    void save({ callbackUrl: next || null }).then((ok) => ok && setCallback(null))
  }
  const saveAuthHeader = () => {
    if (authHeader === null) return
    const next = authHeader.trim().toLowerCase()
    if (next === (hook.authHeader ?? '')) return setAuthHeader(null)
    void save({ authHeader: next || null }).then((ok) => ok && setAuthHeader(null))
  }
  const act = async () => {
    const kind = confirm
    if (!kind || busy) return
    setConfirm(null)
    setBusy(true)
    try {
      if (kind === 'rotate') {
        const made = await rotateWebhook(bot.id, hook.id)
        onSecret({
          ...made,
          authMode: hook.authMode,
          ...(hook.authHeader ? { authHeader: hook.authHeader } : {}),
        })
      } else if (kind === 'remove') {
        await removeWebhook(bot.id, hook.id)
        onBack()
      }
    } catch (error) {
      warn(error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <ItemPageHeader
        back={entries}
        onBack={onBack}
        item={`hook:${hook.id}`}
        icon={<Icon icon={WebhookIcon} size={24} />}
        title={
          <input
            className="kbh-name"
            value={name}
            maxLength={BOT_WEBHOOK_NAME_CHARS}
            spellCheck={false}
            autoComplete="off"
            aria-label={t('manage.webhookName')}
            onChange={(e) => setName(e.target.value)}
            onBlur={saveName}
            onKeyDown={blurOnEnter}
          />
        }
        actions={
          <SettingSwitch
            label={t('manage.webhookEnabled', { name: hook.name })}
            checked={hook.enabled}
            onChange={(enabled) => void save({ enabled })}
          />
        }
      >
        <HookState hook={hook} />
        <span aria-hidden>·</span>
        <span>
          {deliveries[0]
            ? t('manage.webhookLastCall', { when: callTime(deliveries[0].at) })
            : t('manage.webhookNoCalls')}
        </span>
      </ItemPageHeader>

      <div className="k-groups">
        <Section label={t('manage.webhookAddressTitle')}>
          <PlainRow
            name={t('manage.webhookAddress')}
            line={url ? <span className="kbh-mono">{url}</span> : t('manage.webhookSignIn')}
          >
            {url && <CopyButton value={url} />}
          </PlainRow>
          <PlainRow
            name={t('manage.webhookAuthMode')}
            line={t(`manage.webhookAuthModeDesc.${hook.authMode}`)}
          >
            <AuthModeSelect
              value={hook.authMode}
              onChange={(authMode) => void save({ authMode })}
            />
          </PlainRow>
          {hook.authMode === 'token' &&
            (authHeader === null ? (
              <PlainRow
                name={t('manage.webhookAuthHeader')}
                line={
                  hook.authHeader ? (
                    <span className="kbh-mono">{hook.authHeader}</span>
                  ) : (
                    t('manage.webhookAuthHeaderAuto')
                  )
                }
              >
                <SetButton onClick={() => setAuthHeader(hook.authHeader ?? '')}>
                  {hook.authHeader
                    ? t('manage.webhookCallbackChange')
                    : t('manage.webhookCallbackSet')}
                </SetButton>
              </PlainRow>
            ) : (
              <div className="k-row">
                <div className="ui-sg-row">
                  <SetInput
                    className="kbh-callback k-mono"
                    value={authHeader}
                    maxLength={BOT_WEBHOOK_AUTH_HEADER_CHARS}
                    placeholder={t('manage.webhookAuthHeaderPlaceholder')}
                    aria-label={t('manage.webhookAuthHeader')}
                    autoFocus
                    onChange={(e) => setAuthHeader(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault()
                        e.stopPropagation()
                        setAuthHeader(null)
                      } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) saveAuthHeader()
                    }}
                  />
                  <span className="ui-sg-control">
                    <SetButton variant="ghost" onClick={() => setAuthHeader(null)}>
                      {t('manage.webhookCancel')}
                    </SetButton>
                    <SetButton variant="primary" onClick={saveAuthHeader}>
                      {t('manage.webhookSave')}
                    </SetButton>
                  </span>
                </div>
              </div>
            ))}
          <PlainRow
            name={t('manage.webhookSecret')}
            line={
              hook.authMode === 'none'
                ? t('manage.webhookSecretNoneMode', { date: monthDay(hook.secretAt) })
                : t('manage.webhookSecretMade', { date: monthDay(hook.secretAt) })
            }
          >
            <SetButton
              icon={<Icon icon={RefreshIcon} size={14} />}
              disabled={!url}
              onClick={() => setConfirm('rotate')}
            >
              {t('manage.webhookRotateShort')}
            </SetButton>
          </PlainRow>
          <PlainRow
            name={t('manage.webhookHowToSign')}
            line={
              hook.authMode === 'token' && hook.authHeader
                ? t('manage.webhookHowToCallTokenCustom', { header: hook.authHeader })
                : t(`manage.webhookHowToCall.${hook.authMode}`)
            }
          >
            <SigningExample
              url={url ?? 'https://…'}
              authMode={hook.authMode}
              authHeader={hook.authHeader}
            />
          </PlainRow>
        </Section>

        <Section label={t('manage.webhookInstruction')}>
          <div className="kbn-role kbh-instr">
            <textarea
              className="kbn-role__text"
              value={instruction}
              maxLength={BOT_WEBHOOK_INSTRUCTION_CHARS}
              aria-label={t('manage.webhookInstruction')}
              onChange={(e) => setInstruction(e.target.value)}
              onBlur={saveInstruction}
            />
            <div className="kbn-role__foot">
              <span>{t('manage.webhookInstructionHint')}</span>
            </div>
          </div>
        </Section>

        <Section label={t('manage.webhookWhereTitle')}>
          <PlainRow
            name={t('manage.webhookProject')}
            line={t('manage.webhookProjectHint', { name: bot.name })}
          >
            <ProjectSelect
              bot={bot}
              value={hook.project ?? null}
              onChange={(project) => void save({ project })}
            />
          </PlainRow>
          <PlainRow name={t('manage.webhookCanChange')} line={t('manage.webhookCanChangeHint')}>
            <SettingSwitch
              label={t('manage.webhookCanChange')}
              checked={botAccessOfLevel(botWebhookCeiling(bot, hook)) === 'write'}
              onChange={(on) => {
                const ref = { kind: 'webhook', webhookId: hook.id } as const
                if (on && botGrantHold(bot, ref)) void confirmGrant(bot.id, ref).catch(warn)
                else void save({ maxLevel: on ? 'full' : 'read' })
              }}
            />
          </PlainRow>
          <PlainRow name={t('manage.webhookMerge')} line={t('manage.webhookMergeHint')}>
            <Fact>{t('manage.webhookMergeBy')}</Fact>
          </PlainRow>
        </Section>

        {keepsSessions && (
          <Section
            label={t('manage.webhookSessionsTitle')}
            foot={t('manage.webhookSessionsFoot', {
              chars: BOT_WEBHOOK_SESSION_KEY_CHARS,
              count: BOT_WEBHOOK_SESSIONS_MAX,
            })}
          >
            <PlainRow name={t('manage.webhookSessionKey')} line={t('manage.webhookSessionKeyHint')}>
              <Fact>
                <span className="kbh-mono">sessionKey</span>
              </Fact>
            </PlainRow>
            <PlainRow
              name={t('manage.webhookSessionReset')}
              line={t('manage.webhookSessionResetHint')}
            >
              <Fact>
                <span className="kbh-mono">sessionReset</span>
              </Fact>
            </PlainRow>
            <PlainRow
              name={t('manage.webhookSessionIdle')}
              line={t('manage.webhookSessionIdleHint')}
            >
              <SettingSelect
                label={t('manage.webhookSessionIdle')}
                value={String(hook.sessionIdleMinutes ?? 0)}
                className="kbm-select"
                options={[0, ...BOT_WEBHOOK_IDLE_MINUTES].map((minutes) => ({
                  value: String(minutes),
                  label: idleLabel(t, minutes),
                }))}
                onChange={(value) => void save({ sessionIdleMinutes: Number(value) || null })}
              />
            </PlainRow>
          </Section>
        )}

        <Section
          label={t('manage.webhookDoneTitle')}
          foot={t('manage.webhookDoneFoot', { home: homeName })}
        >
          {callback === null ? (
            <PlainRow
              name={t('manage.webhookCallback')}
              line={
                hook.callbackUrl ? (
                  <>
                    <span className="kbh-mono">{hook.callbackUrl}</span>
                    {' · '}
                    {t('manage.webhookCallbackLine')}
                  </>
                ) : (
                  t('manage.webhookCallbackNone')
                )
              }
            >
              <SetButton onClick={() => setCallback(hook.callbackUrl ?? '')}>
                {hook.callbackUrl
                  ? t('manage.webhookCallbackChange')
                  : t('manage.webhookCallbackSet')}
              </SetButton>
            </PlainRow>
          ) : (
            <div className="k-row">
              <div className="ui-sg-row">
                <SetInput
                  className="kbh-callback k-mono"
                  value={callback}
                  type="url"
                  maxLength={BOT_WEBHOOK_URL_CHARS}
                  placeholder="https://"
                  aria-label={t('manage.webhookCallback')}
                  autoFocus
                  onChange={(e) => setCallback(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      e.stopPropagation()
                      setCallback(null)
                    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) saveCallback()
                  }}
                />
                <span className="ui-sg-control">
                  <SetButton variant="ghost" onClick={() => setCallback(null)}>
                    {t('manage.webhookCancel')}
                  </SetButton>
                  <SetButton variant="primary" onClick={saveCallback}>
                    {t('manage.webhookSave')}
                  </SetButton>
                </span>
              </div>
            </div>
          )}
        </Section>

        <Section
          label={t('manage.webhookDeliveries')}
          count={loadOlder ? undefined : deliveries.length || undefined}
          foot={t('manage.webhookDeliveriesFoot', { home: homeName })}
          scrolls
        >
          {deliveries.length === 0 && (
            <div className="k-row">
              <EmptyRow
                title={t('manage.webhookNoCalls')}
                hint={t('manage.webhookDeliveriesEmptyHint')}
              />
            </div>
          )}
          {deliveries.map((delivery) => (
            <DeliveryRow key={delivery.id} delivery={delivery} when={callTime(delivery.at)} />
          ))}
          {loadOlder && <LoadOlder load={loadOlder} scroller=".ui-sg-card" />}
        </Section>

        <Section label={t('manage.webhookDeleteTitle')}>
          <PlainRow name={t('manage.webhookDeleteRow')} line={t('manage.webhookDeleteHint')}>
            <DangerButton onClick={() => setConfirm('remove')}>
              {t('manage.webhookDeleteButton')}
            </DangerButton>
          </PlainRow>
        </Section>
      </div>

      <AlertDialog
        protected
        surface={confirm === 'rotate' ? 'secret-entry' : 'confirm'}
        open={confirm !== null}
        onOpenChange={(open) => !open && setConfirm(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t(confirm === 'remove' ? 'manage.webhookRemoveTitle' : 'manage.webhookRotateTitle', {
                name: hook.name,
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t(confirm === 'remove' ? 'manage.webhookRemoveSub' : 'manage.webhookRotateSub')}
            </AlertDialogDescription>
            {confirm === 'rotate' && <DialogSub>{t('manage.webhookRotateOnce')}</DialogSub>}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('manage.webhookCancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant={confirm === 'remove' ? 'destructive' : 'default'}
              onClick={() => void act()}
            >
              {t(confirm === 'remove' ? 'manage.webhookRemove' : 'manage.webhookRotate')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/** One call: the status the caller got, what came of it and when. */
function DeliveryRow({ delivery, when }: { delivery: BotWebhookDelivery; when: string }) {
  const { t } = useTranslation('bots')
  const request = useBotsStore((s) =>
    delivery.requestId ? s.requestsById[delivery.requestId] : undefined,
  )
  const code = BOT_WEBHOOK_HTTP_STATUS[delivery.status]
  // Calls logged before the cause was kept carry only the caller's text. An outdated computer's
  // text names it and the version it needs, which its caller is not told.
  const reason =
    delivery.cause && !(delivery.cause === 'host_outdated' && delivery.reason)
      ? t(`manage.webhookCauses.${delivery.cause}`)
      : delivery.reason
  let what: string
  if (delivery.status === 'invalid_signature') what = t('manage.webhookCallBadSignature')
  else if (delivery.status === 'rate_limited' && !delivery.cause) {
    what = t('manage.webhookCallRateLimited')
  } else if (delivery.status === 'accepted' && delivery.cause) {
    what = t('manage.webhookCallNotRun', { reason })
  } else if (delivery.status !== 'accepted') {
    what = reason
      ? t('manage.webhookCallRejected', { reason })
      : t('manage.webhookCallRejectedPlain')
  } else if (delivery.outcome === 'joined') what = t('manage.webhookCallJoined')
  else if (delivery.outcome === 'repeat') what = t('manage.webhookCallRepeat')
  else if (delivery.outcome === 'opened') {
    what = request?.title
      ? t('manage.webhookCallOpened', { title: request.title })
      : t('manage.webhookCallOpenedPlain')
  } else what = t('manage.webhookCallAccepted')
  if (delivery.callback === 'sent') what += ` · ${t('manage.webhookCallbackSent')}`
  if (delivery.callback === 'failed') what += ` · ${t('manage.webhookCallbackFailed')}`
  const sessionId = request?.sessionId ?? null
  const badge = (
    <span
      className="kbh-code"
      data-tone={code >= 500 || code === 401 ? 'bad' : code >= 400 ? 'warn' : undefined}
    >
      {code}
    </span>
  )
  if (request && sessionId) {
    return (
      <div className="k-row kbh-delivery">
        <ItemRow
          item={`delivery:${delivery.id}`}
          label={t('manage.webhookOpenSession')}
          tile={badge}
          name={what}
          onOpen={() => {
            openSession(sessionId, onHost(request.targetHostId, request.projectPath))
          }}
        >
          <ItemLine>{when}</ItemLine>
        </ItemRow>
      </div>
    )
  }
  return (
    <div className="k-row kbh-delivery">
      <div className="ui-sg-row kbg-row">
        <span className="kbg-row__lead" aria-hidden>
          {badge}
        </span>
        <span className="ui-sg-label">
          <b>{what}</b>
          <small>{when}</small>
        </span>
      </div>
    </div>
  )
}

/** How to call the webhook, as a shell example in a popover adapted to its auth mode. */
function SigningExample({
  url,
  authMode,
  authHeader,
}: {
  url: string
  authMode: BotWebhookAuthMode
  authHeader?: string
}) {
  const { t } = useTranslation('bots')
  const [open, setOpen] = useState(false)
  let example: string
  if (authMode === 'token') {
    const header = authHeader || 'X-Codeup-Token'
    example = [
      `# Header`,
      `curl -X POST '${url}?env=prod' \\`,
      `  -H "${header}: $SECRET" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d '{"event":"deploy_failed"}'`,
      ``,
      `# Or URL query (when custom headers are unavailable)`,
      `curl -X POST "${url}?token=$SECRET&env=prod" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d '{"event":"deploy_failed"}'`,
    ].join('\n')
  } else if (authMode === 'none') {
    example = [
      `curl -X POST '${url}?env=prod' \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d '{"event":"deploy_failed"}'`,
    ].join('\n')
  } else {
    example = [
      'ts=$(date +%s)',
      `body='{"event":"deploy_failed"}'`,
      `sig=$(printf '%s.%s' "$ts" "$body" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')`,
      `curl -X POST '${url}' \\`,
      `  -H "X-Kettu-Timestamp: $ts" \\`,
      `  -H "X-Kettu-Signature: sha256=$sig" \\`,
      `  -H "X-Kettu-Key: deploy-42" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d "$body"`,
    ].join('\n')
  }
  return (
    <span className="ui-as-anchor">
      <SetButton aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {t('manage.webhookExample')}
      </SetButton>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        align="end"
        className="ui-as-menu kbh-example"
      >
        <div role="dialog" aria-label={t('manage.webhookExampleTitle')}>
          <div className="kbh-example__head">
            {t('manage.webhookExampleTitle')}
            <CopyButton value={example} quiet />
          </div>
          <pre className="kbh-example__code" data-selectable="">
            {example}
          </pre>
          <p className="kbh-example__note">
            {authMode === 'none'
              ? t('manage.webhookExampleNoteNone')
              : t('manage.webhookExampleNote')}
          </p>
        </div>
      </Popover>
    </span>
  )
}

/** Adding a webhook: its name, what it does, where, how far and its callback. */
export function NewWebhookPage({
  bot,
  homeName,
  onBack,
  onCreated,
}: {
  bot: BotView
  homeName: string
  onBack: () => void
  onCreated: (made: MadeSecret) => void
}) {
  const { t } = useTranslation('bots')
  const createWebhook = useBotsStore((s) => s.createWebhook)
  const ids = { name: useId(), instruction: useId(), authHeader: useId(), callback: useId() }
  const [name, setName] = useState('')
  const [instruction, setInstruction] = useState('')
  const [project, setProject] = useState<BotChannelProject | null>(null)
  const [canChange, setCanChange] = useState(false)
  const [authMode, setAuthMode] = useState<BotWebhookAuthMode>('signature')
  const [authHeader, setAuthHeader] = useState('')
  const [callback, setCallback] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEscBack(onBack)

  const ready = name.trim().length > 0 && instruction.trim().length > 0
  const create = async () => {
    setBusy(true)
    setError(null)
    try {
      const customHeader = authMode === 'token' ? authHeader.trim().toLowerCase() : ''
      const res = await createWebhook(bot.id, {
        name: name.trim(),
        instruction: instruction.trim(),
        maxLevel: canChange ? 'full' : 'read',
        authMode,
        ...(customHeader ? { authHeader: customHeader } : {}),
        callbackUrl: callback.trim() || null,
        ...(project ? { project } : {}),
      })
      onCreated({
        url: res.url,
        secret: res.secret,
        authMode,
        ...(customHeader ? { authHeader: customHeader } : {}),
      })
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <ItemPageHeader
        back={t('manage.pages.webhooks')}
        onBack={onBack}
        item="hook:new"
        icon={<Icon icon={WebhookIcon} size={24} />}
        title={t('manage.webhookNew')}
        subtitle={t('manage.webhookFormSub', { name: bot.name })}
      />
      <div className="k-groups">
        <section aria-label={t('manage.webhookNew')} className="k-group">
          <RowGroup>
            <div className="k-row">
              <div className="kbh-form">
                <div className="kbh-field">
                  <label htmlFor={ids.name}>{t('manage.webhookName')}</label>
                  <SetInput
                    id={ids.name}
                    className="k-input--full"
                    value={name}
                    maxLength={BOT_WEBHOOK_NAME_CHARS}
                    placeholder={t('manage.webhookNamePlaceholder')}
                    autoFocus
                    onChange={(e) => setName(e.target.value)}
                  />
                </div>
                <div className="kbh-field">
                  <label htmlFor={ids.instruction}>{t('manage.webhookInstruction')}</label>
                  <textarea
                    id={ids.instruction}
                    className="ui-sg-input k-input k-input--full kbh-textarea"
                    value={instruction}
                    maxLength={BOT_WEBHOOK_INSTRUCTION_CHARS}
                    placeholder={t('manage.webhookInstructionPlaceholder')}
                    onChange={(e) => setInstruction(e.target.value)}
                  />
                  <span className="kbh-field__hint">{t('manage.webhookInstructionHint')}</span>
                </div>
                <div className="kbh-field">
                  <span className="kbh-field__label">{t('manage.webhookProjectOptional')}</span>
                  <ProjectSelect bot={bot} value={project} fullWidth onChange={setProject} />
                  <span className="kbh-field__hint">
                    {t('manage.webhookProjectNewHint', { name: bot.name })}
                  </span>
                </div>
                <div className="kbh-field">
                  <span className="kbh-field__label">{t('manage.webhookCanChange')}</span>
                  <SettingSwitch
                    label={t('manage.webhookCanChange')}
                    checked={canChange}
                    onChange={setCanChange}
                  />
                  <span className="kbh-field__hint">{t('manage.webhookCanChangeHint')}</span>
                </div>
                <div className="kbh-field">
                  <span className="kbh-field__label">{t('manage.webhookAuthMode')}</span>
                  <AuthModeSelect value={authMode} fullWidth onChange={setAuthMode} />
                  <span className="kbh-field__hint">
                    {t(`manage.webhookAuthModeDesc.${authMode}`)}
                  </span>
                </div>
                {authMode === 'token' && (
                  <div className="kbh-field">
                    <label htmlFor={ids.authHeader}>{t('manage.webhookAuthHeaderOptional')}</label>
                    <SetInput
                      id={ids.authHeader}
                      className="k-input--full k-mono"
                      value={authHeader}
                      maxLength={BOT_WEBHOOK_AUTH_HEADER_CHARS}
                      placeholder={t('manage.webhookAuthHeaderPlaceholder')}
                      onChange={(e) => setAuthHeader(e.target.value)}
                    />
                    <span className="kbh-field__hint">{t('manage.webhookAuthHeaderHint')}</span>
                  </div>
                )}
                <div className="kbh-field">
                  <label htmlFor={ids.callback}>{t('manage.webhookCallbackOptional')}</label>
                  <SetInput
                    id={ids.callback}
                    className="k-input--full k-mono"
                    value={callback}
                    type="url"
                    maxLength={BOT_WEBHOOK_URL_CHARS}
                    placeholder="https://"
                    onChange={(e) => setCallback(e.target.value)}
                  />
                  <span className="kbh-field__hint">{t('manage.webhookCallbackHint')}</span>
                </div>
                <ControlError error={error} wrap />
              </div>
            </div>
          </RowGroup>
        </section>
      </div>
      <footer className="kbn__foot kbh-foot">
        <span className="kbn__note">
          <Icon icon={InformationCircleIcon} size={13} />
          {t('manage.webhookNewNote', { home: homeName })}
        </span>
        <SetButton variant="secondary" onClick={onBack}>
          {t('manage.webhookCancel')}
        </SetButton>
        <SetButton variant="primary" loading={busy} disabled={!ready} onClick={() => void create()}>
          {t('manage.webhookCreate')}
        </SetButton>
      </footer>
    </>
  )
}

/** The address and a secret just made, shown this once. */
export function WebhookSecretDialog({
  made,
  onClose,
}: {
  made: MadeSecret | null
  onClose: () => void
}) {
  const { t } = useTranslation('bots')
  const tokenUrl =
    made?.authMode === 'token' ? `${made.url}?token=${encodeURIComponent(made.secret)}` : null
  const secretHint = !made
    ? ''
    : made.authMode === 'token'
      ? made.authHeader
        ? t('manage.webhookSigningTokenCustom', { header: made.authHeader })
        : t('manage.webhookSigningToken')
      : made.authMode === 'none'
        ? t('manage.webhookSigningNone')
        : t('manage.webhookSigning')
  return (
    <Dialog
      protected
      surface="secret-entry"
      open={made !== null}
      onOpenChange={(open) => !open && onClose()}
    >
      {made && (
        <SettingsDialogContent>
          <SettingsDialogHeader
            title={
              made.authMode === 'none'
                ? t('manage.webhookAddressReadyTitle')
                : t('manage.webhookSecretTitle')
            }
          >
            {made.authMode === 'none'
              ? t('manage.webhookAddressReadySub')
              : t('manage.webhookSecretSub')}
          </SettingsDialogHeader>
          <SettingsDialogBody>
            <SettingsField label={t('manage.webhookAddress')}>
              <CopyField value={made.url} />
            </SettingsField>
            {tokenUrl && (
              <SettingsField
                label={t('manage.webhookTokenAddress')}
                hint={t('manage.webhookTokenAddressHint')}
              >
                <CopyField value={tokenUrl} />
              </SettingsField>
            )}
            <SettingsField label={t('manage.webhookSecret')} hint={secretHint}>
              <CopyField value={made.secret} />
            </SettingsField>
          </SettingsDialogBody>
          <SettingsDialogFooter>
            <SetButton size="md" variant="primary" onClick={onClose}>
              {t('manage.webhookDone')}
            </SetButton>
          </SettingsDialogFooter>
        </SettingsDialogContent>
      )}
    </Dialog>
  )
}

function useCopied(): [boolean, (value: string) => void] {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  return [copied, (value) => void navigator.clipboard.writeText(value).then(() => setCopied(true))]
}

function CopyButton({ value, quiet }: { value: string; quiet?: boolean }) {
  const { t } = useTranslation('bots')
  const [copied, copy] = useCopied()
  return (
    <SetButton
      variant={quiet ? 'ghost' : 'secondary'}
      icon={<Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />}
      onClick={() => copy(value)}
    >
      {copied ? t('manage.webhookCopied') : t('manage.webhookCopy')}
    </SetButton>
  )
}

/** A value in the code face that copies, as an address or a secret. */
function CopyField({ value }: { value: string }) {
  return (
    <div className="kettu-sd__inline kettu-sd__linkbox">
      <code className={`${DIALOG_MONO_FIELD} kettu-sd__link`} data-selectable="">
        {value}
      </code>
      <CopyButton value={value} />
    </div>
  )
}
