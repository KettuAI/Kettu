import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  RotateLeft01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  evalGenUiExpr,
  interpolateGenUiText,
  type GenUiButtonNode,
  type GenUiState,
  type GenUiValue,
} from '@shared/genui'
import type { GenUiEntry as Entry } from '@shared/thread'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, host } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { useEntry, useEntryAnimation } from '../use-thread'
import { revealWaiting } from '../entries/helpers'
import { GenUiButtonView, GenUiNodeList, type GenUiRenderContext } from './genui-nodes'

const SAVE_DEBOUNCE_MS = 400

export interface GenUiCardCallbacks {
  onSaveState?: (state: GenUiState) => Promise<void> | void
  onSubmit?: (params: {
    action: string
    label?: string
    summary?: string
    state: GenUiState
  }) => Promise<void> | void
  onDismiss?: () => Promise<void> | void
}

/**
 * Connected thread entry for an inline GenUI card.
 */
export const GenUiEntry = memo(function GenUiEntry({
  sessionId,
  entryId,
}: {
  sessionId: string
  entryId: string
}) {
  const entry = useEntry(sessionId, entryId, 'genui')
  const animation = useEntryAnimation(sessionId, entryId)

  const callbacks = useMemo<GenUiCardCallbacks>(
    () => ({
      onSaveState: (state) => host('genui.saveState', { sessionId, entryId, state }),
      onSubmit: ({ action, label, summary, state }) =>
        host('genui.submit', {
          sessionId,
          entryId,
          action,
          ...(label ? { label } : {}),
          ...(summary ? { summary } : {}),
          state,
        }),
      onDismiss: () => host('genui.dismiss', { sessionId, entryId }),
    }),
    [sessionId, entryId],
  )

  if (!entry) return null
  return <GenUiCardView entry={entry} callbacks={callbacks} className={animation} />
})

/**
 * Pure presentation and interaction shell for a GenUI card (Style A: neutral clean surface,
 * 0.5px hairline border, no left accent stripe, quiet 7px fox-orange breathing dot while waiting).
 */
