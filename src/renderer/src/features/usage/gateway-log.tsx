// Gateway request metadata log card, reusing the session Requests pane's row and detail styles.

import { Fragment, useMemo, useState } from 'react'
import {
  Alert02Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Copy01Icon,
  Key01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { CodeBlock } from 'streamdown'
import type { AgentId } from '@shared/thread'
import type { GatewayRequestLogItem, GatewayUsageErrorKind } from '@shared/usage'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  BlockAction,
  BlockFrame,
  BlockSpacer,
} from '@renderer/features/session/markdown/block-frame'
import { LoadingDots } from '@renderer/features/settings/loading'
import { Glyph } from '@renderer/features/shell/glyph'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { basename, exactCount, tokens } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { useSessionsStore } from '@renderer/stores/sessions'
import type { GatewayLogState } from '@renderer/stores/usage'
import { openSession, toggleSidePane } from '@renderer/stores/view'
import '@renderer/features/requests/requests-pane.css'
import { formatCurrencyAmount, formatLatency, formatTtftAndTotal } from './currency'
import { ProviderMark } from './provider-mark'
import { resolveProviderMeta, type ProviderMeta } from './provider-meta'
import { usageAgentName } from './series'

const ERROR_KIND_ORDER: readonly GatewayUsageErrorKind[] = [
  'rate_limit',
  'timeout',
  'balance',
  'auth',
  'upstream',
  'cancelled',
]

function secondsTime(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

function hitTone(hit: number | null): string | undefined {
  if (hit === null) return undefined
  return hit >= 0.8 ? 'kr-good' : hit >= 0.4 ? 'kr-warn' : 'kr-bad'
}

function isErrorItem(item: GatewayRequestLogItem): boolean {
  if (item.running) return false
  if (item.errorKind !== null) return true
  if (item.status !== null && (item.status === 0 || item.status >= 400)) return true
  return false
}

function formatErrorPayload(raw: string): { code: string; lang: 'json' | 'text' } {
  const trimmed = raw.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return { code: JSON.stringify(JSON.parse(trimmed), null, 2), lang: 'json' }
    } catch {
      // Fall through to raw text when truncated mid-JSON at the 2 KB cap.
    }
  }
  return { code: trimmed, lang: 'text' }
}

function protocolLabel(protocol: string): string {
  switch (protocol) {
    case 'anthropic':
      return 'Anthropic'
    case 'chat':
      return 'Chat'
    case 'responses':
      return 'Responses'
    default:
      return protocol
  }
}

