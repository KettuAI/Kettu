// A webhook's settings: what it does, how far without asking, where and with which agent, how
// often, how it is called and where its results go.

import { useEffect, useRef, useState } from 'react'
import type { TFunction } from 'i18next'
import { RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  BOT_WEBHOOK_AUTH_HEADER_CHARS,
  BOT_WEBHOOK_AUTH_MODES,
  BOT_WEBHOOK_INSTRUCTION_CHARS,
  BOT_WEBHOOK_URL_CHARS,
  botGrantHold,
  botWebhookCeiling,
  type BotView,
  type BotWebhook,
  type BotWebhookAuthMode,
  type BotWebhookInput,
} from '@shared/bots'
import { Icon, Popover } from '@renderer/components/affect/app-shell'
import { RadioGroup, RadioGroupItem } from '@renderer/components/ui/radio-group'
import {
  DangerButton,
  SetButton,
  SetInput,
  SettingSelect,
} from '@renderer/features/settings/controls'
import { FlashMark, GroupLabel, RowGroup } from '@renderer/features/settings/rows'
import { monthDay } from '@renderer/lib/format'
import { useBotsStore } from '@renderer/stores/bots'
import { PlainRow, Section } from './entry-rows'
import { StartAgentPicker } from './start-agent-picker'
import { CallLimitField } from './webhook-calls'
import { CopyButton, ProjectSelect } from './webhook-parts'
import { hookUrl, warn } from './webhook-view'

/** Saves changes and tells whether they were taken. */
export type SaveWebhook = (changes: Partial<BotWebhookInput>) => Promise<boolean>

/** The setting row a link on the page leads to. */
export type WebhookSetupRow = 'permission' | 'address'

const LEVELS = ['full', 'read'] as const

export function WebhookSetup({
  bot,
  hook,
  at,
  save,
  onRotate,
  onRemove,
}: {
  bot: BotView
  hook: BotWebhook
  /** Where a link led, shown once. */
  at: WebhookSetupRow | null
  save: SaveWebhook
  onRotate: () => void
  onRemove: () => void
}) {
  const { t } = useTranslation('bots')
  const start = hook.start?.agentId ? hook.start : null
  // Older hosts keep neither an agent of its own nor a limit.
  const tunable = bot.webhookBursts !== undefined
  return (
    <div className="k-groups">
      <Instruction key={hook.instruction} hook={hook} save={save} />
      <Permission bot={bot} hook={hook} led={at === 'permission'} save={save} />
      <Section label={t('manage.webhookHow')}>
        <PlainRow name={t('manage.webhookPlace')}>
          <ProjectSelect
            bot={bot}
            value={hook.project ?? null}
            onChange={(project) => void save({ project })}
          />
        </PlainRow>
        {tunable && (
          <PlainRow
            name={t('channel.agentModel')}
            line={start ? undefined : t('channel.sameAsBot')}
          >
            <StartAgentPicker
              bot={bot}
              start={start}
              onChange={(next) => void save({ start: next })}
            />
          </PlainRow>
        )}
        {tunable && (
          <PlainRow name={t('manage.webhookLimit')} line={t('manage.webhookLimitHint')}>
            <CallLimitField
              hook={hook}
              onChange={(callsPerMinute) => void save({ callsPerMinute })}
            />
          </PlainRow>
        )}
        {hook.sessionIdleMinutes !== undefined && (
          <PlainRow
            name={t('manage.webhookSessionIdle')}
            line={t('manage.webhookSessionIdleHint', {
              time: idleTime(t, hook.sessionIdleMinutes),
            })}
          >
            <SetButton size="lg" onClick={() => void save({ sessionIdleMinutes: null })}>
              {t('manage.webhookSessionIdleOff')}
            </SetButton>
          </PlainRow>
        )}
      </Section>
      <Address
        hook={hook}
        url={hookUrl(bot, hook)}
        asks={botWebhookCeiling(bot, hook) === 'read'}
        led={at === 'address'}
        save={save}
        onRotate={onRotate}
      />
      <Section label={t('manage.webhookDoneTitle')}>
        <TextRow
          name={t('manage.webhookCallback')}
          value={hook.callbackUrl ?? ''}
          empty={t('manage.webhookCallbackNone')}
          note={t('manage.webhookCallbackLine')}
          type="url"
          placeholder="https://"
          maxLength={BOT_WEBHOOK_URL_CHARS}
          onSave={(callbackUrl) => save({ callbackUrl: callbackUrl || null })}
        />
      </Section>
      <Section label={t('manage.webhookDeleteTitle')}>
        <PlainRow name={t('manage.webhookDeleteRow')} line={t('manage.webhookDeleteHint')}>
          <DangerButton onClick={onRemove}>{t('manage.webhookDeleteButton')}</DangerButton>
        </PlainRow>
      </Section>
    </div>
  )
}

