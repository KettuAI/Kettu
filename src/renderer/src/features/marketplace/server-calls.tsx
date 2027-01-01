// A server's recent calls: metadata only, what was sent and returned staying in the session.

import { Fragment, useEffect, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Search01Icon,
  TimeScheduleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MarketServer } from '@shared/marketplace'
import type { McpCallRecord, McpCallResult } from '@shared/mcp-insight'
import {
  createMcpPollRunner,
  createMcpPollState,
  mcpPollViewState,
  scopeMcpPollState,
  type McpPollState,
} from '@shared/mcp-poll'
import { MCP_TERMINAL_APPS } from '@shared/mcp-terminal'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { bytes, clockTime, monthDayTime } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openSession } from '@renderer/stores/view'
import { startVisiblePoll, useAgentName } from './hooks'
import { MarketButton, MarketChoice, MarketEmpty, MarketPick } from './market-ui'
import { McpSignIn } from './mcp-sign-in'
import { homeShort } from './model'
import { ReadProblem, READ_AGAIN_MS } from './read-problem'

const RANGES = { hour: 3_600_000, day: 86_400_000, week: 7 * 86_400_000, month: 30 * 86_400_000 }
type Range = keyof typeof RANGES

export function ServerCalls({ server }: { server: MarketServer }) {
  const { t } = useTranslation('marketplace')
  const { hostId, request } = useHostScope()
  const [failed, setFailed] = useState(false)
  const [range, setRange] = useState<Range>('day')
  const [query, setQuery] = useState('')
  const trimmedQuery = query.trim()
  const scopeKey = `${hostId ?? 'local'}\0${server.id}`
  const queryKey = JSON.stringify([scopeKey, failed, range, trimmedQuery])
  const [rawPollState, setPollState] = useState<McpPollState<McpCallRecord>>(() =>
    createMcpPollState(scopeKey),
  )
  const [open, setOpen] = useState<number | null>(null)
  const [retryingKey, setRetryingKey] = useState<string | null>(null)
  const retryRef = useRef<(() => Promise<void>) | null>(null)

  useEffect(() => {
    const runner = createMcpPollRunner<McpCallRecord>({
      scopeKey,
      queryKey,
      fetch: async () => {
        const result = await request('market.mcpCalls', {
          serverId: server.id,
          failed,
          since: Date.now() - RANGES[range],
          ...(trimmedQuery ? { query: trimmedQuery } : {}),
        })
        return result.calls
      },
      formatError: errorMessage,
      onUpdate: setPollState,
    })
    const poll = () => runner.poll()
    retryRef.current = poll
    const stopPoll = startVisiblePoll(() => {
      void poll()
    }, READ_AGAIN_MS)
    return () => {
      retryRef.current = null
      runner.dispose()
      stopPoll()
    }
  }, [request, server.id, scopeKey, queryKey, failed, range, trimmedQuery])

  const pollState = scopeMcpPollState(rawPollState, scopeKey)
  const calls = pollState.items
  const pollError = pollState.error
  const view = mcpPollViewState(pollState)
  const retrying = retryingKey === queryKey
  const retry = () => {
    const run = retryRef.current
    if (!run || retrying) return
    const key = queryKey
    setRetryingKey(key)
    void run().finally(() => {
      setRetryingKey((current) => (current === key ? null : current))
    })
  }

  const table = (
    <div className="k-mcp-calls-scroll">
      <table className="k-mcp-calls">
        <thead>
          <tr>
            <th>{t('mcp.page.col.time')}</th>
            <th>{t('mcp.page.col.tool')}</th>
            <th>{t('mcp.page.col.session')}</th>
            <th className="k-mcp-num">{t('mcp.page.col.duration')}</th>
            <th className="k-mcp-num">{t('mcp.page.col.size')}</th>
            <th>{t('mcp.page.col.result')}</th>
          </tr>
        </thead>
        <tbody>
          {(calls ?? []).map((call, i) => (
            <CallRow
              key={`${call.at}-${i}`}
              server={server}
              call={call}
              open={open === i}
              toggle={() => setOpen(open === i ? null : i)}
            />
          ))}
        </tbody>
      </table>
    </div>
  )

  return (
    <section className="mkt-inside">
      <div className="mkt-inside__bar">
        <SegmentedControl<'all' | 'failed'>
          variant="tray"
          aria-label={t('mcp.page.callFilter')}
          value={failed ? 'failed' : 'all'}
          onChange={(next) => setFailed(next === 'failed')}
          options={[
            { value: 'all', label: t('mcp.page.all') },
            { value: 'failed', label: t('mcp.page.failed') },
          ]}
        />
        <MarketPick label={t(`mcp.page.range.${range}`)} menuLabel={t('mcp.page.rangeLabel')}>
          {(close) =>
            (Object.keys(RANGES) as Range[]).map((value) => (
              <MarketChoice
                key={value}
                on={value === range}
                label={t(`mcp.page.range.${value}`)}
                onSelect={() => {
                  close()
                  setRange(value)
                }}
              />
            ))
          }
        </MarketPick>
        <span className="flex-1" />
        <label className="mkt-in mkt-inside__find">
          <Icon icon={Search01Icon} size={14} />
          <input
            type="search"
            value={query}
            placeholder={t('mcp.page.searchCalls')}
            aria-label={t('mcp.page.searchCalls')}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      </div>
      {pollError !== null && (
        <ReadProblem
          title={t(view === 'error' ? 'mcp.page.callsLoadFailed' : 'mcp.page.callsRefreshFailed')}
          detail={pollError}
          retrying={retrying}
          onRetry={retry}
        />
      )}
      {view === 'empty' ? (
        <MarketEmpty
          small
          icon={TimeScheduleIcon}
          title={t(failed ? 'mcp.page.noFailed' : 'mcp.page.noCalls')}
          line={t('mcp.page.callsKept')}
        />
      ) : (
        view !== 'error' &&
        view !== 'loading' && (
          <>
            {table}
            <p className="mkt-hint">{t('mcp.page.callsKept')}</p>
          </>
        )
      )}
    </section>
  )
}