export function GatewayLogCard({
  log,
  errorsByKind,
  catalog,
  keyNames,
  onErrorsOnlyChange,
  onLoadMore,
  className,
}: {
  log: GatewayLogState
  errorsByKind: Partial<Record<GatewayUsageErrorKind, number>>
  catalog: ReadonlyMap<string, ProviderMeta>
  keyNames: ReadonlyMap<string, string>
  onErrorsOnlyChange: (errorsOnly: boolean) => void
  onLoadMore: () => void
  className?: string
}) {
  const { t } = useTranslation('usage')
  const [openId, setOpenId] = useState<string | null>(null)
  const sessions = useSessionsStore((s) => s.byId)

  const errorBreakdown = useMemo(() => {
    return ERROR_KIND_ORDER.flatMap((kind) => {
      const count = errorsByKind[kind] ?? 0
      return count > 0 ? [`${t(`gateway.errorKinds.${kind}`)} ${count}`] : []
    })
  }, [errorsByKind, t])

  const metaParts = log.errorsOnly
    ? [t('gateway.log.errorCount', { count: log.errorTotal }), ...errorBreakdown]
    : [
        t('gateway.log.count', { count: log.total }),
        t('gateway.log.retention'),
        ...(log.errorTotal > 0 ? [t('gateway.log.errorCount', { count: log.errorTotal })] : []),
      ]

  const shownCount = log.items.length
  const totalInFilter = log.errorsOnly ? log.errorTotal : log.total
  const remaining = Math.max(0, totalInFilter - shownCount)

  return (
    <section className={cn('k-u-card kp-log-card', className)} aria-labelledby="gateway-log-title">
      <header className="k-u-card__head">
        <h3 id="gateway-log-title">{t('gateway.log.title')}</h3>
        <span className="k-u-meta">{metaParts.join(' · ')}</span>
        <SegmentedControl<'all' | 'errors'>
          aria-label={t('gateway.log.filterLabel')}
          variant="tray"
          size="sm"
          className="ml-auto"
          value={log.errorsOnly ? 'errors' : 'all'}
          onChange={(next) => {
            setOpenId(null)
            onErrorsOnlyChange(next === 'errors')
          }}
          options={[
            { value: 'all', label: t('gateway.log.all') },
            { value: 'errors', label: t('gateway.log.errors') },
          ]}
        />
      </header>
      {log.error && log.items.length === 0 ? (
        <p className="k-u-bd__none">{log.error}</p>
      ) : log.items.length === 0 && !log.loading ? (
        <p className="k-u-bd__none">
          {log.errorsOnly ? t('gateway.log.emptyErrors') : t('gateway.log.empty')}
        </p>
      ) : (
        <div className="kp-log__body">
          <div className="kr-table-wrap kp-log">
            <div className="kr-cols" aria-hidden>
              <span />
              <span>{t('gateway.log.cols.time')}</span>
              <span>{t('gateway.log.cols.source')}</span>
              <span>{t('gateway.log.cols.model')}</span>
              <span>{t('gateway.log.cols.status')}</span>
              <span className="kr-num">{t('gateway.log.cols.input')}</span>
              <span className="kr-num">{t('gateway.log.cols.output')}</span>
              <span className="kr-num">{t('gateway.log.cols.cache')}</span>
              <span className="kr-num">{t('gateway.log.cols.timing')}</span>
              <span className="kr-num">{t('gateway.log.cols.cost')}</span>
            </div>
            {log.items.map((item) => {
              const rowKey = `${item.running ? 'live:' : ''}${item.id}`
              const open = openId === rowKey
              const session = item.sessionId ? sessions[item.sessionId] : undefined
              return (
                <Fragment key={rowKey}>
                  <GatewayLogRow
                    item={item}
                    meta={resolveProviderMeta(item.provider, catalog)}
                    sessionTitle={session?.title ?? null}
                    keyName={item.keyId ? (keyNames.get(item.keyId) ?? item.keyName) : null}
                    open={open}
                    onToggle={() => setOpenId(open ? null : rowKey)}
                  />
                  {open && (
                    <GatewayLogDetail
                      item={item}
                      meta={resolveProviderMeta(item.provider, catalog)}
                      sessionProject={session?.projectPath ?? item.project}
                    />
                  )}
                </Fragment>
              )
            })}
          </div>
          {log.hasMore && (
            <button
              type="button"
              className="k-u-bd__toggle kp-log__more"
              disabled={log.loadingMore}
              onClick={onLoadMore}
            >
              {log.loadingMore
                ? t('page.loading')
                : t('gateway.log.showMore', { count: Math.max(1, Math.min(20, remaining || 20)) })}
            </button>
          )}
        </div>
      )}
    </section>
  )
}

