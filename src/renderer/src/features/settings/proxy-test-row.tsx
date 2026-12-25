// Shared "Test connection" action and inline connectivity status used in Settings > Advanced >
// Proxy and per-agent custom proxy rows (Settings > Agents > <Agent> > Proxy).

import { useRef, useState } from 'react'
import {
  Alert02Icon,
  AlertCircleIcon,
  CheckmarkCircle02Icon,
  InformationCircleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ProxyTestResult } from '@shared/proxy-health'
import type { AgentId } from '@shared/thread'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { SetButton } from './controls'

export interface ProxyTestRowProps {
  /** Agent ID when testing from a per-agent custom proxy row. */
  agentId?: AgentId
  /** Explicit proxy URL to test when in custom mode; omit to test active environment/system proxy. */
  url?: string
  /** Disables the Test connection button (for example while a custom URL is blank or invalid). */
  disabled?: boolean
  /** Changes whenever the mode or target URL changes so stale test results clear automatically. */
  resetKey: string
}

type TestState = { key: string; outcome: ProxyTestResult } | { key: string; error: string } | null

type ProxyReasonKey =
  | 'advanced.proxy.test.reasons.refused'
  | 'advanced.proxy.test.reasons.timedOut'
  | 'advanced.proxy.test.reasons.dns'
  | 'advanced.proxy.test.reasons.network'
  | 'advanced.proxy.test.reasons.generic'

function reasonKeyForErrorCode(code: string | null): ProxyReasonKey {
  switch (code) {
    case 'ECONNREFUSED':
      return 'advanced.proxy.test.reasons.refused'
    case 'ETIMEDOUT':
      return 'advanced.proxy.test.reasons.timedOut'
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return 'advanced.proxy.test.reasons.dns'
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return 'advanced.proxy.test.reasons.network'
    default:
      return 'advanced.proxy.test.reasons.generic'
  }
}

/** Inline connectivity test subrow for global and per-agent proxy settings. */
export function ProxyTestRow({ agentId, url, disabled, resetKey }: ProxyTestRowProps) {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const [testing, setTesting] = useState(false)
  const [state, setState] = useState<TestState>(null)
  const seqRef = useRef(0)

  const current = state && state.key === resetKey ? state : null

  const runTest = async () => {
    const seq = ++seqRef.current
    const key = resetKey
    setTesting(true)
    try {
      const trimmed = url !== undefined ? url.trim() : undefined
      const outcome = await scope.request('proxy.test', {
        ...(agentId !== undefined ? { agentId } : {}),
        ...(trimmed !== undefined ? { url: trimmed } : {}),
      })
      if (seqRef.current !== seq) return
      setState({ key, outcome })
    } catch (error) {
      if (seqRef.current !== seq) return
      setState({ key, error: errorMessage(error) })
    } finally {
      if (seqRef.current === seq) setTesting(false)
    }
  }

  return (
    <div className="k-subrow">
      <div className="flex min-w-0 flex-1 items-center gap-2 text-small" role="status">
        {testing ? (
          <span className="text-muted-foreground">{t('advanced.proxy.test.testing')}</span>
        ) : current && 'error' in current ? (
          <>
            <Glyph icon={AlertCircleIcon} size={14} className="shrink-0 text-(--danger)" />
            <span className="min-w-0 break-words text-(--danger)">{current.error}</span>
          </>
        ) : current && current.outcome.status === 'reachable' ? (
          <>
            <Glyph icon={CheckmarkCircle02Icon} size={14} className="shrink-0 text-(--success)" />
            <span className="min-w-0 break-words text-(--success)">
              {t('advanced.proxy.test.reachable', {
                url: current.outcome.proxyUrl,
                ms: current.outcome.latencyMs,
              })}
            </span>
          </>
        ) : current && current.outcome.status === 'unreachable' ? (
          <>
            <Glyph icon={Alert02Icon} size={14} className="shrink-0 text-(--danger)" />
            <span className="min-w-0 break-words text-(--danger)">
              {t('advanced.proxy.test.unreachable', {
                url: current.outcome.proxyUrl,
                reason: t(reasonKeyForErrorCode(current.outcome.errorCode)),
              })}
            </span>
          </>
        ) : current && current.outcome.status === 'direct' ? (
          <>
            <Glyph
              icon={InformationCircleIcon}
              size={14}
              className="shrink-0 text-muted-foreground"
            />
            <span className="min-w-0 break-words text-muted-foreground">
              {t('advanced.proxy.test.direct')}
            </span>
          </>
        ) : current && current.outcome.status === 'invalid' ? (
          <>
            <Glyph icon={AlertCircleIcon} size={14} className="shrink-0 text-(--danger)" />
            <span className="min-w-0 break-words text-(--danger)">
              {t(
                current.outcome.issue === 'socks-credentials'
                  ? 'advanced.proxy.socksCredentials'
                  : current.outcome.issue === 'path-query-fragment'
                    ? 'advanced.proxy.pathQueryFragment'
                    : 'advanced.proxy.invalid',
              )}
            </span>
          </>
        ) : (
          <span className="text-muted-foreground">{t('advanced.proxy.test.hint')}</span>
        )}
      </div>
      <SetButton
        variant="secondary"
        size="sm"
        loading={testing}
        disabled={disabled}
        onClick={() => void runTest()}
        className="shrink-0"
      >
        {t('advanced.proxy.test.button')}
      </SetButton>
    </div>
  )
}
