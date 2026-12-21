import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  acceptBrowserFindRequest,
  applyBrowserFindResult,
  browserFindRequestOptions,
  createBrowserFindTracker,
  discardBrowserFindRequest,
  EMPTY_BROWSER_FIND_SUMMARY,
  invalidateBrowserFindTracker,
  type BrowserFindSummary,
} from '@shared/browser'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { isMac } from '@renderer/lib/platform'

/**
 * Compact floating-style find bar placed just above the native WebContentsView so it matches the
 * unified find-bar language while never being occluded by Electron's native browser layer.
 */
export function BrowserFindBar({
  sessionId,
  tabId,
  openSeq,
  onHeightChange,
  onClose,
}: {
  sessionId: string
  tabId: string | null
  openSeq: number
  onHeightChange?: (height: number) => void
  onClose: () => void
}) {
  const { t } = useTranslation('browser')
  const wrapRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const tracker = useRef(createBrowserFindTracker())
  const searchSeq = useRef(0)
  const [query, setQuery] = useState('')
  const [matchCase, setMatchCase] = useState(false)
  const [summary, setSummary] = useState<BrowserFindSummary>(EMPTY_BROWSER_FIND_SUMMARY)

  const focusInput = useCallback(() => {
    const input = inputRef.current
    if (!input) return
    input.focus()
    input.select()
  }, [])

  // Report rendered bar height so the upper split panel reserves space above the native view.
  useLayoutEffect(() => {
    const element = wrapRef.current
    if (!element || !onHeightChange) return
    const measure = () => {
      onHeightChange(Math.ceil(element.getBoundingClientRect().height))
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => {
      observer.disconnect()
    }
  }, [onHeightChange])

  // Focus and select existing query whenever Mod+F or the toolbar button opens/refocuses the bar.
  useEffect(() => {
    focusInput()
  }, [openSeq, focusInput])

  // Subscribe to Electron's found-in-page updates and main-initiated close (e.g. Escape in page).
  useEffect(() => {
    return window.kettu.browser.onFindResult((result) => {
      if (result.sessionId !== sessionId) return
      if (tabId && result.tabId !== tabId) return
      const applied = applyBrowserFindResult(tracker.current, result)
      if (!applied) return
      setSummary(applied.summary)
      if (applied.closed) onClose()
    })
  }, [sessionId, tabId, onClose])

  const acceptRequestId = useCallback((requestId: number) => {
    const next = acceptBrowserFindRequest(tracker.current, requestId)
    if (next) setSummary(next)
  }, [])

  // Run fresh in-page find whenever query or case sensitivity changes.
  useEffect(() => {
    let live = true
    const seq = ++searchSeq.current
    invalidateBrowserFindTracker(tracker.current)
    if (query.length === 0) {
      void window.kettu.browser.stopFind(sessionId).catch(() => {})
      return
    }
    void window.kettu.browser
      .find(sessionId, query, browserFindRequestOptions('start', { matchCase }))
      .then((requestId) => {
        if (!live || seq !== searchSeq.current) {
          discardBrowserFindRequest(tracker.current, requestId)
          return
        }
        acceptRequestId(requestId)
      })
      .catch(() => {
        if (live && seq === searchSeq.current) setSummary({ active: 0, total: 0, settled: true })
      })
    return () => {
      live = false
    }
  }, [sessionId, tabId, query, matchCase, acceptRequestId])

  // Clear page highlights when unmounting.
  useEffect(
    () => () => {
      invalidateBrowserFindTracker(tracker.current, true)
      void window.kettu.browser.stopFind(sessionId).catch(() => {})
    },
    [sessionId],
  )

  const step = (forward: boolean): void => {
    if (query.length === 0) return
    const seq = ++searchSeq.current
    void window.kettu.browser
      .find(sessionId, query, browserFindRequestOptions('step', { forward, matchCase }))
      .then((requestId) => {
        if (seq !== searchSeq.current) {
          discardBrowserFindRequest(tracker.current, requestId)
          return
        }
        if (requestId > 0) acceptRequestId(requestId)
      })
      .catch(() => {})
  }

  const close = (): void => {
    searchSeq.current += 1
    invalidateBrowserFindTracker(tracker.current, true)
    void window.kettu.browser.stopFind(sessionId).catch(() => {})
    onClose()
    requestAnimationFrame(() => {
      void window.kettu.browser.focusPage(sessionId).catch(() => {})
    })
  }

  const countLabel =
    query.length === 0
      ? ''
      : summary.total > 0
        ? `${summary.active} / ${summary.total}`
        : summary.settled
          ? t('find.noResults')
          : ''

  return (
    <div ref={wrapRef} className="kp-bfind-wrap" data-browser-find-bar="">
      <div
        className="kp-tsearch kp-bfind"
        role="search"
        aria-label={t('find.label')}
        onPointerDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            close()
            return
          }
          if (event.key === 'F3') {
            event.preventDefault()
            event.stopPropagation()
            step(!event.shiftKey)
            return
          }
          if (
            isMac &&
            event.metaKey &&
            !event.ctrlKey &&
            !event.altKey &&
            event.key.toLowerCase() === 'g'
          ) {
            event.preventDefault()
            event.stopPropagation()
            step(!event.shiftKey)
          }
        }}
      >
        <span className="kp-tsearch__icon" aria-hidden>
          <PaneIcon icon={Search01Icon} size={13} />
        </span>
        <input
          ref={inputRef}
          type="text"
          value={query}
          placeholder={t('find.placeholder')}
          aria-label={t('find.placeholder')}
          spellCheck={false}
          autoComplete="off"
          className="kp-tsearch__input"
          onChange={(event) => {
            const next = event.target.value
            invalidateBrowserFindTracker(tracker.current)
            setQuery(next)
            setSummary(EMPTY_BROWSER_FIND_SUMMARY)
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter') {
              event.preventDefault()
              step(!event.shiftKey)
            }
          }}
        />
        {countLabel && (
          <span
            role="status"
            className="kp-tsearch__count tabular"
            data-empty={(summary.settled && summary.total === 0) || undefined}
          >
            {countLabel}
          </span>
        )}
        <div className="kp-tsearch__toggles">
          <button
            type="button"
            className="kp-tsearch__toggle"
            aria-pressed={matchCase}
            aria-label={t('find.matchCase')}
            title={t('find.matchCase')}
            onClick={() => {
              invalidateBrowserFindTracker(tracker.current)
              setMatchCase((value) => !value)
              setSummary(EMPTY_BROWSER_FIND_SUMMARY)
            }}
          >
            Aa
          </button>
        </div>
        <span className="kp-tsearch__sep" aria-hidden />
        <div className="kp-tsearch__nav">
          <button
            type="button"
            className="kp-tsearch__btn"
            disabled={query.length === 0 || summary.total === 0}
            aria-label={t('find.previous')}
            title={t('find.previous')}
            onClick={() => step(false)}
          >
            <PaneIcon icon={ArrowUp01Icon} size={13} />
          </button>
          <button
            type="button"
            className="kp-tsearch__btn"
            disabled={query.length === 0 || summary.total === 0}
            aria-label={t('find.next')}
            title={t('find.next')}
            onClick={() => step(true)}
          >
            <PaneIcon icon={ArrowDown01Icon} size={13} />
          </button>
          <button
            type="button"
            className="kp-tsearch__btn"
            aria-label={t('find.close')}
            title={t('find.close')}
            onClick={close}
          >
            <PaneIcon icon={Cancel01Icon} size={13} />
          </button>
        </div>
      </div>
    </div>
  )
}
