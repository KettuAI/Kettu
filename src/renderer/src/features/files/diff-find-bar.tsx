// Floating find-in-file bar for Git diff tabs (Mod+F), reusing the Markdown preview find bar's
// visual styling and search-fold semantics while highlighting hits across both sides of a diff.

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  clampMarkdownMatchIndex,
  extractSingleLinePrefill,
  stepMarkdownMatch,
} from '@shared/markdown-find'
import { onAppEvent } from '@renderer/app/events'
import { IconAction } from '@renderer/components/copy-action'
import { isMac } from '@renderer/lib/platform'
import './markdown-reader.css'

export interface DiffFindBarState {
  open: boolean
  query: string
  activeIndex: number
}

export function DiffFindBar({
  targetKey,
  total,
  capped,
  activeIndex,
  onQueryChange,
  onActiveIndexChange,
  onStepMatch,
  onClose,
  viewportRef,
}: {
  targetKey: string
  total: number
  capped: boolean
  activeIndex: number
  onQueryChange: (query: string) => void
  onActiveIndexChange: (index: number) => void
  onStepMatch: (index: number) => void
  onClose: () => void
  viewportRef: RefObject<HTMLElement | null>
}) {
  const { t } = useTranslation('files')
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const openRef = useRef(false)
  const queryRef = useRef('')

  const focusInput = useCallback(() => {
    const input = inputRef.current
    if (!input) return
    input.focus()
    input.select()
  }, [])

  const close = useCallback(() => {
    openRef.current = false
    queryRef.current = ''
    setOpen(false)
    setQuery('')
    onQueryChange('')
    onActiveIndexChange(-1)
    onClose()
    const viewport = viewportRef.current
    const prior = previousFocusRef.current
    previousFocusRef.current = null
    if (prior?.isConnected && viewport?.contains(prior)) {
      prior.focus({ preventScroll: true })
    } else {
      viewport?.focus({ preventScroll: true })
    }
  }, [onActiveIndexChange, onClose, onQueryChange, viewportRef])

  // Open or refocus when Mod+F targets this diff tab.
  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind !== 'find-in-diff' || event.target !== targetKey) return
        const wasOpen = openRef.current
        if (!wasOpen) {
          const active = document.activeElement
          previousFocusRef.current = active instanceof HTMLElement ? active : null
        }
        let nextQuery = queryRef.current
        const viewport = viewportRef.current
        const selection = window.getSelection()
        if (
          viewport &&
          selection &&
          !selection.isCollapsed &&
          viewport.contains(selection.anchorNode)
        ) {
          const prefill = extractSingleLinePrefill(selection.toString())
          if (prefill !== null) nextQuery = prefill
        }
        const changed = nextQuery !== queryRef.current
        queryRef.current = nextQuery
        openRef.current = true
        setQuery(nextQuery)
        setOpen(true)
        if (!wasOpen || changed) {
          onQueryChange(nextQuery)
        }
        requestAnimationFrame(focusInput)
      }),
    [focusInput, onQueryChange, targetKey, viewportRef],
  )

  // Keep active index clamped whenever total changes.
  useEffect(() => {
    if (!open) return
    const next = clampMarkdownMatchIndex(activeIndex, total)
    if (next !== activeIndex) onActiveIndexChange(next)
  }, [open, activeIndex, total, onActiveIndexChange])

  const step = useCallback(
    (direction: 1 | -1) => {
      if (total <= 0) return
      const next = stepMarkdownMatch(activeIndex, total, direction)
      if (next < 0) return
      onActiveIndexChange(next)
      onStepMatch(next)
    },
    [activeIndex, onActiveIndexChange, onStepMatch, total],
  )

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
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
      step(event.shiftKey ? -1 : 1)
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
      step(event.shiftKey ? -1 : 1)
    }
  }

  if (!open) return null

  const count =
    query.length === 0
      ? ''
      : total === 0
        ? '0 / 0'
        : `${Math.max(0, activeIndex) + 1} / ${total}${capped ? '+' : ''}`

  return (
    <div
      role="search"
      aria-label={t('reader.find.label')}
      className="km-find"
      data-diff-find-bar=""
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={onKeyDown}
    >
      <div className="km-find__bar">
        <HugeiconsIcon
          icon={Search01Icon}
          strokeWidth={1.9}
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <input
          ref={inputRef}
          type="text"
          value={query}
          placeholder={t('reader.find.placeholder')}
          aria-label={t('reader.find.placeholder')}
          spellCheck={false}
          autoComplete="off"
          className="km-find__input"
          onChange={(event) => {
            const next = event.target.value
            queryRef.current = next
            setQuery(next)
            onQueryChange(next)
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter') {
              event.preventDefault()
              step(event.shiftKey ? -1 : 1)
            }
          }}
        />
        <span
          role="status"
          className="km-find__count"
          data-state={query.length > 0 && total === 0 ? 'none' : undefined}
        >
          {count}
        </span>
        <IconAction
          label={t('reader.find.previous')}
          disabled={total === 0}
          onClick={() => step(-1)}
        >
          <HugeiconsIcon icon={ArrowUp01Icon} strokeWidth={1.9} aria-hidden />
        </IconAction>
        <IconAction label={t('reader.find.next')} disabled={total === 0} onClick={() => step(1)}>
          <HugeiconsIcon icon={ArrowDown01Icon} strokeWidth={1.9} aria-hidden />
        </IconAction>
        <IconAction label={t('reader.find.close')} onClick={close}>
          <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.9} aria-hidden />
        </IconAction>
      </div>
    </div>
  )
}
