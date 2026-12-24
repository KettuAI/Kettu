// Integrated in-page OAuth connection stage for installed MCP server pages: replaces cramped
// modal/popover prompts with a full-width, calm section that evolves smoothly through ready to
// connect, browser waiting (with 3-step track and live countdown), device code verification,
// inline error/expired recovery, and a quiet collapsed connected row.

import { useEffect, useState } from 'react'
import {
  Alert02Icon,
  ArrowUpRight01Icon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MarketServer } from '@shared/marketplace'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Bar } from '@renderer/components/ui/bar'
import { copyOrTell } from '@renderer/lib/clipboard'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { useHostScope } from '@renderer/stores/host-scope'
import { useHostName } from '@renderer/stores/window-host'
import {
  cancelConnect,
  connectServer,
  dismissConnect,
  openPage,
  opensBrowserOnHost,
  reopenConnect,
} from './actions'
import { useSignOut } from './sign-out'
import { useConnectFlow, useConnection } from './hooks'
import { glideListRows } from './list-glide'
import { oauthFlow } from './model'
import { onSignInRequest, signInRequested, takeSignInRequest } from './sign-in-request'
import { clearBeat, setBeatInterval } from '@renderer/lib/beat'

function serverHostOf(server: MarketServer): string {
  if (server.spec.type !== 'http') return ''
  return URL.parse(server.spec.url)?.host ?? ''
}

function stripScheme(url: string): string {
  return url.replace(/^https?:\/\//i, '').replace(/\/$/, '')
}

function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

/** Ticks once per second while `expiresAt` is active, returning remaining milliseconds. */
function useRemainingMs(expiresAt: number | undefined): number | null {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!expiresAt) return
    const tick = (): void => setNow(Date.now())
    tick()
    const timer = setBeatInterval(tick, 1000)
    return () => clearBeat(timer)
  }, [expiresAt])
  if (!expiresAt) return null
  return Math.max(0, expiresAt - now)
}

function InlineCopyButton({
  text,
  label,
  variant = 'secondary',
}: {
  text: string
  label: string
  variant?: 'primary' | 'secondary' | 'ghost'
}) {
  const { t } = useTranslation('marketplace')
  const [copied, setCopied] = useState(false)
  return (
    <Button
      size="sm"
      variant={variant}
      icon={<Icon icon={Copy01Icon} size={14} />}
      onClick={() => {
        void copyOrTell(text, () => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1600)
        })
      }}
    >
      {copied ? t('connect.copied') : label}
    </Button>
  )
}

/**
 * Full-width in-page OAuth stage for an installed MCP server.
 * When `compactConnected` is true and the server is already connected with no active flow, renders
 * a single quiet row suitable for the Account card at the bottom of the page.
 */
