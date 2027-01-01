import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import {
  AlertCircleIcon,
  Cancel01Icon,
  CodeSquareIcon,
  Delete02Icon,
  LinkSquare02Icon,
  SparklesIcon,
  Tick01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isDraftBrowserSession, type BrowserConsoleError } from '@shared/browser'
import { emitAppEvent } from '@renderer/app/events'
import { toast } from '@renderer/components/ui/toast'
import { currentComposerTarget } from '@renderer/features/files/mention-lines'
import { PaneIcon, PanelButton } from '@renderer/features/shell/panel-button'
import { useBrowserStore } from '@renderer/stores/browser'
import { useSessionsStore } from '@renderer/stores/sessions'
import { composeInSession } from '@renderer/stores/tab-session'
import { useThreadsStore } from '@renderer/stores/threads'
import { consoleErrorLocation, formatConsoleErrorForAgent } from './devtools-format'

const EMPTY_ERRORS: readonly BrowserConsoleError[] = []

/**
 * Docked DevTools container rendered below the built-in browser page view: provides the header
 * controls (pop out to standalone window, close, console error drawer toggle), an optional compact
 * Console Errors strip with one-click "Send to Agent", and the native Chromium DevTools host slot.
 */
export function BrowserDevToolsDock({
  sessionId,
  tabId,
  pageUrl,
  pageTitle,
  still,
  bodyRef,
  reportBounds,
  onLayoutChange,
  onChromeHeightChange,
  onPopOut,
  onClose,
}: {
  sessionId: string
  tabId: string | null
  pageUrl: string | null
  pageTitle: string | null
  still?: string
  bodyRef: RefObject<HTMLDivElement | null>
  reportBounds: () => void
  onLayoutChange: () => void
  onChromeHeightChange?: (height: number) => void
  onPopOut: () => void
  onClose: () => void
}) {
  const { t } = useTranslation('browser')
  const headerRef = useRef<HTMLDivElement>(null)
  const errorsRef = useRef<HTMLDivElement>(null)
  const errorState = useBrowserStore((s) => s.consoleErrors[sessionId])
  const errors =
    errorState && (!tabId || errorState.tabId === tabId) ? errorState.items : EMPTY_ERRORS
  const [errorsExpanded, setErrorsExpanded] = useState(true)
  const [sentId, setSentId] = useState<string | null>(null)
  const sentTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const showErrorList = errors.length > 0 && errorsExpanded

  // Hydrate captured console errors for the selected tab when the dock mounts or tab switches.
  useEffect(() => {
    let live = true
    void window.kettu.browser
      .consoleErrors(sessionId)
      .then((items) => {
        if (!live) return
        useBrowserStore.getState().setConsoleErrors(sessionId, tabId, items)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [sessionId, tabId])

  useEffect(
    () => () => {
      if (sentTimer.current) clearTimeout(sentTimer.current)
    },
    [],
  )

  useLayoutEffect(() => {
    reportBounds()
    onLayoutChange()
  })

  useLayoutEffect(() => {
    const element = bodyRef.current
    const header = headerRef.current
    const errorList = errorsRef.current
    if (!element) return
    const syncChrome = () => {
      if (!onChromeHeightChange) return
      const headerHeight = headerRef.current?.getBoundingClientRect().height ?? 0
      const errorsHeight = errorsRef.current?.getBoundingClientRect().height ?? 0
      onChromeHeightChange(Math.ceil(headerHeight + errorsHeight))
    }
    const observer = new ResizeObserver(() => {
      syncChrome()
      reportBounds()
      onLayoutChange()
    })
    observer.observe(element)
    if (header) observer.observe(header)
    if (errorList) observer.observe(errorList)
    window.addEventListener('resize', reportBounds)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', reportBounds)
    }
  }, [reportBounds, onLayoutChange, onChromeHeightChange, bodyRef, showErrorList, errors.length])

  // Clear docked DevTools bounds in main when the dock unmounts.
  useEffect(
    () => () => {
      void window.kettu.browser.setDevToolsBounds(sessionId, null).catch(() => {})
    },
    [sessionId],
  )

  const sendErrorToAgent = useCallback(
    (entry: BrowserConsoleError) => {
      const text = formatConsoleErrorForAgent(entry, { url: pageUrl, title: pageTitle })
      if (isDraftBrowserSession(sessionId)) {
        const target = currentComposerTarget(sessionId)
        if (!target) {
          toast(t('devtools.noActiveSession'), undefined, { tone: 'warning' })
          return
        }
        emitAppEvent({
          kind: 'insert-into-composer',
          sessionId: null,
          paneId: target.paneId,
          text,
        })
        emitAppEvent({ kind: 'focus-composer', paneId: target.paneId })
      } else {
        const session = useSessionsStore.getState().byId[sessionId]
        const threadSession = useThreadsStore.getState().replicas[sessionId]?.state?.session
        const origin = threadSession?.origin ?? session?.origin
        if (!session || session.archivedAt !== null || origin === 'subagent') {
          toast(t('devtools.noActiveSession'), undefined, { tone: 'warning' })
          return
        }
        if (!composeInSession({ kind: 'text', text })) {
          emitAppEvent({ kind: 'insert-into-composer', sessionId, text })
          emitAppEvent({ kind: 'focus-composer', sessionId })
        }
      }
      setSentId(entry.id)
      if (sentTimer.current) clearTimeout(sentTimer.current)
      sentTimer.current = setTimeout(() => setSentId(null), 1_600)
    },
    [sessionId, pageUrl, pageTitle, t],
  )

  const clearErrors = useCallback(() => {
    void window.kettu.browser.clearConsoleErrors(sessionId).catch(() => {})
  }, [sessionId])

  // Newest error first so freshly triggered runtime exceptions appear immediately at the top.
  const orderedErrors = showErrorList ? [...errors].reverse() : EMPTY_ERRORS

  return (
    <section className="kp-devtools" aria-label={t('devtools.title')} data-browser-devtools-dock="">
      <div ref={headerRef} className="kp-devtools__header">
        <div className="kp-devtools__title">
          <PaneIcon icon={CodeSquareIcon} size={14} className="kp-devtools__icon" />
          <span>{t('devtools.title')}</span>
          {errors.length > 0 && (
            <button
              type="button"
              className="kp-devtools__errors-toggle app-region-no-drag"
              aria-expanded={errorsExpanded}
              aria-label={errorsExpanded ? t('devtools.hideErrors') : t('devtools.showErrors')}
              onClick={() => setErrorsExpanded((open) => !open)}
            >
              <PaneIcon icon={AlertCircleIcon} size={12} />
              <span className="tabular">{t('devtools.errorsCount', { count: errors.length })}</span>
            </button>
          )}
        </div>
        <div className="kp-devtools__actions">
          {errors.length > 0 && (
            <PanelButton size="icon-xs" label={t('devtools.clearErrors')} onClick={clearErrors}>
              <PaneIcon icon={Delete02Icon} size={13} />
            </PanelButton>
          )}
          <PanelButton size="icon-xs" label={t('devtools.popOut')} onClick={onPopOut}>
            <PaneIcon icon={LinkSquare02Icon} size={13} />
          </PanelButton>
          <PanelButton size="icon-xs" label={t('devtools.close')} onClick={onClose}>
            <PaneIcon icon={Cancel01Icon} size={13} />
          </PanelButton>
        </div>
      </div>
      {showErrorList && (
        <div
          ref={errorsRef}
          className="kp-devtools__errors"
          role="list"
          data-browser-console-errors=""
        >
          {orderedErrors.map((entry) => {
            const loc = consoleErrorLocation(entry)
            const sent = sentId === entry.id
            return (
              <div key={entry.id} role="listitem" className="kp-devtools__error-row">
                <PaneIcon icon={AlertCircleIcon} size={13} className="kp-devtools__error-icon" />
                <div className="kp-devtools__error-main">
                  <span className="kp-devtools__error-text" title={entry.text}>
                    {entry.text}
                  </span>
                  {entry.count > 1 && (
                    <span className="kp-devtools__error-count tabular">×{entry.count}</span>
                  )}
                  {loc && (
                    <span className="kp-devtools__error-loc" title={entry.url || loc}>
                      {loc}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="kp-devtools__send app-region-no-drag"
                  data-sent={sent || undefined}
                  onClick={() => sendErrorToAgent(entry)}
                >
                  <PaneIcon icon={sent ? Tick01Icon : SparklesIcon} size={12} />
                  <span>{sent ? t('devtools.sentToAgent') : t('devtools.sendToAgent')}</span>
                </button>
              </div>
            )
          })}
        </div>
      )}
      <div ref={bodyRef} className="kp-devtools__body">
        {still && <img src={still} alt="" aria-hidden className="kp-view__still" />}
      </div>
    </section>
  )
}