export const GenUiCardView = memo(function GenUiCardView({
  entry,
  callbacks,
  className,
}: {
  entry: Entry
  callbacks?: GenUiCardCallbacks
  className?: string
}) {
  const { t } = useTranslation('session')
  const cardRef = useRef<HTMLDivElement>(null)
  const [draftState, setDraftState] = useState<GenUiState>(() => ({ ...entry.state }))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastRemoteRef = useRef(JSON.stringify(entry.state))

  // Sync local state when the agent updates the card in place via `render_ui(id, patchState)`.
  const remoteJson = JSON.stringify(entry.state)
  useEffect(() => {
    if (remoteJson !== lastRemoteRef.current) {
      lastRemoteRef.current = remoteJson
      setDraftState({ ...entry.state })
    }
  }, [entry.state, remoteJson])

  useEffect(() => {
    if (entry.status === 'waiting') revealWaiting(cardRef.current)
  }, [entry.status])

  useEffect(() => {
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    }
  }, [])

  const scheduleSave = useCallback(
    (nextState: GenUiState) => {
      if (!callbacks?.onSaveState) return
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null
        void Promise.resolve(callbacks.onSaveState?.(nextState)).catch(() => {
          // Local state remains responsive; transient save errors do not interrupt exploration.
        })
      }, SAVE_DEBOUNCE_MS)
    },
    [callbacks],
  )

  const handleFieldChange = useCallback(
    (key: string, value: GenUiValue) => {
      setError(null)
      setDraftState((prev) => {
        const next = { ...prev, [key]: value }
        scheduleSave(next)
        return next
      })
    },
    [scheduleSave],
  )

  const handleReset = useCallback(() => {
    const base = entry.initialState ?? entry.state
    const next = { ...base }
    setDraftState(next)
    setError(null)
    scheduleSave(next)
  }, [entry.initialState, entry.state, scheduleSave])

  const handleDismiss = useCallback(async () => {
    if (busy || !callbacks?.onDismiss) return
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    setBusy(true)
    setError(null)
    try {
      await callbacks.onDismiss()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }, [busy, callbacks])

  const handleButton = useCallback(
    async (button: GenUiButtonNode) => {
      const behavior = button.behavior ?? 'submit'
      if (behavior === 'reset') {
        handleReset()
        return
      }
      if (behavior === 'copy') {
        const text =
          button.copyExpr !== undefined
            ? String(evalGenUiExpr(button.copyExpr, draftState) ?? '')
            : button.copyText !== undefined
              ? interpolateGenUiText(button.copyText, draftState)
              : JSON.stringify(draftState, null, 2)
        try {
          await navigator.clipboard.writeText(text)
          toast(t('genui.copied'))
        } catch {
          toast(t('genui.copyFailed'))
        }
        return
      }
      if (busy || !callbacks?.onSubmit) return
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
      setBusy(true)
      setError(null)
      try {
        const summarySource = button.summaryTemplate ?? entry.spec.footer?.summaryTemplate
        const summary = summarySource
          ? interpolateGenUiText(summarySource, draftState).trim()
          : undefined
        await callbacks.onSubmit({
          action: button.actionId,
          label: interpolateGenUiText(button.label, draftState),
          ...(summary ? { summary } : {}),
          state: draftState,
        })
      } catch (err) {
        setError(errorMessage(err))
      } finally {
        setBusy(false)
      }
    },
    [busy, callbacks, draftState, entry.spec.footer?.summaryTemplate, handleReset, t],
  )

  const readOnly = entry.status === 'submitted' || entry.status === 'dismissed'

  const ctx = useMemo<GenUiRenderContext>(
    () => ({
      state: draftState,
      readOnly,
      busy,
      onChange: handleFieldChange,
      onButton: (button) => {
        void handleButton(button)
      },
    }),
    [busy, draftState, handleButton, handleFieldChange, readOnly],
  )

  // Compact recessed summary bar for settled (submitted / dismissed) cards.
  if (entry.status === 'submitted' || entry.status === 'dismissed') {
    const isSubmitted = entry.status === 'submitted'
    const summaryText = isSubmitted
      ? (entry.submission?.summary ??
        entry.submission?.label ??
        entry.submission?.action ??
        t('genui.submitted'))
      : t('genui.dismissed')
    return (
      <div
        ref={cardRef}
        className={cn('ks-genui-settled', className)}
        data-entry-id={entry.id}
        data-genui-status={entry.status}
      >
        <button
          type="button"
          className="ks-genui-settled__bar"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <HugeiconsIcon
            icon={isSubmitted ? CheckmarkCircle02Icon : CancelCircleIcon}
            size={15}
            strokeWidth={1.9}
            aria-hidden
            className={isSubmitted ? 'ks-genui-settled__icon--ok' : 'ks-genui-settled__icon--muted'}
          />
          <span className="ks-genui-settled__title">{entry.title}</span>
          <span aria-hidden className="ks-genui-settled__sep">
            ·
          </span>
          <span className="ks-genui-settled__summary">{summaryText}</span>
          <span className="ks-genui-settled__toggle">
            <span>{expanded ? t('genui.collapse') : t('genui.expand')}</span>
            <HugeiconsIcon
              icon={expanded ? ArrowDown01Icon : ArrowRight01Icon}
              size={12}
              strokeWidth={1.9}
              aria-hidden
            />
          </span>
        </button>
        {expanded && (
          <div className="ks-genui-settled__detail">
            <div className="ks-genui-stack">
              <GenUiNodeList nodes={entry.spec.body} ctx={ctx} />
            </div>
          </div>
        )}
      </div>
    )
  }

  const footerActions = entry.spec.footer?.actions ?? []
  const footerSummary = entry.spec.footer?.summaryTemplate
    ? interpolateGenUiText(entry.spec.footer.summaryTemplate, draftState)
    : null
  const isWaiting = entry.status === 'waiting'
  const showFooter = footerActions.length > 0 || Boolean(footerSummary) || isWaiting

  // Detect whether draft state diverges from initialState so Reset button only appears when useful.
  const canReset =
    entry.initialState !== undefined &&
    JSON.stringify(draftState) !== JSON.stringify(entry.initialState)

  return (
    <section
      ref={cardRef}
      className={cn('ks-genui', className)}
      data-entry-id={entry.id}
      data-genui-status={entry.status}
      aria-label={entry.title}
    >
      <header className="ks-genui__header">
        <div className="ks-genui__title-group">
          <div className="ks-genui__title-row">
            <h3 className="ks-genui__title">{entry.title}</h3>
          </div>
          {entry.spec.subtitle && (
            <p className="ks-genui__subtitle">
              {interpolateGenUiText(entry.spec.subtitle, draftState)}
            </p>
          )}
        </div>
        <div className="ks-genui__header-right">
          {isWaiting && (
            <span className="ks-genui__wait">
              <span className="ks-genui__wait-dot" aria-hidden />
              <span>{t('genui.waiting')}</span>
            </span>
          )}
          {canReset && (
            <div className="ks-genui__tools">
              <button
                type="button"
                className="ks-genui__icon-btn"
                title={t('genui.reset')}
                aria-label={t('genui.reset')}
                disabled={busy}
                onClick={handleReset}
              >
                <HugeiconsIcon icon={RotateLeft01Icon} size={14} strokeWidth={1.9} aria-hidden />
              </button>
            </div>
          )}
        </div>
      </header>

      <div className="ks-genui__body">
        <GenUiNodeList nodes={entry.spec.body} ctx={ctx} />
      </div>

      {error && (
        <div className="ks-genui__error" role="alert">
          {error}
        </div>
      )}

      {showFooter && (
        <footer className="ks-genui__footer">
          <div className="ks-genui__footer-left">
            {isWaiting ? (
              <button
                type="button"
                className="ks-genui-btn ks-genui-btn--ghost ui-prc__btn--deny"
                disabled={busy}
                onClick={() => void handleDismiss()}
              >
                {t('genui.dismiss')}
              </button>
            ) : (
              footerSummary && <span className="ks-genui__footer-summary">{footerSummary}</span>
            )}
          </div>
          {(footerActions.length > 0 || (isWaiting && footerSummary)) && (
            <div className="ks-genui__footer-actions">
              {isWaiting && footerSummary && (
                <span className="ks-genui__footer-summary">{footerSummary}</span>
              )}
              {footerActions.map((btn, idx) => (
                <GenUiButtonView
                  key={btn.id ?? `${btn.actionId}-${idx}`}
                  button={btn}
                  ctx={ctx}
                  isPrimaryEnter={isWaiting && idx === footerActions.length - 1}
                />
              ))}
            </div>
          )}
        </footer>
      )}
    </section>
  )
})
