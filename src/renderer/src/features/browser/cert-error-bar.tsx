import { useState } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { originLabel, type BrowserCertError, type BrowserCertException } from '@shared/browser'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { PaneIcon, PaneSpinner } from '@renderer/features/shell/panel-button'

function formatCertTime(timestampMs: number | null, locale: string): string | null {
  if (timestampMs === null || !Number.isFinite(timestampMs)) return null
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(timestampMs))
  } catch {
    return new Date(timestampMs).toISOString()
  }
}

/**
 * Dedicated warning banner shown under the address bar when a built-in browser page fails TLS
 * verification (self-signed or untrusted private CA). Lets the user inspect full certificate
 * details and explicitly grant an in-memory per-(origin, SHA-256 fingerprint) exception for the
 * current app run only.
 */
export function CertErrorBar({
  certError,
  readOnly,
  disabled,
  onProceed,
  onRetry,
  onLayoutChange,
}: {
  certError: BrowserCertError
  readOnly: boolean
  /** True while an agent owns the tab, preventing manual actions until takeover or turn end. */
  disabled: boolean
  onProceed: () => Promise<void> | void
  onRetry: () => void
  onLayoutChange?: () => void
}) {
  const { t, i18n } = useTranslation('browser')
  const [expanded, setExpanded] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  const label = originLabel(certError.origin)
  const startText = formatCertTime(certError.validStart, i18n.language)
  const endText = formatCertTime(certError.validExpiry, i18n.language)
  const validityText =
    startText && endText
      ? t('cert.validityRange', { start: startText, end: endText })
      : (startText ?? endText ?? t('cert.unknown'))

  const toggleDetails = () => {
    setExpanded((prev) => !prev)
    if (onLayoutChange) requestAnimationFrame(onLayoutChange)
  }

  const proceed = () => {
    if (submitting || readOnly || disabled) return
    setSubmitting(true)
    void Promise.resolve(onProceed()).finally(() => setSubmitting(false))
  }

  return (
    <div role="alert" className="kp-origin kp-cert-bar" data-browser-cert-error="">
      <div className="kp-cert-bar__head">
        <PaneIcon icon={Alert02Icon} size={15} className="kp-cert-bar__icon" />
        <span className="kp-cert-bar__title">{t('cert.title', { origin: label })}</span>
        <code className="kp-cert-bar__code">{certError.error}</code>
      </div>
      <p className="kp-cert-bar__desc">{t('cert.description')}</p>
      <div className="kp-cert-bar__footer">
        <button
          type="button"
          className="kp-cert-bar__toggle"
          aria-expanded={expanded}
          data-browser-cert-details-toggle=""
          onClick={toggleDetails}
        >
          <PaneIcon icon={expanded ? ArrowDown01Icon : ArrowRight01Icon} size={13} />
          <span>{expanded ? t('cert.hideDetails') : t('cert.showDetails')}</span>
        </button>
        {!readOnly && !disabled && (
          <span className="kp-cert-bar__acts">
            {submitting ? (
              <PaneSpinner />
            ) : (
              <>
                <button type="button" className="kp-btn kp-btn--sm" onClick={onRetry}>
                  {t('actions.tryAgain')}
                </button>
                <button
                  type="button"
                  className="kp-btn kp-btn--sm kp-cert-bar__proceed"
                  data-browser-cert-proceed=""
                  onClick={proceed}
                >
                  {t('cert.continueAnyway')}
                </button>
              </>
            )}
          </span>
        )}
      </div>
      {expanded && (
        <dl className="kp-cert-bar__details" data-browser-cert-details="">
          <div className="kp-cert-bar__row">
            <dt>{t('cert.subject')}</dt>
            <dd>{certError.subject || t('cert.unknown')}</dd>
          </div>
          <div className="kp-cert-bar__row">
            <dt>{t('cert.issuer')}</dt>
            <dd>{certError.issuer || t('cert.unknown')}</dd>
          </div>
          <div className="kp-cert-bar__row">
            <dt>{t('cert.validity')}</dt>
            <dd>{validityText}</dd>
          </div>
          <div className="kp-cert-bar__row">
            <dt>{t('cert.fingerprint')}</dt>
            <dd className="kp-cert-bar__mono">{certError.fingerprint}</dd>
          </div>
          <div className="kp-cert-bar__row">
            <dt>{t('cert.errorCode')}</dt>
            <dd className="kp-cert-bar__mono">{certError.error}</dd>
          </div>
        </dl>
      )}
    </div>
  )
}

/**
 * Address-bar warning indicator shown whenever the current origin is loaded under an active
 * session-only certificate exception, with one-click revocation that clears the exception and
 * immediately re-enforces TLS.
 */
export function CertExceptionBadge({
  exception,
  readOnly,
  onRevoke,
}: {
  exception: BrowserCertException
  readOnly: boolean
  onRevoke: () => void
}) {
  const { t } = useTranslation('browser')
  const label = originLabel(exception.origin)

  if (readOnly) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span className="kp-cert-chip" data-readonly="" data-browser-cert-exception="">
              <PaneIcon icon={Alert02Icon} size={12} />
              <span>{t('cert.exceptionBadge')}</span>
            </span>
          }
        />
        <TooltipContent>{t('cert.exceptionTooltipReadOnly', { origin: label })}</TooltipContent>
      </Tooltip>
    )
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className="kp-cert-chip"
            aria-label={t('cert.exceptionRevoke', { origin: label })}
            data-browser-cert-exception=""
            onMouseDown={(event) => {
              // Keep the enclosing address <label> from focusing the input while clicking revoke.
              event.preventDefault()
              event.stopPropagation()
            }}
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              onRevoke()
            }}
          >
            <PaneIcon icon={Alert02Icon} size={12} />
            <span>{t('cert.exceptionBadge')}</span>
            <PaneIcon icon={Cancel01Icon} size={11} className="kp-cert-chip__revoke" />
          </button>
        }
      />
      <TooltipContent>{t('cert.exceptionTooltip', { origin: label })}</TooltipContent>
    </Tooltip>
  )
}