export function McpConnectionStage({
  server,
  compactConnected = false,
}: {
  server: MarketServer
  compactConnected?: boolean
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const hostName = useHostName()
  const flow = useConnectFlow(server.id)
  const connection = useConnection(server.id)
  const [reopening, setReopening] = useState(false)
  const [copiedAndOpened, setCopiedAndOpened] = useState(false)
  const signOut = useSignOut(server, connection?.state === 'connected' ? connection.account : null)

  const kind = oauthFlow(server.spec)
  const host = serverHostOf(server)
  const computer = hostName(scope.hostId)
  const onHost = opensBrowserOnHost(scope, server.spec)

  const browserExpiresAt = flow?.start?.kind === 'browser' ? flow.start.expiresAt : undefined
  const deviceExpiresAt = flow?.start?.kind === 'device' ? flow.start.expiresAt : undefined
  const browserRemaining = useRemainingMs(browserExpiresAt)
  const deviceRemaining = useRemainingMs(deviceExpiresAt)

  useEffect(() => {
    if (!kind) return
    const trigger = (): void => {
      if (!takeSignInRequest(scope.hostId, server.id)) return
      void connectServer(scope, server, server.agents)
    }
    if (signInRequested(scope.hostId, server.id)) trigger()
    return onSignInRequest(scope.hostId, server.id, trigger)
  }, [kind, scope, server])

  if (!kind) return null

  const startConnect = (): void => {
    void connectServer(scope, server, server.agents)
  }
  const handleCancel = (): void => {
    void cancelConnect(scope, server.id, server.title)
  }
  const handleReopen = async (): Promise<void> => {
    setReopening(true)
    try {
      await reopenConnect(scope, server.id)
    } finally {
      setReopening(false)
    }
  }

  // 1. Active browser OAuth waiting or starting
  if (
    flow?.phase === 'starting' ||
    (flow?.phase === 'waiting' && (flow.start?.kind === 'browser' || flow.start?.kind === 'open'))
  ) {
    const isWaitingBrowser = flow.phase === 'waiting' && flow.start?.kind === 'browser'
    const openedOnHost =
      isWaitingBrowser && flow.start?.kind === 'browser' && flow.start.openedOnHost === true
    const headlessFallback = isWaitingBrowser && onHost && !openedOnHost
    const canReopen = isWaitingBrowser && (!onHost || openedOnHost)
    const countdown = browserRemaining !== null ? formatCountdown(browserRemaining) : null

    return (
      <div className="mx-conn-stage" role="status">
        <div className="mx-conn-stage__top">
          <div className="mx-conn-stage__lead">
            <TurnDots phase="working" />
            <div className="mx-conn-stage__copy">
              <b>
                {!isWaitingBrowser
                  ? t('row.connecting')
                  : headlessFallback
                    ? t('connect.stage.headlessTitle', { host: computer })
                    : onHost
                      ? t('connect.browserWaitingOnHost', { host: computer })
                      : t('connect.stage.browserTitle', { name: server.title })}
              </b>
              <p>
                {!isWaitingBrowser
                  ? t('connect.stage.preparing', { name: server.title })
                  : headlessFallback
                    ? t('connect.browserFallbackOnHost', { host: computer })
                    : onHost
                      ? t('connect.browserHintOnHost', { host: computer })
                      : t('connect.stage.browserBody')}
              </p>
            </div>
          </div>
          <Button size="sm" variant="ghost" onClick={handleCancel}>
            {t('common:actions.cancel')}
          </Button>
        </div>

        <div className="mx-conn-steps" aria-label={t('connect.stage.stepsLabel')}>
          <div
            className="mx-conn-step"
            data-state={!isWaitingBrowser ? 'active' : headlessFallback ? 'warn' : 'done'}
          >
            <span className="mx-conn-step__badge" aria-hidden="true">
              {!isWaitingBrowser ? '1' : headlessFallback ? '!' : '✓'}
            </span>
            <span>
              {!isWaitingBrowser
                ? t('connect.stage.stepStart')
                : headlessFallback
                  ? t('connect.stage.stepNoBrowser')
                  : onHost
                    ? t('connect.stage.stepOpenedOnHost', { host: computer })
                    : t('connect.stage.stepOpened')}
            </span>
          </div>
          <div className="mx-conn-step" data-state={isWaitingBrowser ? 'active' : 'pending'}>
            <span className="mx-conn-step__badge" aria-hidden="true">
              2
            </span>
            <span>
              {countdown
                ? t('connect.stage.stepApproveTimer', { time: countdown })
                : t('connect.stage.stepApprove')}
            </span>
          </div>
          <div className="mx-conn-step" data-state="pending">
            <span className="mx-conn-step__badge" aria-hidden="true">
              3
            </span>
            <span>{t('connect.stage.stepExchange')}</span>
          </div>
        </div>

        {isWaitingBrowser && flow.start?.kind === 'browser' && (
          <div className="mx-conn-stage__bar">
            <div className="mx-conn-stage__acts">
              {canReopen && (
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Icon icon={ArrowUpRight01Icon} size={14} />}
                  loading={reopening}
                  onClick={() => void handleReopen()}
                >
                  {onHost
                    ? t('connect.stage.openAgainOnHost', { host: computer })
                    : t('connect.openAgain')}
                </Button>
              )}
              <InlineCopyButton
                text={flow.start.url}
                label={t('connect.copyLink')}
                variant={headlessFallback ? 'primary' : 'secondary'}
              />
            </div>
            {countdown && (
              <span className="mx-conn-stage__meta">
                {t('connect.stage.timeoutNote', { time: countdown })}
              </span>
            )}
          </div>
        )}
      </div>
    )
  }

  // 2. Active device code flow (RFC 8628, e.g. GitHub MCP)
  if (flow?.phase === 'waiting' && flow.start?.kind === 'device') {
    const { userCode, verificationUri } = flow.start
    const countdown = deviceRemaining !== null ? formatCountdown(deviceRemaining) : null
    const pct =
      deviceRemaining !== null ? Math.min(100, Math.max(4, (deviceRemaining / 900_000) * 100)) : 100

    const copyAndOpen = (): void => {
      void copyOrTell(userCode, () => {
        setCopiedAndOpened(true)
        setTimeout(() => setCopiedAndOpened(false), 1800)
      })
      openPage(verificationUri)
    }

    return (
      <div className="mx-conn-stage" role="status">
        <div className="mx-conn-device">
          <div className="mx-conn-device__well">
            <span className="mx-conn-device__lbl">{t('connect.stage.deviceCodeLabel')}</span>
            <code className="mx-conn-device__code" data-selectable="">
              {userCode}
            </code>
            <Bar className="mx-conn-device__bar" value={pct} />
            {countdown && (
              <span className="mx-conn-stage__meta">
                {t('connect.stage.expiresIn', { time: countdown })}
              </span>
            )}
          </div>

          <div className="mx-conn-device__side">
            <div className="mx-conn-stage__copy">
              <b>{t('connect.deviceTitle', { service: server.title })}</b>
              <p>
                {t('connect.stage.deviceBody', {
                  service: server.title,
                  url: stripScheme(verificationUri),
                })}
              </p>
            </div>
            <div className="mx-conn-stage__acts">
              <Button
                size="sm"
                variant="primary"
                icon={<Icon icon={ArrowUpRight01Icon} size={14} />}
                onClick={copyAndOpen}
              >
                {copiedAndOpened
                  ? t('connect.stage.copiedOpening', { service: server.title })
                  : t('connect.stage.copyAndOpen', { service: server.title })}
              </Button>
              <InlineCopyButton text={userCode} label={t('connect.copyCode')} />
            </div>
          </div>
        </div>

        <div className="mx-conn-stage__bar">
          <span className="mx-conn-stage__wait">
            <TurnDots phase="working" />
            <span>{t('connect.deviceWaiting', { service: server.title })}</span>
          </span>
          <Button size="sm" variant="ghost" onClick={handleCancel}>
            {t('common:actions.cancel')}
          </Button>
        </div>
      </div>
    )
  }

  // 3. Connected (quiet single row)
  if (!flow && connection?.state === 'connected') {
    const row = (
      <div className="mx-row" data-plain="">
        <div className="mx-conn-ok-lead">
          <span className="mx-conn-ok-icon" aria-hidden="true">
            <Icon icon={CheckmarkCircle02Icon} size={16} />
          </span>
          <div className="mx-row__text">
            <b>{t('redesign.mcpPage.signedInWith', { name: server.title })}</b>
            <small>
              {connection.account
                ? `${t('redesign.mcpPage.accountLabel', { account: connection.account })} · ${t('connect.stage.localStorageShort', { host: computer })}`
                : t('connect.stage.localStorageShort', { host: computer })}
            </small>
          </div>
        </div>
        <div className="mx-row__end">
          <Button size="sm" variant="secondary" onClick={signOut.ask}>
            {t('mcp.signOut')}
          </Button>
          {signOut.dialog}
        </div>
      </div>
    )
    return compactConnected ? (
      row
    ) : (
      <div ref={glideListRows} className="mx-list">
        {row}
      </div>
    )
  }

  // 4. Failed / Needs reconnect / Error
  const errorMessage =
    flow?.phase === 'failed'
      ? flow.error
      : connection?.state === 'needs-reconnect'
        ? connection.reason
        : connection?.state === 'error'
          ? connection.message
          : null
  const isExpired = connection?.state === 'needs-reconnect' && flow?.phase !== 'failed'

  if (errorMessage) {
    return (
      <div className="mx-conn-stage" data-tone={isExpired ? 'warn' : 'danger'} role="alert">
        <div className="mx-conn-stage__top">
          <div className="mx-conn-stage__lead">
            <span className="mx-conn-stage__icon" data-tone={isExpired ? 'warn' : 'danger'}>
              <Icon icon={Alert02Icon} size={18} />
            </span>
            <div className="mx-conn-stage__copy">
              <b>
                {isExpired
                  ? t('connect.stage.expiredTitle', { name: server.title })
                  : t('connect.stage.failedTitle', { name: server.title })}
              </b>
              <p>{isExpired ? t('connect.stage.expiredBody') : t('connect.stage.failedBody')}</p>
            </div>
          </div>
          <div className="mx-conn-stage__acts">
            {isExpired && (
              <>
                <Button size="sm" variant="secondary" onClick={signOut.ask}>
                  {t('mcp.signOut')}
                </Button>
                {signOut.dialog}
              </>
            )}
            <Button
              size="sm"
              variant="primary"
              icon={<Icon icon={RefreshIcon} size={14} />}
              onClick={() => {
                if (flow?.phase === 'failed') dismissConnect(scope, server.id)
                startConnect()
              }}
            >
              {isExpired ? t('connection.reconnect') : t('common:actions.retry')}
            </Button>
          </div>
        </div>
        <div className="mx-conn-stage__bar">
          <code className="mx-conn-error-detail" data-selectable="">
            {errorMessage}
          </code>
          <InlineCopyButton
            text={errorMessage}
            label={t('connect.stage.copyDetail')}
            variant="ghost"
          />
        </div>
      </div>
    )
  }

  // 5. Ready to connect (disconnected, no active flow)
  return (
    <div className="mx-conn-stage">
      <div className="mx-conn-stage__top">
        <div className="mx-conn-stage__lead">
          <div className="mx-conn-stage__copy">
            <b>{t('connect.stage.readyTitle', { name: server.title })}</b>
            <p>
              {kind === 'device'
                ? t('connect.deviceNote', { service: server.title })
                : onHost
                  ? t('connect.browserNoteOnHost', { service: server.title, host: computer })
                  : t('connect.browserNote', { service: server.title })}
            </p>
          </div>
        </div>
        <Button
          size="sm"
          variant="primary"
          icon={<Icon icon={ArrowUpRight01Icon} size={14} />}
          onClick={startConnect}
        >
          {kind === 'device' ? t('connect.stage.startDevice') : t('connect.stage.connectInBrowser')}
        </Button>
      </div>
      <div className="mx-conn-stage__bar">
        <span className="mx-conn-stage__meta">
          {t('connect.stage.footerSummary', {
            host: computer,
            protocol: kind === 'device' ? 'OAuth Device Flow · RFC 8628' : 'OAuth 2.1 · PKCE S256',
          })}
        </span>
        {host && <span className="mx-conn-stage__host">{host}</span>}
      </div>
    </div>
  )
}
