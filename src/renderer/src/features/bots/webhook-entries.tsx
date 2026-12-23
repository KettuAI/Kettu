// A Bot's webhook entries in its settings: a row for each, a page to add one, and the dialog that
// shows a secret, once, right after it is made. One webhook's own page is `webhook-page.tsx`.

import { useId, useState } from 'react'
import { Add01Icon, WebhookIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  BOT_WEBHOOK_INSTRUCTION_CHARS,
  BOT_WEBHOOK_NAME_CHARS,
  isBotPrivate,
  type BotChannelProject,
  type BotView,
  type BotWebhook,
} from '@shared/bots'
import { relayHostLabel } from '@shared/remote/relay-ui-model'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog } from '@renderer/components/ui/dialog'
import { SheetTextarea } from '@renderer/components/ui/themed-field'
import { ControlError, Pill, SetButton, SetInput } from '@renderer/features/settings/controls'
import {
  EmptyRow,
  ItemLine,
  ItemPageHeader,
  ItemRow,
  RowGroup,
} from '@renderer/features/settings/rows'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from '@renderer/features/settings/settings-dialog'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useBotsStore } from '@renderer/stores/bots'
import { useSettingsStore } from '@renderer/stores/settings'
import { openSettingsRow } from '@renderer/stores/view'
import { Fact, PlainRow } from './entry-rows'
import { CopyField, ProjectSelect } from './webhook-parts'
import type { MadeSecret } from './webhook-view'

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

/** Adding a webhook: its name, what it does and where. The rest has a default on its page. */
export function NewWebhookPage({
  bot,
  onBack,
  onCreated,
}: {
  bot: BotView
  onBack: () => void
  onCreated: (webhookId: string, made: MadeSecret) => void
}) {
  const { t } = useTranslation('bots')
  const createWebhook = useBotsStore((s) => s.createWebhook)
  const ids = { name: useId(), instruction: useId() }
  const [name, setName] = useState('')
  const [instruction, setInstruction] = useState('')
  const [project, setProject] = useState<BotChannelProject | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const ready = name.trim().length > 0 && instruction.trim().length > 0
  const create = async () => {
    setBusy(true)
    setError(null)
    try {
      const { webhookId, url, secret } = await createWebhook(bot.id, {
        name: name.trim(),
        instruction: instruction.trim(),
        authMode: 'signature',
        ...(project ? { project } : {}),
      })
      onCreated(webhookId, { url, secret, authMode: 'signature' })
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
                  <SheetTextarea
                    id={ids.instruction}
                    className="k-input k-input--full kbh-textarea"
                    value={instruction}
                    maxLength={BOT_WEBHOOK_INSTRUCTION_CHARS}
                    placeholder={t('manage.webhookInstructionPlaceholder')}
                    onChange={(e) => setInstruction(e.target.value)}
                  />
                </div>
                <div className="kbh-field">
                  <span className="kbh-field__label">{t('manage.webhookProjectOptional')}</span>
                  <ProjectSelect bot={bot} value={project} fullWidth onChange={setProject} />
                </div>
                <ControlError error={error} wrap />
              </div>
            </div>
          </RowGroup>
        </section>
      </div>
      <footer className="kbn__foot kbh-foot">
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
