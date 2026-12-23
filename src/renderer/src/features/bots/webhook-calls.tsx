// The calls a webhook got, each with what came of it, and the work it led to a click away.

import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  DashboardSpeed01Icon,
  HelpCircleIcon,
  RepeatIcon,
  StopCircleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BotView, BotWebhook, BotWebhookDelivery } from '@shared/bots'
import { WEBHOOK_CALLS_NUMBER_FIELD } from '@shared/number-field'
import { Icon } from '@renderer/components/affect/app-shell'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { SetButton } from '@renderer/features/settings/controls'
import { NumberField } from '@renderer/features/settings/number-field'
import {
  EmptyRow,
  ItemLine,
  ItemRow,
  Notice,
  RowGroup,
  Thing,
} from '@renderer/features/settings/rows'
import { exactCount } from '@renderer/lib/format'
import { onHost } from '@renderer/lib/host-paths'
import { useNow } from '@renderer/lib/use-now'
import { useBotWebhookCalls } from '@renderer/stores/bot-pages'
import { useBotsStore } from '@renderer/stores/bots'
import { openSession } from '@renderer/stores/view'
import { LoadOlder } from './load-older'
import { webhookCallResult, type WebhookResult } from './webhook-result'
import { useCallTime } from './webhook-view'

const JUST_NOW_MS = 10 * 60_000

const RESULT_ICON = {
  done: CheckmarkCircle02Icon,
  queued: Clock01Icon,
  waiting: HelpCircleIcon,
  failed: Alert02Icon,
  stopped: StopCircleIcon,
  repeat: RepeatIcon,
  too_many: DashboardSpeed01Icon,
  taken: CheckmarkCircle02Icon,
} as const satisfies Record<Exclude<WebhookResult, 'running'>, unknown>

const RESULT_TONE: Partial<Record<WebhookResult, 'ok' | 'attn' | 'bad'>> = {
  done: 'ok',
  waiting: 'attn',
  failed: 'bad',
}

/** The most calls a webhook takes in a minute; empty for any number. */
export function CallLimitField({
  hook,
  onChange,
}: {
  hook: BotWebhook
  onChange: (callsPerMinute: number | null) => void
}) {
  const { t } = useTranslation('bots')
  return (
    <NumberField
      label={t('manage.webhookLimit')}
      value={hook.callsPerMinute ?? null}
      spec={WEBHOOK_CALLS_NUMBER_FIELD}
      onChange={onChange}
    />
  )
}

export function WebhookCalls({
  bot,
  hook,
  onLimit,
  onAddress,
}: {
  bot: BotView
  hook: BotWebhook
  onLimit: (callsPerMinute: number | null) => void
  /** Shows the address to call. */
  onAddress: () => void
}) {
  const { t } = useTranslation('bots')
  const now = useNow()
  const callTime = useCallTime()
  const { items: calls, load } = useBotWebhookCalls(bot, hook.id)
  const burst =
    hook.callsPerMinute === undefined
      ? bot.webhookBursts?.find((item) => item.webhookId === hook.id)
      : undefined
  return (
    <>
      {burst && (
        <Notice
          variant="warning"
          className="kbh-burst"
          title={
            now - burst.at < JUST_NOW_MS
              ? t('manage.webhookBurst', { calls: exactCount(burst.calls) })
              : t('manage.webhookBurstAt', {
                  calls: exactCount(burst.calls),
                  when: callTime(burst.at),
                })
          }
          action={
            <>
              <span>{t('manage.webhookLimit')}</span>
              <CallLimitField hook={hook} onChange={onLimit} />
            </>
          }
        />
      )}
      <section aria-label={t('manage.webhookTabs.calls')} className="k-group kbh-calls">
        <RowGroup>
          {calls.length === 0 && (
            <div className="k-row">
              <EmptyRow
                title={t('manage.webhookNoCalls')}
                hint={t('manage.webhookNoCallsHint')}
                action={
                  <SetButton size="lg" onClick={onAddress}>
                    {t('manage.webhookShowAddress')}
                  </SetButton>
                }
              />
            </div>
          )}
          {calls.map((call) => (
            <CallRow key={call.id} hook={hook} call={call} now={now} when={callTime(call.at)} />
          ))}
          {load && <LoadOlder load={load} scroller=".kbs-scroll" />}
        </RowGroup>
      </section>
    </>
  )
}

/** What tells one call's work from another's: its key, or the number of what it is about. */
function workMark(hook: BotWebhook, title: string, key: string | null | undefined): string | null {
  if (key) return key
  const number = title.startsWith('#') ? title.replace(` ${hook.name}`, '') : null
  return number && /^#\d+$/.test(number) ? number : null
}

function CallRow({
  hook,
  call,
  now,
  when,
}: {
  hook: BotWebhook
  call: BotWebhookDelivery
  now: number
  when: string
}) {
  const { t } = useTranslation('bots')
  const request = useBotsStore((s) => (call.requestId ? s.requestsById[call.requestId] : undefined))
  const { result, cause, error } = webhookCallResult(call, request, now)
  const why = error || (cause && t(`manage.webhookCauses.${cause}`))
  const mark = request && workMark(hook, request.title, request.source.webhookKey)
  const sessionId = request?.sessionId ?? null
  const content = {
    name: t(`manage.webhookResults.${result}`),
    tile: (
      <span className="kbh-result" data-tone={RESULT_TONE[result]}>
        {result === 'running' ? (
          <TurnDots phase="working" className="size-3.5" />
        ) : (
          <Icon icon={RESULT_ICON[result]} size={18} />
        )}
      </span>
    ),
    lines: (
      <>
        <ItemLine wrap>{[when, mark].filter(Boolean).join(' · ')}</ItemLine>
        {why && <ItemLine wrap>{why}</ItemLine>}
        {call.callback === 'failed' && (
          <ItemLine wrap tone="warning">
            {t('manage.webhookCallbackFailed')}
          </ItemLine>
        )}
      </>
    ),
  }
  if (!request || !sessionId) {
    return (
      <div className="k-row">
        <div className="ui-sg-row">
          <Thing mark={content.tile} name={content.name}>
            {content.lines}
          </Thing>
        </div>
      </div>
    )
  }
  return (
    <div className="k-row">
      <ItemRow
        item={`delivery:${call.id}`}
        label={`${content.name} · ${when} · ${t('manage.webhookOpenSession')}`}
        tile={content.tile}
        name={content.name}
        onOpen={() => openSession(sessionId, onHost(request.targetHostId, request.projectPath))}
      >
        {content.lines}
      </ItemRow>
    </div>
  )
}