/** The idle time a webhook of 0.1.97 may still have, which can only be taken off. */
function idleTime(t: TFunction<'bots'>, minutes: number): string {
  if (minutes < 60) return t('manage.webhookSessionIdleMinutes', { count: minutes })
  if (minutes < 24 * 60) return t('manage.webhookSessionIdleHours', { count: minutes / 60 })
  return t('manage.webhookSessionIdleDays', { count: minutes / (24 * 60) })
}

function Instruction({ hook, save }: { hook: BotWebhook; save: SaveWebhook }) {
  const { t } = useTranslation('bots')
  const [text, setText] = useState(hook.instruction)
  const commit = () => {
    const next = text.trim()
    if (!next || next === hook.instruction) return setText(hook.instruction)
    void save({ instruction: next }).then((ok) => !ok && setText(hook.instruction))
  }
  return (
    <Section label={t('manage.webhookInstruction')} foot={t('manage.webhookInstructionHint')}>
      <div className="kbn-role kbh-instr">
        <textarea
          className="kbn-role__text"
          value={text}
          maxLength={BOT_WEBHOOK_INSTRUCTION_CHARS}
          aria-label={t('manage.webhookInstruction')}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
        />
      </div>
    </Section>
  )
}

/** Brings what a link led to into view, as it shows. */
function useLedTo<T extends HTMLElement>(led: boolean) {
  const ref = useRef<T>(null)
  useEffect(() => {
    if (led) ref.current?.scrollIntoView({ block: 'center' })
  }, [led])
  return ref
}

function Permission({
  bot,
  hook,
  led,
  save,
}: {
  bot: BotView
  hook: BotWebhook
  led: boolean
  save: SaveWebhook
}) {
  const { t } = useTranslation('bots')
  const confirmGrant = useBotsStore((s) => s.confirmGrant)
  const ref = useLedTo<HTMLElement>(led)
  const level = botWebhookCeiling(bot, hook) === 'read' ? 'read' : 'full'
  return (
    <section ref={ref} aria-label={t('manage.webhookAccess')} className="k-group">
      <GroupLabel group={{ id: 'permission', label: t('manage.webhookAccess') }} />
      <RowGroup>
        <RadioGroup
          aria-label={t('manage.webhookAccess')}
          value={level}
          onValueChange={(next) => {
            const grant = { kind: 'webhook', webhookId: hook.id } as const
            if (next === 'full' && botGrantHold(bot, grant)) {
              void confirmGrant(bot.id, grant).catch(warn)
            } else void save({ maxLevel: next === 'full' ? 'full' : 'read' })
          }}
          className="kbh-choices gap-0"
        >
          {LEVELS.map((value) => (
            <label key={value} className="k-row cursor-pointer">
              <FlashMark id="webhook-permission" />
              <div className="ui-sg-row kbg-row kbh-choice">
                <span className="kbg-row__lead">
                  <RadioGroupItem value={value} />
                </span>
                <span className="ui-sg-label">
                  <b>{t(`manage.webhookLevels.${value}`)}</b>
                  <small>{t(`manage.webhookLevelHints.${value}`)}</small>
                </span>
              </div>
            </label>
          ))}
        </RadioGroup>
      </RowGroup>
    </section>
  )
}

function Address({
  hook,
  url,
  asks,
  led,
  save,
  onRotate,
}: {
  hook: BotWebhook
  url: string | null
  /** Whether changes wait for the owner. */
  asks: boolean
  led: boolean
  save: SaveWebhook
  onRotate: () => void
}) {
  const { t } = useTranslation('bots')
  const ref = useLedTo<HTMLDivElement>(led)
  const { authMode } = hook
  return (
    <div ref={ref}>
      <Section label={t('manage.webhookAddressTitle')}>
        <PlainRow
          name={t('manage.webhookAddress')}
          line={url ? <span className="kbh-mono">{url}</span> : t('manage.webhookSignIn')}
        >
          {url && <CopyButton value={url} />}
        </PlainRow>
        <PlainRow
          name={t('manage.webhookAuthMode')}
          line={
            authMode === 'none' && !asks ? (
              <span className="kbh-warn">{t('manage.webhookOpenToAll')}</span>
            ) : (
              t(`manage.webhookAuthModeDesc.${authMode}`)
            )
          }
        >
          <SettingSelect<BotWebhookAuthMode>
            label={t('manage.webhookAuthMode')}
            value={authMode}
            className="kbm-select"
            options={BOT_WEBHOOK_AUTH_MODES.map((mode) => ({
              value: mode,
              label: t(`manage.webhookAuthModes.${mode}`),
            }))}
            onChange={(next) => void save({ authMode: next })}
          />
        </PlainRow>
        {authMode === 'token' && (
          <TextRow
            name={t('manage.webhookAuthHeader')}
            value={hook.authHeader ?? ''}
            empty={t('manage.webhookAuthHeaderAuto')}
            placeholder={t('manage.webhookAuthHeaderPlaceholder')}
            maxLength={BOT_WEBHOOK_AUTH_HEADER_CHARS}
            onSave={(header) => save({ authHeader: header.toLowerCase() || null })}
          />
        )}
        <PlainRow
          name={t('manage.webhookSecret')}
          line={t(authMode === 'none' ? 'manage.webhookSecretUnused' : 'manage.webhookSecretMade', {
            date: monthDay(hook.secretAt),
          })}
        >
          <SetButton
            size="lg"
            icon={<Icon icon={RefreshIcon} size={14} />}
            disabled={!url}
            onClick={onRotate}
          >
            {t('manage.webhookRotateShort')}
          </SetButton>
        </PlainRow>
        <PlainRow name={t('manage.webhookHowToCall')}>
          <CallExample url={url ?? 'https://…'} authMode={authMode} authHeader={hook.authHeader} />
        </PlainRow>
        <PlainRow
          name={t('manage.webhookKey')}
          line={
            <>
              <span className="kbh-mono">X-Kettu-Key: order-42</span>
              <br />
              {t('manage.webhookKeyOther')}
            </>
          }
        />
      </Section>
    </div>
  )
}

