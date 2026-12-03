// A Bot's webhook entries in Manage > Entries: each a row, and one dialog to add, change, make a
// new secret for or remove one. A secret shows once, right after it is made.

import { useEffect, useId, useState } from 'react'
import { Add01Icon, Copy01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  BOT_WEBHOOK_INSTRUCTION_CHARS,
  BOT_WEBHOOK_NAME_CHARS,
  BOT_WEBHOOK_URL_CHARS,
  type BotView,
  type BotWebhook,
} from '@shared/bots'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog } from '@renderer/components/ui/dialog'
import { DangerButton, SetButton, SettingSelect } from '@renderer/features/settings/controls'
import { EmptyRow, RowFrame, RowGroup, RowText } from '@renderer/features/settings/rows'
import {
  DIALOG_FIELD,
  DIALOG_MONO_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from '@renderer/features/settings/settings-dialog'
import { errorMessage } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'

const LEVELS = ['read', 'write', 'commands'] as const
type Level = (typeof LEVELS)[number]

/** Which dialog is open: a new entry, or one of the Bot's. */
type Open = { kind: 'new' } | { kind: 'edit'; id: string } | null

export function WebhookRows({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const [open, setOpen] = useState<Open>(null)
  const hooks = bot.webhooks ?? []
  const base = bot.webhookBaseUrl ?? null
  const editing = open?.kind === 'edit' ? hooks.find((hook) => hook.id === open.id) : undefined
  return (
    <>
      <RowGroup>
        {hooks.map((hook) => (
          <RowFrame
            key={hook.id}
            text={
              <RowText
                name={hook.name}
                description={t('manage.webhookWhen', { instruction: hook.instruction })}
              />
            }
          >
            <span className="kbm-pair">
              <span className="kbm-static">{t(`manage.channelMax.${hook.maxLevel}`)}</span>
              <SetButton onClick={() => setOpen({ kind: 'edit', id: hook.id })}>
                {t('manage.webhookOpen')}
              </SetButton>
            </span>
          </RowFrame>
        ))}
        {base === null ? (
          <div className="k-row">
            <EmptyRow title={t('manage.webhookSignIn')} hint={t('manage.webhookSignInHint')} />
          </div>
        ) : (
          <div className="k-row kbg-add">
            <button type="button" className="kbg-add__row" onClick={() => setOpen({ kind: 'new' })}>
              <Icon icon={Add01Icon} size={15} />
              {t('manage.webhookAdd')}
            </button>
          </div>
        )}
      </RowGroup>
      <Dialog open={open !== null} onOpenChange={(next) => !next && setOpen(null)}>
        {open && (open.kind === 'new' || editing) && (
          <WebhookDialog
            key={open.kind === 'new' ? 'new' : open.id}
            bot={bot}
            hook={editing ?? null}
            base={base}
            onClose={() => setOpen(null)}
          />
        )}
      </Dialog>
    </>
  )
}

type Step = 'form' | 'secret' | 'rotate' | 'remove'

function WebhookDialog({
  bot,
  hook,
  base,
  onClose,
}: {
  bot: BotView
  hook: BotWebhook | null
  base: string | null
  onClose: () => void
}) {
  const { t } = useTranslation('bots')
  const createWebhook = useBotsStore((s) => s.createWebhook)
  const updateWebhook = useBotsStore((s) => s.updateWebhook)
  const rotateWebhook = useBotsStore((s) => s.rotateWebhook)
  const removeWebhook = useBotsStore((s) => s.removeWebhook)
  const ids = { name: useId(), instruction: useId(), callback: useId() }
  const [step, setStep] = useState<Step>('form')
  const [name, setName] = useState(hook?.name ?? '')
  const [instruction, setInstruction] = useState(hook?.instruction ?? '')
  const [level, setLevel] = useState<Level>(hook?.maxLevel ?? 'read')
  const [callback, setCallback] = useState(hook?.callbackUrl ?? '')
  const [made, setMade] = useState<{ url: string; secret: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const url = made?.url ?? (hook && base ? `${base}${hook.id}` : null)

  const run = async (task: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await task()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  const fields = {
    name: name.trim(),
    instruction: instruction.trim(),
    maxLevel: level,
    callbackUrl: callback.trim() || null,
  }
  const ready = fields.name.length > 0 && fields.instruction.length > 0
  const save = () =>
    run(async () => {
      if (hook) {
        await updateWebhook(bot.id, hook.id, fields)
        onClose()
      } else {
        const res = await createWebhook(bot.id, fields)
        setMade({ url: res.url, secret: res.secret })
        setStep('secret')
      }
    })
  const rotate = () =>
    run(async () => {
      if (!hook) return
      setMade(await rotateWebhook(bot.id, hook.id))
      setStep('secret')
    })
  const remove = () =>
    run(async () => {
      if (!hook) return
      await removeWebhook(bot.id, hook.id)
      onClose()
    })

  const errorLine = error && (
    <p role="alert" className="kettu-sd__error">
      {error}
    </p>
  )

  if (step === 'secret' && made) {
    return (
      <SettingsDialogContent>
        <SettingsDialogHeader title={t('manage.webhookSecretTitle')}>
          {t('manage.webhookSecretSub')}
        </SettingsDialogHeader>
        <SettingsDialogBody>
          <SettingsField label={t('manage.webhookAddress')}>
            <CopyField value={made.url} />
          </SettingsField>
          <SettingsField label={t('manage.webhookSecret')} hint={t('manage.webhookSigning')}>
            <CopyField value={made.secret} />
          </SettingsField>
        </SettingsDialogBody>
        <SettingsDialogFooter>
          <SetButton size="md" variant="primary" onClick={onClose}>
            {t('manage.webhookDone')}
          </SetButton>
        </SettingsDialogFooter>
      </SettingsDialogContent>
    )
  }

  if ((step === 'rotate' || step === 'remove') && hook) {
    const removing = step === 'remove'
    return (
      <SettingsDialogContent>
        <SettingsDialogHeader
          title={t(removing ? 'manage.webhookRemoveTitle' : 'manage.webhookRotateTitle', {
            name: hook.name,
          })}
        >
          {t(removing ? 'manage.webhookRemoveSub' : 'manage.webhookRotateSub')}
        </SettingsDialogHeader>
        {errorLine && <SettingsDialogBody>{errorLine}</SettingsDialogBody>}
        <SettingsDialogFooter>
          <SetButton size="md" variant="ghost" onClick={() => setStep('form')}>
            {t('manage.webhookBack')}
          </SetButton>
          {removing ? (
            <DangerButton busy={busy} onClick={() => void remove()}>
              {t('manage.webhookRemove')}
            </DangerButton>
          ) : (
            <SetButton size="md" variant="primary" loading={busy} onClick={() => void rotate()}>
              {t('manage.webhookRotate')}
            </SetButton>
          )}
        </SettingsDialogFooter>
      </SettingsDialogContent>
    )
  }

  return (
    <SettingsDialogContent>
      <SettingsDialogHeader title={hook ? hook.name : t('manage.webhookNew')}>
        {t('manage.webhookFormSub', { name: bot.name })}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        {hook && url && (
          <SettingsField label={t('manage.webhookAddress')}>
            <CopyField value={url} />
          </SettingsField>
        )}
        <SettingsField label={t('manage.webhookName')} htmlFor={ids.name}>
          <input
            id={ids.name}
            className={DIALOG_FIELD}
            value={name}
            maxLength={BOT_WEBHOOK_NAME_CHARS}
            placeholder={t('manage.webhookNamePlaceholder')}
            autoFocus={!hook}
            onChange={(e) => setName(e.target.value)}
          />
        </SettingsField>
        <SettingsField
          label={t('manage.webhookInstruction')}
          htmlFor={ids.instruction}
          hint={t('manage.webhookInstructionHint')}
        >
          <textarea
            id={ids.instruction}
            className={`${DIALOG_FIELD} kbm-hook-instruction`}
            value={instruction}
            maxLength={BOT_WEBHOOK_INSTRUCTION_CHARS}
            placeholder={t('manage.webhookInstructionPlaceholder')}
            onChange={(e) => setInstruction(e.target.value)}
          />
        </SettingsField>
        <SettingsField label={t('manage.webhookLevel')} hint={t('manage.webhookLevelHint')}>
          <SettingSelect
            label={t('manage.webhookLevel')}
            value={level}
            options={LEVELS.map((value) => ({
              value,
              label: t(`manage.channelMax.${value}`),
            }))}
            onChange={setLevel}
          />
        </SettingsField>
        <SettingsField
          label={t('manage.webhookCallback')}
          htmlFor={ids.callback}
          hint={t('manage.webhookCallbackHint')}
        >
          <input
            id={ids.callback}
            className={DIALOG_MONO_FIELD}
            value={callback}
            type="url"
            maxLength={BOT_WEBHOOK_URL_CHARS}
            placeholder="https://"
            onChange={(e) => setCallback(e.target.value)}
          />
        </SettingsField>
        {hook && (
          <SettingsField label={t('manage.webhookSecret')} hint={t('manage.webhookSecretHint')}>
            <span>
              <SetButton disabled={base === null} onClick={() => setStep('rotate')}>
                {t('manage.webhookRotate')}
              </SetButton>
            </span>
          </SettingsField>
        )}
        {errorLine}
      </SettingsDialogBody>
      <SettingsDialogFooter
        start={
          hook && (
            <DangerButton onClick={() => setStep('remove')}>
              {t('manage.webhookRemove')}
            </DangerButton>
          )
        }
      >
        <SetButton size="md" variant="ghost" onClick={onClose}>
          {t('manage.webhookCancel')}
        </SetButton>
        <SetButton
          size="md"
          variant="primary"
          loading={busy}
          disabled={!ready}
          onClick={() => void save()}
        >
          {hook ? t('manage.webhookSave') : t('manage.webhookCreate')}
        </SetButton>
      </SettingsDialogFooter>
    </SettingsDialogContent>
  )
}

/** A value in the code face that copies, as an address or a secret. */
function CopyField({ value }: { value: string }) {
  const { t } = useTranslation('bots')
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <div className="kettu-sd__inline kettu-sd__linkbox">
      <code className={`${DIALOG_MONO_FIELD} kettu-sd__link`} data-selectable="">
        {value}
      </code>
      <SetButton
        size="md"
        icon={<Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />}
        onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true))}
      >
        {copied ? t('manage.webhookCopied') : t('manage.webhookCopy')}
      </SetButton>
    </div>
  )
}
