import { useEffect, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { isMac } from '@renderer/lib/platform'
import { onColorsChange } from '@renderer/stores/themes'
import { TerminalSearchController, type SearchSummary } from './terminal-search'
import type { Instance } from './xterm-registry'

const EMPTY_SUMMARY: SearchSummary = { total: 0, current: 0, invalidRegex: false }

/**
 * Compact floating find bar anchored at the top-right corner of the terminal viewport.
 * Highlights matches directly on the terminal surface via xterm.js decorations.
 */
export function TerminalSearchBar({
  instance,
  initialQuery,
  openSeq,
  onClose,
}: {
  instance: Instance
  initialQuery: string
  openSeq: number
  onClose: () => void
}) {
  const { t } = useTranslation('terminal')
  const inputRef = useRef<HTMLInputElement>(null)
  const controllerRef = useRef<TerminalSearchController | null>(null)
  const [query, setQuery] = useState(initialQuery)
  const [lastOpenSeq, setLastOpenSeq] = useState(openSeq)
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [regex, setRegex] = useState(false)
  const [summary, setSummary] = useState<SearchSummary>(EMPTY_SUMMARY)

  // Adopt a newly selected snippet when Mod+F is pressed while the bar is already open.
  if (openSeq !== lastOpenSeq) {
    setLastOpenSeq(openSeq)
    if (initialQuery) setQuery(initialQuery)
  }

  useEffect(() => {
    const ctrl = new TerminalSearchController(instance.term)
    controllerRef.current = ctrl
    const offColors = onColorsChange(() => ctrl.refreshTheme())
    return () => {
      offColors()
      ctrl.clear()
      controllerRef.current = null
    }
  }, [instance])

  useEffect(() => {
    const input = inputRef.current
    if (!input) return
    input.focus()
    input.select()
  }, [openSeq])

  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl) return
    const frame = requestAnimationFrame(() => {
      setSummary(ctrl.search(query, { caseSensitive, regex }))
    })
    // Re-evaluate highlights when new output arrives or the terminal reflows while open.
    let timer: ReturnType<typeof setTimeout> | undefined
    const scheduleRefresh = (delay: number) => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        const current = controllerRef.current
        if (!current) return
        setSummary(current.search(query, { caseSensitive, regex }, { preserveCurrent: true }))
      }, delay)
    }
    const onWrite =
      query.length > 0 ? instance.term.onWriteParsed(() => scheduleRefresh(200)) : null
    const onResize = query.length > 0 ? instance.term.onResize(() => scheduleRefresh(120)) : null
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
      onWrite?.dispose()
      onResize?.dispose()
    }
  }, [instance, query, caseSensitive, regex])

  const step = (delta: 1 | -1) => {
    const ctrl = controllerRef.current
    if (!ctrl) return
    setSummary(ctrl.step(delta))
  }

  const close = () => {
    controllerRef.current?.clear()
    onClose()
    requestAnimationFrame(() => instance.term.focus())
  }

  const countLabel = !query
    ? ''
    : summary.invalidRegex
      ? t('search.invalidRegex')
      : summary.total === 0
        ? t('search.noResults')
        : `${summary.current} / ${summary.total}`

  return (
    <div
      className="kp-tsearch"
      role="search"
      aria-label={t('search.label')}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          close()
          return
        }
        if (e.key === 'F3') {
          e.preventDefault()
          e.stopPropagation()
          step(e.shiftKey ? -1 : 1)
          return
        }
        if (isMac && e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'g') {
          e.preventDefault()
          e.stopPropagation()
          step(e.shiftKey ? -1 : 1)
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
        placeholder={t('search.placeholder')}
        aria-label={t('search.placeholder')}
        className="kp-tsearch__input"
        data-invalid={summary.invalidRegex || undefined}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          if (e.key === 'Enter') {
            e.preventDefault()
            step(e.shiftKey ? -1 : 1)
          }
        }}
      />
      {countLabel && (
        <span
          className="kp-tsearch__count tabular"
          data-empty={(summary.total === 0 && !summary.invalidRegex) || undefined}
          data-invalid={summary.invalidRegex || undefined}
        >
          {countLabel}
        </span>
      )}
      <div className="kp-tsearch__toggles">
        <button
          type="button"
          className="kp-tsearch__toggle"
          aria-pressed={caseSensitive}
          aria-label={t('search.matchCase')}
          title={t('search.matchCase')}
          onClick={() => setCaseSensitive((v) => !v)}
        >
          Aa
        </button>
        <button
          type="button"
          className="kp-tsearch__toggle"
          aria-pressed={regex}
          aria-label={t('search.regex')}
          title={t('search.regex')}
          onClick={() => setRegex((v) => !v)}
        >
          .*
        </button>
      </div>
      <span className="kp-tsearch__sep" aria-hidden />
      <div className="kp-tsearch__nav">
        <button
          type="button"
          className="kp-tsearch__btn"
          disabled={summary.total === 0}
          aria-label={t('search.previous')}
          title={t('search.previous')}
          onClick={() => step(-1)}
        >
          <PaneIcon icon={ArrowUp01Icon} size={13} />
        </button>
        <button
          type="button"
          className="kp-tsearch__btn"
          disabled={summary.total === 0}
          aria-label={t('search.next')}
          title={t('search.next')}
          onClick={() => step(1)}
        >
          <PaneIcon icon={ArrowDown01Icon} size={13} />
        </button>
        <button
          type="button"
          className="kp-tsearch__btn"
          aria-label={t('search.close')}
          title={t('search.close')}
          onClick={close}
        >
          <PaneIcon icon={Cancel01Icon} size={13} />
        </button>
      </div>
    </div>
  )
}
