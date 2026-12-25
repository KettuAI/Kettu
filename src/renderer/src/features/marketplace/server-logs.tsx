// A command server's processes that run now, and what each wrote to its error output: the last
// 1 MB each, with its keys masked.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CommandLineIcon, ComputerTerminal01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { MarketServer } from '@shared/marketplace'
import type { McpInstanceInfo, McpServerLog } from '@shared/mcp-insight'
import {
  createMcpPollRunner,
  createMcpPollState,
  mcpPollViewState,
  scopeMcpPollState,
  type McpPollState,
} from '@shared/mcp-poll'
import { toast } from '@renderer/components/ui/toast'
import { copyOrTell } from '@renderer/lib/clipboard'
import { clockTime, mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { useSessionsStore } from '@renderer/stores/sessions'
import { startVisiblePoll } from './hooks'
import {
  MarketButton,
  MarketChoice,
  MarketEmpty,
  MarketPick,
  Shelf,
  Tray,
  TrayLine,
} from './market-ui'
import { homeShort } from './model'
import { ReadProblem, READ_AGAIN_MS } from './read-problem'

/** The processes of a command server that run now, with Stop. */
export function ServerProcesses({ server }: { server: MarketServer }) {
  const { t } = useTranslation('marketplace')
  const { request } = useHostScope()
  const [instances, setInstances] = useState<McpInstanceInfo[] | null>(null)
  const lastJsonRef = useRef<string | undefined>(undefined)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const applyInstances = useCallback((next: McpInstanceInfo[]) => {
    if (!mountedRef.current) return
    const serialized = JSON.stringify(next)
    if (serialized === lastJsonRef.current) return
    lastJsonRef.current = serialized
    setInstances(next)
  }, [])
  const read = useCallback(() => {
    void request('market.mcpInstances', { serverId: server.id })
      .then(applyInstances)
      .catch(() => applyInstances([]))
  }, [request, server.id, applyInstances])
  useEffect(() => startVisiblePoll(read, READ_AGAIN_MS), [read])
  const running = (instances ?? []).filter((instance) => instance.running)
  const stop = (instance: McpInstanceInfo) => {
    request('market.mcpStop', { serverId: server.id, instance: instance.id })
      .catch((error: unknown) =>
        toast(t('mcp.page.stopFailed', { error: errorMessage(error) }), undefined, {
          tone: 'warning',
        }),
      )
      .finally(read)
  }
  return (
    <Shelf title={t('mcp.page.running')}>
      {running.length === 0 ? (
        <p className="mkt-hint">{t('mcp.page.noneRunning')}</p>
      ) : (
        <Tray>
          {running.map((instance) => (
            <InstanceLine key={instance.id} instance={instance} stop={() => stop(instance)} />
          ))}
        </Tray>
      )}
    </Shelf>
  )
}

function InstanceLine({ instance, stop }: { instance: McpInstanceInfo; stop(): void }) {
  const { t } = useTranslation('marketplace')
  const session = useSessionsStore((s) =>
    instance.sessionId ? s.byId[instance.sessionId] : undefined,
  )
  const where =
    instance.sharing === 'all'
      ? t('mcp.page.sharedAll')
      : instance.sharing === 'folder'
        ? t('mcp.page.sharedFolder', { folder: homeShort(instance.folder) })
        : (session?.title ?? t('mcp.page.aSession'))
  const facts = [
    instance.sharing === 'session' || instance.sharing === 'link'
      ? homeShort(instance.folder)
      : null,
    instance.startedAt ? t('mcp.page.started', { time: clockTime(instance.startedAt) }) : null,
    instance.lastCallAt
      ? t('mcp.page.lastCall', { ago: mediumAgo(instance.lastCallAt) })
      : t('mcp.page.noCall'),
    instance.stopsAt ? t('mcp.page.stopsAt', { time: clockTime(instance.stopsAt) }) : null,
  ].filter(Boolean)
  return (
    <TrayLine icon={ComputerTerminal01Icon} title={where} line={facts.join(' · ')}>
      <MarketButton onClick={stop}>{t('mcp.page.stop')}</MarketButton>
    </TrayLine>
  )
}

const WARN = /\bwarn(ing)?\b/i
const ERROR = /\b(error|fatal|exception|panic|traceback)\b/i

/** A command server's stderr, per instance, the last 1 MB each, its keys masked. */
export function ServerLogs({ server }: { server: MarketServer }) {
  const { t } = useTranslation('marketplace')
  const { hostId, request } = useHostScope()
  const scopeKey = `${hostId ?? 'local'}\0${server.id}`
  const [rawPollState, setPollState] = useState<McpPollState<McpServerLog>>(() =>
    createMcpPollState(scopeKey),
  )
  const [chosen, setChosen] = useState<string | null>(null)
  const [retryingKey, setRetryingKey] = useState<string | null>(null)
  const retryRef = useRef<(() => Promise<void>) | null>(null)

  useEffect(() => {
    const runner = createMcpPollRunner<McpServerLog>({
      scopeKey,
      queryKey: scopeKey,
      fetch: () => request('market.mcpLogs', { serverId: server.id }),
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
  }, [request, server.id, scopeKey])

  const pollState = scopeMcpPollState(rawPollState, scopeKey)
  const logs = pollState.items
  const pollError = pollState.error
  const view = mcpPollViewState(pollState)
  const retrying = retryingKey === scopeKey
  const retry = () => {
    const run = retryRef.current
    if (!run || retrying) return
    const key = scopeKey
    setRetryingKey(key)
    void run().finally(() => {
      setRetryingKey((current) => (current === key ? null : current))
    })
  }

  const logSessionIds = useMemo(
    () =>
      logs
        ? [...new Set(logs.map((item) => item.sessionId).filter((id): id is string => Boolean(id)))]
        : [],
    [logs],
  )
  const sessionTitles = useSessionsStore(
    useShallow((s) => {
      const titles: Record<string, string | null | undefined> = {}
      for (const id of logSessionIds) {
        titles[id] = s.byId[id]?.title
      }
      return titles
    }),
  )
  if (view === 'loading') return null
  const problem = pollError !== null && (
    <ReadProblem
      title={t(view === 'error' ? 'mcp.page.logsLoadFailed' : 'mcp.page.logsRefreshFailed')}
      detail={pollError}
      retrying={retrying}
      onRetry={retry}
    />
  )
  if (view === 'error' || view === 'empty') {
    return (
      <section className="mkt-inside">
        {problem}
        {view === 'empty' && (
          <MarketEmpty small icon={CommandLineIcon} title={t('mcp.page.noLogs')} />
        )}
      </section>
    )
  }
  const activeLogs = logs!
  const log = activeLogs.find((item) => item.instance === chosen) ?? activeLogs.at(-1)!
  const label = (item: McpServerLog) =>
    [
      (item.sessionId && sessionTitles[item.sessionId]) || homeShort(item.folder),
      item.running ? t('mcp.page.live') : t('mcp.page.ended'),
    ].join(' · ')
  const copy = () => {
    void copyOrTell(log.text, () => toast(t('mcp.page.copied'), undefined, { tone: 'success' }))
  }
  return (
    <section className="mkt-inside">
      <div className="mkt-inside__bar">
        <MarketPick label={label(log)} menuLabel={t('mcp.page.instance')}>
          {(close) =>
            activeLogs.map((item) => (
              <MarketChoice
                key={item.instance}
                on={item.instance === log.instance}
                label={label(item)}
                onSelect={() => {
                  close()
                  setChosen(item.instance)
                }}
              />
            ))
          }
        </MarketPick>
        <span className="flex-1" />
        <MarketButton onClick={copy} disabled={log.text === ''}>
          {t('mcp.page.copy')}
        </MarketButton>
      </div>
      {problem}
      {log.text === '' ? (
        <MarketEmpty small icon={CommandLineIcon} title={t('mcp.page.emptyLog')} />
      ) : (
        <pre className="mkt-code mkt-output" data-selectable="">
          {log.text.split('\n').map((line, i) => (
            <span
              key={i}
              data-level={ERROR.test(line) ? 'error' : WARN.test(line) ? 'warn' : undefined}
            >
              {line}
              {'\n'}
            </span>
          ))}
        </pre>
      )}
      <p className="mkt-hint">{t('mcp.page.logsMasked')}</p>
    </section>
  )
}
