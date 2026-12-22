// One webhook's page: the calls it got, and its settings.

import { useEffect, useId, useState } from 'react'
import { ArrowLeft01Icon, WebhookIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { BOT_WEBHOOK_NAME_CHARS, botWebhookCeiling, isBotPrivate, type BotView } from '@shared/bots'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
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
import { DialogSub } from '@renderer/components/ui/dialog-parts'
import { SetButton, SettingSwitch } from '@renderer/features/settings/controls'
import { FlashContext } from '@renderer/features/settings/model'
import { EmptyRow, ItemPageHeader, RowGroup } from '@renderer/features/settings/rows'
import { useBotsStore } from '@renderer/stores/bots'
import { WebhookCalls } from './webhook-calls'
import { WebhookSetup, type SaveWebhook, type WebhookSetupRow } from './webhook-setup'
import { warn, type MadeSecret } from './webhook-view'

const FLASH_MS = 1_600

export function WebhookPage({
  bot,
  hookId,
  created = false,
  onBack,
  onSecret,
}: {
  bot: BotView
  hookId: string
  /** Just made, so the page says how far it goes without asking. */
  created?: boolean
  onBack: () => void
  onSecret: (made: MadeSecret) => void
}) {
  const { t } = useTranslation('bots')
  const updateWebhook = useBotsStore((s) => s.updateWebhook)
  const rotateWebhook = useBotsStore((s) => s.rotateWebhook)
  const removeWebhook = useBotsStore((s) => s.removeWebhook)
  const hook = (bot.webhooks ?? []).find((item) => item.id === hookId)
  const [name, setName] = useState(hook?.name ?? '')
  const [tab, setTab] = useState<'calls' | 'setup'>('calls')
  const [led, setLed] = useState<WebhookSetupRow | null>(null)
  const [confirm, setConfirm] = useState<'rotate' | 'remove' | null>(null)
  const [busy, setBusy] = useState(false)
  const panel = useId()

  useEffect(() => {
    if (!led) return
    const timer = setTimeout(() => setLed(null), FLASH_MS)
    return () => clearTimeout(timer)
  }, [led])

  const back = t('manage.pages.webhooks')
  if (!hook) {
    return (
      <>
        <button type="button" onClick={onBack} className="k-back">
          <Icon icon={ArrowLeft01Icon} size={14} />
          {back}
        </button>
        <RowGroup>
          <div className="k-row">
            <EmptyRow title={t('manage.webhookGone')} />
          </div>
        </RowGroup>
      </>
    )
  }

  const save: SaveWebhook = (changes) =>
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
  const leadTo = (row: WebhookSetupRow) => {
    setTab('setup')
    setLed(row)
  }
  const act = async () => {
    if (!confirm || busy) return
    setConfirm(null)
    setBusy(true)
    try {
      if (confirm === 'remove') {
        await removeWebhook(bot.id, hook.id)
        onBack()
      } else {
        const made = await rotateWebhook(bot.id, hook.id)
        const { authMode, authHeader } = hook
        onSecret({ ...made, authMode, ...(authHeader ? { authHeader } : {}) })
      }
    } catch (error) {
      warn(error)
    } finally {
      setBusy(false)
    }
  }
  const asks = botWebhookCeiling(bot, hook) === 'read'

  return (
    <>
      <ItemPageHeader
        back={back}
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
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur()
            }}
          />
        }
        subtitle={
          created && (
            <>
              <span>{t(asks ? 'manage.webhookMadeAsks' : 'manage.webhookMadeActs')}</span>
              <SetButton variant="ghost" size="sm" onClick={() => leadTo('permission')}>
                {t('manage.webhookMadeChange')}
              </SetButton>
            </>
          )
        }
        actions={
          <SettingSwitch
            label={t('manage.webhookEnabled', { name: hook.name })}
            checked={hook.enabled}
            onChange={(enabled) => void save({ enabled })}
          />
        }
      >
        {isBotPrivate(bot) && t('collab.privateEntry')}
      </ItemPageHeader>

      <SegmentedControl
        aria-label={hook.name}
        className="kbh-tabs"
        variant="tray"
        kind="tabs"
        value={tab}
        onChange={setTab}
        options={(['calls', 'setup'] as const).map((value) => ({
          value,
          label: t(`manage.webhookTabs.${value}`),
          controls: panel,
        }))}
      />
      <div
        key={tab}
        id={panel}
        role="tabpanel"
        aria-label={t(`manage.webhookTabs.${tab}`)}
        className="kbh-panel"
      >
        {tab === 'calls' ? (
          <WebhookCalls
            bot={bot}
            hook={hook}
            onLimit={(callsPerMinute) => void save({ callsPerMinute })}
            onAddress={() => leadTo('address')}
          />
        ) : (
          <FlashContext.Provider value={led && `webhook-${led}`}>
            <WebhookSetup
              bot={bot}
              hook={hook}
              at={led}
              save={save}
              onRotate={() => setConfirm('rotate')}
              onRemove={() => setConfirm('remove')}
            />
          </FlashContext.Provider>
        )}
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
