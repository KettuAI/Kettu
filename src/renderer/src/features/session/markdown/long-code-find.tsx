import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { findInCode, matchAfter, MAX_FOUND, type CodeMatch } from '@shared/long-code'
import { extractSingleLinePrefill, stepMarkdownMatch } from '@shared/markdown-find'
import { runSliced } from '@shared/time-slices'
import { onAppEvent } from '@renderer/app/events'
import { IconAction } from '@renderer/components/copy-action'

/** How long the query rests before the text is searched. */
const REST_MS = 80

interface Found {
  matches: readonly CodeMatch[]
  capped: boolean
  active: number
}

/** The find row of a long text, opened by a `find-in-code` event that names it. */
export function LongCodeFind({
  id,
  code,
  view,
  from,
  onFound,
}: {
  id: string
  code: string
  view: RefObject<HTMLDivElement | null>
  /** The place in the text at the top of the view, which a new query looks on from. */
  from: () => number
  /** Takes the matches to mark, null for none, and whether to bring the active one into view. */
  onFound: (matches: readonly CodeMatch[] | null, active: number, reveal: boolean) => void
}) {
  const { t } = useTranslation('session')
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<Found | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const fromNow = useRef(from)
  useEffect(() => {
    fromNow.current = from
  }, [from])

  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind !== 'find-in-code' || event.target !== id) return
        const selection = window.getSelection()
        const picked =
          selection && view.current?.contains(selection.anchorNode)
            ? extractSingleLinePrefill(selection.toString())
            : null
        if (picked !== null) setQuery(picked)
        setOpen(true)
        requestAnimationFrame(() => {
          input.current?.focus()
          input.current?.select()
        })
      }),
    [id, view],
  )

  useEffect(() => {
    if (!open) return
    let stop: (() => void) | undefined
    const timer = setTimeout(() => {
      stop = runSliced(findInCode(code, query), (all) => {
        const matches = all.length > MAX_FOUND ? all.slice(0, MAX_FOUND) : all
        const active = matchAfter(matches, fromNow.current())
        setFound({ matches, capped: all.length > MAX_FOUND, active })
        onFound(matches, active, true)
      })
    }, REST_MS)
    return () => {
      clearTimeout(timer)
      stop?.()
    }
  }, [open, code, query, onFound])

  const step = useCallback(
    (direction: 1 | -1) => {
      if (!found || found.matches.length === 0) return
      const active = stepMarkdownMatch(found.active, found.matches.length, direction)
      setFound({ ...found, active })
      onFound(found.matches, active, true)
    },
    [found, onFound],
  )

  const close = (): void => {
    setOpen(false)
    setFound(null)
    onFound(null, -1, false)
    view.current?.focus({ preventScroll: true })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') close()
    else if (event.key === 'Enter' && event.target === input.current) step(event.shiftKey ? -1 : 1)
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  if (!open) return null
  const total = found?.matches.length ?? 0
  const none = query !== '' && found !== null && total === 0
  return (
    <div
      role="search"
      aria-label={t('block.find.label')}
      className="long-code__find"
      onKeyDown={onKeyDown}
    >
      <HugeiconsIcon icon={Search01Icon} strokeWidth={1.9} aria-hidden />
      <input
        ref={input}
        type="text"
        value={query}
        placeholder={t('block.find.placeholder')}
        aria-label={t('block.find.placeholder')}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => setQuery(event.target.value)}
      />
      <span role="status" className="long-code__count" data-none={none || undefined}>
        {query === '' || !found
          ? ''
          : total === 0
            ? '0 / 0'
            : `${found.active + 1} / ${total}${found.capped ? '+' : ''}`}
      </span>
      <IconAction label={t('block.find.previous')} disabled={total === 0} onClick={() => step(-1)}>
        <HugeiconsIcon icon={ArrowUp01Icon} strokeWidth={1.9} aria-hidden />
      </IconAction>
      <IconAction label={t('block.find.next')} disabled={total === 0} onClick={() => step(1)}>
        <HugeiconsIcon icon={ArrowDown01Icon} strokeWidth={1.9} aria-hidden />
      </IconAction>
      <IconAction label={t('block.find.close')} onClick={close}>
        <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.9} aria-hidden />
      </IconAction>
    </div>
  )
}