function GatewayLogRow({
  item,
  meta,
  sessionTitle,
  keyName,
  open,
  onToggle,
}: {
  item: GatewayRequestLogItem
  meta: ProviderMeta
  sessionTitle: string | null
  keyName: string | null
  open: boolean
  onToggle: () => void
}) {
  const { t } = useTranslation('usage')
  const tokenUnit = useTokenUnit()
  const failed = isErrorItem(item)
  const inputTotal = item.input + item.cacheRead + item.cacheWrite
  const hit = !failed && inputTotal > 0 ? item.cacheRead / inputTotal : null

  const sourceLabel =
    item.sourceKind === 'session'
      ? sessionTitle?.trim() ||
        (item.agentId ? usageAgentName(item.agentId) : t('gateway.log.sessionFallback'))
      : keyName || item.keyId || t('gateway.keysGroup')
  const sourceTitle =
    item.sourceKind === 'session'
      ? [
          sessionTitle?.trim(),
          item.agentId ? usageAgentName(item.agentId) : null,
          item.project ? basename(item.project) : null,
        ]
          .filter(Boolean)
          .join(' · ')
      : sourceLabel

  const modelLabel =
    item.servedModel && item.servedModel !== item.model
      ? `${item.model} → ${item.servedModel}`
      : item.model

  const statusText = item.running
    ? t('gateway.log.inFlight')
    : failed
      ? item.errorKind
        ? item.status && item.status > 0
          ? `${item.status} ${t(`gateway.errorKinds.${item.errorKind}`)}`
          : t(`gateway.errorKinds.${item.errorKind}`)
        : String(item.status ?? 0)
      : String(item.status ?? 200)

  const costText = item.running
    ? '…'
    : item.cost !== null && item.currency
      ? formatCurrencyAmount(item.cost, item.currency, 'request')
      : failed
        ? '—'
        : t('noPrice')

  return (
    <button
      type="button"
      className="kr-row"
      data-open={open || undefined}
      data-failed={failed || undefined}
      data-running={item.running || undefined}
      aria-expanded={open}
      onClick={onToggle}
    >
      {item.running ? (
        <span className="kp-log__lead-dots">
          <LoadingDots decorative />
        </span>
      ) : (
        <Glyph icon={ArrowRight01Icon} size={12} className="kr-row__chev" />
      )}
      <span className="kr-row__time tabular">{secondsTime(item.start)}</span>
      <span className="kp-log__source" title={sourceTitle}>
        {item.sourceKind === 'session' && item.agentId ? (
          <AgentMark agent={item.agentId as AgentId} size={13} />
        ) : (
          <Icon icon={Key01Icon} size={13} />
        )}
        <span className="kp-log__trunc">{sourceLabel}</span>
      </span>
      <span className="kp-log__model-cell" title={`${meta.name} · ${modelLabel}`}>
        <ProviderMark
          provider={meta.id}
          icon={meta.icon}
          local={meta.local}
          size={13}
          boxSize={15}
        />
        <span className="kp-log__trunc kr-mono">{modelLabel}</span>
      </span>
      <span className="kp-log__status">
        {item.running ? (
          <span className="kr-faint">{statusText}</span>
        ) : failed ? (
          <>
            <Glyph icon={Alert02Icon} size={12} className="kr-bad" />
            <span className="kr-bad kp-log__trunc">{statusText}</span>
          </>
        ) : (
          <span className="kr-faint tabular">{statusText}</span>
        )}
      </span>
      <span className="kr-num tabular" title={inputTotal > 0 ? exactCount(inputTotal) : undefined}>
        {inputTotal > 0 ? tokens(inputTotal, tokenUnit) : '—'}
      </span>
      <span
        className="kr-num tabular"
        title={!item.running && item.output > 0 ? exactCount(item.output) : undefined}
      >
        {item.running ? '…' : item.output > 0 ? tokens(item.output, tokenUnit) : '—'}
      </span>
      <span className={cn('kr-num tabular', hitTone(hit))}>
        {hit === null ? '—' : `${Math.round(hit * 100)}%`}
      </span>
      <span className="kr-num tabular kr-faint">
        {formatTtftAndTotal(item.ttftMs, item.totalMs, item.running)}
      </span>
      <span className={cn('kr-num tabular', item.cost === null ? 'kr-faint' : undefined)}>
        {costText}
      </span>
    </button>
  )
}