/** A value shown as it is, and typed over in its place. */
function TextRow({
  name,
  value,
  empty,
  note,
  onSave,
  ...input
}: {
  name: string
  value: string
  /** Shown while nothing is set. */
  empty: string
  /** What Kettu does with the value, once there is one. */
  note?: string
  type?: 'url'
  placeholder: string
  maxLength: number
  onSave: (value: string) => Promise<boolean>
}) {
  const { t } = useTranslation('bots')
  const [draft, setDraft] = useState<string | null>(null)
  const commit = () => {
    const next = (draft ?? '').trim()
    if (next === value) return setDraft(null)
    void onSave(next).then((ok) => ok && setDraft(null))
  }
  if (draft === null) {
    return (
      <PlainRow
        name={name}
        line={
          value ? (
            <>
              <span className="kbh-mono">{value}</span>
              {note && (
                <>
                  <br />
                  {note}
                </>
              )}
            </>
          ) : (
            empty
          )
        }
      >
        <SetButton size="lg" onClick={() => setDraft(value)}>
          {t(value ? 'manage.webhookChange' : 'manage.webhookSet')}
        </SetButton>
      </PlainRow>
    )
  }
  return (
    <div className="k-row">
      <div className="ui-sg-row">
        <SetInput
          {...input}
          className="kbh-callback k-mono"
          value={draft}
          aria-label={name}
          autoFocus
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              setDraft(null)
            } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit()
          }}
        />
        <span className="ui-sg-control">
          <SetButton size="lg" variant="ghost" onClick={() => setDraft(null)}>
            {t('manage.webhookCancel')}
          </SetButton>
          <SetButton size="lg" variant="primary" onClick={commit}>
            {t('manage.webhookSave')}
          </SetButton>
        </span>
      </div>
    </div>
  )
}

function exampleOf(url: string, authMode: BotWebhookAuthMode, authHeader?: string): string {
  const json = `-H "Content-Type: application/json"`
  const data = `-d '{"event":"deploy_failed"}'`
  if (authMode === 'none')
    return [`curl -X POST '${url}' \\`, `  ${json} \\`, `  ${data}`].join('\n')
  if (authMode === 'token') {
    const header = authHeader ? `${authHeader}: $SECRET` : 'Authorization: Bearer $SECRET'
    return [
      `curl -X POST '${url}' \\`,
      `  -H "${header}" \\`,
      `  ${json} \\`,
      `  ${data}`,
      ``,
      `# ${authHeader ? 'Or' : 'Where no header can be set'}`,
      `curl -X POST "${url}?token=$SECRET" \\`,
      `  ${json} \\`,
      `  ${data}`,
    ].join('\n')
  }
  return [
    'ts=$(date +%s)',
    `body='{"event":"deploy_failed"}'`,
    `sig=$(printf '%s.%s' "$ts" "$body" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')`,
    `curl -X POST '${url}' \\`,
    `  -H "X-Kettu-Timestamp: $ts" \\`,
    `  -H "X-Kettu-Signature: sha256=$sig" \\`,
    `  ${json} \\`,
    `  -d "$body"`,
  ].join('\n')
}

/** How to call the webhook, as a shell example for its verification. */
function CallExample({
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
  const example = exampleOf(url, authMode, authHeader)
  return (
    <span className="ui-as-anchor">
      <SetButton
        size="lg"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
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
          {authMode !== 'none' && (
            <p className="kbh-example__note">{t(`manage.webhookExampleNotes.${authMode}`)}</p>
          )}
        </div>
      </Popover>
    </span>
  )
}
