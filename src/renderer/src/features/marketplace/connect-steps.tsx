// The steps of connecting a server that signs in: the wait while the user is in the browser or
// enters a code, why it did not work, and what can use it once it does.

import { useEffect, useState, type ReactNode } from 'react'
import { Alert02Icon, BubbleChatIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { formatCountdown, stripUrlScheme } from '@shared/marketplace-item'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { DialogDescription, DialogTitle } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { clearBeat, setBeatInterval } from '@renderer/lib/beat'
import { copyOrTell } from '@renderer/lib/clipboard'
import { errorMessage, host, sessionHost } from '@renderer/lib/host'
import { agentName } from '@renderer/stores/agents'
import type { HostScope } from '@renderer/stores/host-scope'
import type { ConnectFlow } from '@renderer/stores/marketplace'
import { useThreadsStore } from '@renderer/stores/threads'
import { openPage, opensBrowserOnHost, reopenConnect } from './actions'
import { MarketDialogBody, MarketDialogFoot } from './market-dialog'
import { MarketButton, MarketRing, Tray, TrayLine } from './market-ui'

/** A word in a line that does something; `done` takes its place for a moment once it has. */
export function LineButton({
  children,
  done,
  onClick,
}: {
  children: string
  done?: string
  onClick: () => void | Promise<unknown>
}) {
  const [said, setSaid] = useState(false)
  return (
    <button
      type="button"
      className="mkt-act"
      onClick={() => {
        void Promise.resolve(onClick()).then(() => {
          if (!done) return
          setSaid(true)
          window.setTimeout(() => setSaid(false), 1500)
        })
      }}
    >
      {said && done ? done : children}
    </button>
  )
}

function Waiting({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="mkt-wait" role="status">
      <MarketRing />
      <div>
        <b>{title}</b>
        {children && <small>{children}</small>}
      </div>
    </div>
  )
}

/** How long a code still works, by the second. */
function CodeWait({ service, expiresAt }: { service: string; expiresAt: number }) {
  const { t } = useTranslation('marketplace')
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setBeatInterval(() => setNow(Date.now()), 1000)
    return () => clearBeat(timer)
  }, [])
  const left = expiresAt - now
  return (
    <Waiting title={t('connect.deviceWaiting', { service })}>
      {left > 0
        ? t('market.connect.codeLeft', { time: formatCountdown(left) })
        : t('installSheet.waitingExpired')}
    </Waiting>
  )
}

/** While the user signs in: in the browser, or with a code entered on the service's page. */
export function ConnectWait({
  scope,
  serverId,
  service,
  computer,
  flow,
  onCancel,
}: {
  scope: HostScope
  serverId: string
  service: string
  /** The computer the server is connected on, for a sign-in that ends in its browser. */
  computer: string
  flow: ConnectFlow | null
  onCancel: () => void
}) {
  const { t } = useTranslation('marketplace')
  const start = flow?.phase === 'waiting' ? flow.start : null
  const cancel = <MarketButton onClick={onCancel}>{t('market.do.cancel')}</MarketButton>
  if (start?.kind === 'device') {
    return (
      <>
        <MarketDialogBody>
          <div>
            <div className="mkt-box__label">
              {t('installSheet.enterCodeAt')} {stripUrlScheme(start.verificationUri)}
            </div>
            <div className="mkt-devcode">
              <code data-selectable="">{start.userCode}</code>
              <LineButton done={t('connect.copied')} onClick={() => copyOrTell(start.userCode)}>
                {t('connect.copyCode')}
              </LineButton>
            </div>
          </div>
          <CodeWait service={service} expiresAt={start.expiresAt} />
        </MarketDialogBody>
        <MarketDialogFoot>
          {cancel}
          <MarketButton
            look="main"
            deed="link"
            onClick={() => {
              void copyOrTell(start.userCode)
              openPage(start.verificationUri)
            }}
          >
            {t('connect.stage.copyAndOpen', { service })}
          </MarketButton>
        </MarketDialogFoot>
      </>
    )
  }
  const page = start?.kind === 'browser' ? start : null
  const away = opensBrowserOnHost(scope)
  const noBrowser = away && page !== null && page.openedOnHost !== true
  return (
    <>
      <MarketDialogBody>
        <Waiting
          title={
            !page
              ? t('row.connecting')
              : away
                ? t('connect.browserWaitingOnHost', { host: computer })
                : t('market.connect.waiting')
          }
        >
          {page && (
            <>
              {noBrowser
                ? t('connect.browserFallbackOnHost', { host: computer })
                : t('market.connect.waitingLine')}{' '}
              {!noBrowser && (
                <LineButton onClick={() => reopenConnect(scope, serverId)}>
                  {t('market.connect.again')}
                </LineButton>
              )}{' '}
              <LineButton done={t('connect.copied')} onClick={() => copyOrTell(page.url)}>
                {t('market.connect.copyLink')}
              </LineButton>
            </>
          )}
        </Waiting>
      </MarketDialogBody>
      <MarketDialogFoot>{cancel}</MarketDialogFoot>
    </>
  )
}