function GatewayLogDetail({
  item,
  meta,
  sessionProject,
}: {
  item: GatewayRequestLogItem
  meta: ProviderMeta
  sessionProject: string | null
}) {
  const { t } = useTranslation('usage')
  const [copied, setCopied] = useState(false)
  const failed = isErrorItem(item)
  const totalTokens = item.cacheRead + item.cacheWrite + item.input + item.output
  const payload = item.errorText ? formatErrorPayload(item.errorText) : null

  const genMs =
    item.ttftMs !== null && item.totalMs !== null && item.totalMs >= item.ttftMs
      ? item.totalMs - item.ttftMs
      : null
  const tokPerSec =
    !item.running && item.output > 0 && genMs !== null && genMs > 0
      ? Math.round((item.output / (genMs / 1000)) * 10) / 10
      : null

  const tokenBreakdown = [
    { key: 'read', value: item.cacheRead, label: t('parts.cacheRead') },
    { key: 'write', value: item.cacheWrite, label: t('parts.cacheWrite') },
    { key: 'input', value: item.input, label: t('parts.input') },
    { key: 'output', value: item.output, label: t('parts.output') },
  ]

  const copyPayload = () => {
    if (!payload) return
    navigator.clipboard
      .writeText(payload.code)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      })
      .catch(() => {})
  }

  const openRequestsPane = () => {
    if (!item.sessionId) return
    openSession(item.sessionId, sessionProject ?? '')
    toggleSidePane(item.sessionId, 'requests', true)
  }

  return (
    <div className="kr-detail">
      <div className="kr-facts">
        <span className="kr-fact kr-mono">
          {item.servedModel && item.servedModel !== item.model
            ? `${item.model} → ${item.servedModel}`
            : item.model}
        </span>
        <span className="kr-fact">{meta.name}</span>
        <span className="kr-fact">{protocolLabel(item.protocol)}</span>
        {item.stream === true && <span className="kr-fact">{t('gateway.log.stream')}</span>}
        {item.maxTokens !== null && item.maxTokens !== undefined && (
          <span className="kr-fact">
            max_tokens <b className="tabular">{exactCount(item.maxTokens)}</b>
          </span>
        )}
        {item.stopReason && (
          <span className="kr-fact">
            {t('gateway.log.stopReason')} <b className="kr-mono">{item.stopReason}</b>
          </span>
        )}
        {item.retryAttempt != null && item.retryAttempt > 1 && (
          <span className="kr-fact">
            {t('gateway.log.retryAttempt', { count: item.retryAttempt })}
          </span>
        )}
        {item.responseId && <span className="kr-fact kr-mono">{item.responseId}</span>}
      </div>

      {failed && (
        <p role="alert" className="kr-error">
          <Glyph icon={Alert02Icon} size={13} />
          {item.errorKind
            ? t(`gateway.log.errorMessages.${item.errorKind}`, {
                provider: meta.name,
                status: item.status ?? 0,
              })
            : t('gateway.log.errorMessages.upstream', {
                provider: meta.name,
                status: item.status ?? 0,
              })}
        </p>
      )}

      {payload && (
        <section className="kr-section">
          <div className="kr-section__label">
            <span>{t('gateway.log.upstreamResponse')}</span>
            <span className="kr-section__meta">{t('gateway.log.first2kb')}</span>
          </div>
          <BlockFrame
            className="kr-raw"
            data-wrap=""
            header={
              <>
                <span className="block-frame-lang">{payload.lang}</span>
                <BlockSpacer />
                <BlockAction
                  label={copied ? t('gateway.log.copied') : t('gateway.log.copy')}
                  onClick={copyPayload}
                >
                  <Glyph icon={copied ? Tick02Icon : Copy01Icon} size={14} />
                </BlockAction>
              </>
            }
          >
            <CodeBlock code={payload.code} language={payload.lang} lineNumbers />
          </BlockFrame>
        </section>
      )}

      {item.retryFollowUp && (
        <section className="kr-section">
          <div className="kr-section__label">
            <span>{t('gateway.log.after')}</span>
          </div>
          <div className="kr-line">
            <span className="kr-row__time tabular">{secondsTime(item.retryFollowUp.at)}</span>
            <b>
              {item.retryFollowUp.status === 200
                ? t('gateway.log.retrySucceeded', {
                    attempt: item.retryFollowUp.attempt,
                    status: item.retryFollowUp.status,
                  })
                : t('gateway.log.retryFailed', {
                    attempt: item.retryFollowUp.attempt,
                    status: item.retryFollowUp.status ?? 0,
                  })}
            </b>
            {item.retryFollowUp.ttftMs !== null && (
              <span className="kr-line__text tabular">
                {t('gateway.log.ttftInline', {
                  value: formatLatency(item.retryFollowUp.ttftMs),
                })}
              </span>
            )}
          </div>
        </section>
      )}

      {totalTokens > 0 && (
        <div className="kr-tokens">
          <div className="kr-bar" aria-hidden>
            {tokenBreakdown.map(
              (part) =>
                part.value > 0 && (
                  <i
                    key={part.key}
                    data-part={part.key}
                    style={{ width: `max(${(part.value / totalTokens) * 100}%, 3px)` }}
                  />
                ),
            )}
          </div>
          <dl className="kr-split">
            {tokenBreakdown.map((part) => (
              <div key={part.key}>
                <dt>
                  <i data-part={part.key} aria-hidden />
                  {part.label}
                </dt>
                <dd className="tabular">
                  {exactCount(part.value)}
                  {part.key === 'output' && item.reasoning !== null && item.reasoning > 0 && (
                    <em>
                      {t('gateway.log.reasoningInline', { tokens: exactCount(item.reasoning) })}
                    </em>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {!failed && !item.running && (item.ttftMs !== null || item.totalMs !== null) && (
        <dl className="kr-split kp-timing">
          {item.queueMs !== null && (
            <div>
              <dt>{t('gateway.log.timing.queue')}</dt>
              <dd className="tabular">{formatLatency(item.queueMs)}</dd>
            </div>
          )}
          <div>
            <dt>{t('gateway.log.timing.ttft')}</dt>
            <dd className="tabular">{formatLatency(item.ttftMs)}</dd>
          </div>
          {genMs !== null && (
            <div>
              <dt>{t('gateway.log.timing.generate')}</dt>
              <dd className="tabular">{formatLatency(genMs)}</dd>
            </div>
          )}
          {tokPerSec !== null && (
            <div>
              <dt>{t('gateway.log.timing.speed')}</dt>
              <dd className="tabular">{tokPerSec} tok/s</dd>
            </div>
          )}
        </dl>
      )}

      <div className="kp-log__foot">
        <span className="kr-faint">{t('gateway.log.noContentNote')}</span>
        {item.sourceKind === 'session' && item.sessionId && (
          <Button size="sm" variant="secondary" onClick={openRequestsPane}>
            <span>{t('gateway.log.openSessionRequests')}</span>
            <Icon icon={ArrowUpRight01Icon} size={13} />
          </Button>
        )}
      </div>
    </div>
  )
}