function CallRow({
  server,
  call,
  open,
  toggle,
}: {
  server: MarketServer
  call: McpCallRecord
  open: boolean
  toggle(): void
}) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const agentName = useAgentName()
  const session = useSessionsStore((s) => (call.sessionId ? s.byId[call.sessionId] : undefined))
  const failed = call.result !== 'ok'
  const signIn = /needs sign-in/.test(call.error ?? '')
  const goTo = session ? () => openSession(session.id, session.projectPath) : undefined
  return (
    <Fragment>
      <tr data-failed={failed ? '' : undefined}>
        <td title={monthDayTime(call.at)}>{clockTime(call.at)}</td>
        <td className="k-mcp-call-text" title={call.tool}>
          <code className="k-mkt-mono">{call.tool}</code>
        </td>
        <td className="k-mcp-call-text">
          {call.sessionId ? (
            <button
              type="button"
              className="k-mcp-session"
              disabled={!goTo}
              onClick={goTo}
              title={session?.title ?? undefined}
            >
              {call.agentId && (
                <AgentMark agent={call.agentId} size={14} hostId={hostId} dot={null} />
              )}
              <span className="k-mcp-session-title">
                {session?.title ?? t('mcp.page.aSession')}
              </span>
            </button>
          ) : call.agentId ? (
            <span
              className="k-mcp-session k-mcp-muted"
              title={call.folder ? homeShort(call.folder) : undefined}
            >
              <AgentMark agent={call.agentId} size={14} hostId={hostId} dot={null} />
              <span>
                {call.folder
                  ? t('mcp.page.inTerminalAt', {
                      agent: agentName(call.agentId),
                      folder: homeShort(call.folder),
                    })
                  : t('mcp.page.inTerminal', { agent: agentName(call.agentId) })}
              </span>
            </span>
          ) : call.app ? (
            <span className="k-mcp-session k-mcp-muted">
              <span>{t('mcp.page.inApp', { app: MCP_TERMINAL_APPS[call.app] })}</span>
            </span>
          ) : (
            <span className="k-mcp-muted">{t('mcp.page.terminal')}</span>
          )}
        </td>
        <td className="k-mcp-num">{t('mcp.elapsed', { ms: call.ms })}</td>
        <td className="k-mcp-num">{bytes(call.bytes)}</td>
        <td>
          {failed ? (
            <button
              type="button"
              className="k-mcp-result"
              data-result={call.result}
              aria-expanded={open}
              onClick={toggle}
            >
              {t(`mcp.page.result.${call.result}`)}
              <Icon icon={open ? ArrowDown01Icon : ArrowRight01Icon} size={12} />
            </button>
          ) : (
            <span className="k-mcp-result" data-result="ok">
              {t('mcp.page.result.ok')}
            </span>
          )}
        </td>
      </tr>
      {failed && open && (
        <tr className="k-mcp-call-detail">
          <td colSpan={6}>
            <p>{call.error ?? t(`mcp.page.why.${call.result as Exclude<McpCallResult, 'ok'>}`)}</p>
            {(call.result === 'error' || call.result === 'refused') && (
              <p className="k-mcp-call-next">{t(`mcp.page.next.${call.result}`)}</p>
            )}
            <div className="k-mcp-call-actions">
              {signIn && <McpSignIn server={server} />}
              {goTo && <MarketButton onClick={goTo}>{t('mcp.page.openInSession')}</MarketButton>}
            </div>
          </td>
        </tr>
      )}
    </Fragment>
  )
}