/** Why a server did not connect, with another try. */
export function ConnectFailed({
  name,
  error,
  onRetry,
  onClose,
}: {
  name: string
  error: string
  onRetry: () => void
  onClose: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  return (
    <>
      <MarketDialogBody>
        <div className="k-alert" data-tone="red" role="alert">
          <Icon icon={Alert02Icon} size={16} />
          <div className="k-alert__body">
            <b>{t('installSheet.signInFailedTitle', { name })}</b>
            <small data-selectable="">{error}</small>
          </div>
        </div>
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton onClick={onClose}>{t('common:actions.close')}</MarketButton>
        <MarketButton look="main" deed="link" onClick={onRetry}>
          {t('common:actions.retry')}
        </MarketButton>
      </MarketDialogFoot>
    </>
  )
}

/**
 * What can use a server that just connected: new sessions have it at once; an open one gets it when
 * its agent attaches again, which Use now does between turns.
 */
function WhoHasIt({ serverName, hostId }: { serverName: string; hostId: string | null }) {
  const { t } = useTranslation('marketplace')
  const replicas = useThreadsStore((s) => s.replicas)
  const [used, setUsed] = useState<readonly string[]>([])
  const open = Object.entries(replicas).flatMap(([sessionId, replica]) => {
    const session = replica.state?.session
    if (!session || sessionHost(sessionId) !== hostId) return []
    // One that took it stays in the list, so its line says so rather than going away.
    const waits = (session.mcpChanged ?? []).includes(serverName)
    if (!waits && !used.includes(sessionId)) return []
    return [{ sessionId, title: session.title, agentId: session.agentId }]
  })
  const applyNow = (sessionId: string, title: string) => {
    host('sessions.applyMcp', { sessionId })
      .then(() => setUsed((ids) => [...ids, sessionId]))
      .catch((error: unknown) =>
        toast(t('get.ready.useNowFailed', { name: title, error: errorMessage(error) }), undefined, {
          tone: 'warning',
        }),
      )
  }
  const done = (word: string) => (
    <span className="mkt-got">
      <Icon icon={Tick02Icon} size={13} />
      {word}
    </span>
  )
  return (
    <Tray>
      <TrayLine
        icon={BubbleChatIcon}
        title={t('market.connect.newSessions')}
        line={t('market.connect.newSessionsLine')}
      >
        {done(t('market.connect.ready'))}
      </TrayLine>
      {open.map(({ sessionId, title, agentId }) => {
        const name = title ?? t('market.connect.newSessions')
        return (
          <TrayLine
            key={sessionId}
            icon={<AgentMark agent={agentId} size={17} hostId={hostId} dot={null} />}
            title={name}
            line={t('market.connect.openSession', { agent: agentName(agentId, hostId) })}
          >
            {used.includes(sessionId) ? (
              done(t('market.connect.used'))
            ) : (
              <MarketButton onClick={() => applyNow(sessionId, name)}>
                {t('market.connect.useNow')}
              </MarketButton>
            )}
          </TrayLine>
        )
      })}
    </Tray>
  )
}

/** It connected: as whom, who has it, and a new session to try it in. */
export function ConnectDone({
  tile,
  name,
  line,
  hostId,
  forBot,
  onTry,
  onClose,
}: {
  tile: ReactNode
  name: string
  line: string
  hostId: string | null
  /** Only the Bot it was got for has it, so there is no session to try it in. */
  forBot: boolean
  onTry: () => void
  onClose: () => void
}) {
  const { t } = useTranslation('marketplace')
  return (
    <>
      <header className="mkt-okh">
        {tile}
        <DialogTitle>{t('market.connect.done', { name })}</DialogTitle>
        <DialogDescription>{line}</DialogDescription>
      </header>
      {!forBot && (
        <MarketDialogBody>
          <WhoHasIt serverName={name} hostId={hostId} />
        </MarketDialogBody>
      )}
      <MarketDialogFoot>
        <MarketButton look={forBot ? 'main' : 'plain'} onClick={onClose}>
          {t('market.do.done')}
        </MarketButton>
        {!forBot && (
          <MarketButton look="main" deed="own" onClick={onTry}>
            {t('market.do.tryNew')}
          </MarketButton>
        )}
      </MarketDialogFoot>
    </>
  )
}
