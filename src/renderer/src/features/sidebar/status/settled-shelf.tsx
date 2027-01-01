import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown01Icon, InboxCheckIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Glyph } from '@renderer/features/shell/glyph'
import { isOutOfReach } from '@renderer/lib/covered'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'
import { moveRowFocus } from '../sidebar-group-actions'
import { retainShelfSelection } from '../shown-rows'
import { useOwnSidebarGlide } from '../sidebar-glide'
import { quietStatusPreview } from './preview-intent'
import { itemHolds } from './status-model'
import { useStatusDropZone } from './status-drag-drop'
import { setSettledShelfOpen, useStatusGrouping } from './status-prefs'
import { StatusSectionList } from './status-sessions'
import { useShownId, useStatusScope, useStatusSections } from './use-status-model'

// Where the open shelf was scrolled when it folded, for this window only.
let foldedAt: { id: string; offset: number; shownId: string | null } | null = null

const ROWS = '[data-session-id], [data-task-id]'

function rowIdOf(row: Element): string | null {
  return row.getAttribute('data-session-id') ?? row.getAttribute('data-task-id')
}

/** The first row at least partly in view in the shelf, and how far its top is from the shelf's. */
function firstShownRow(body: HTMLElement): { id: string; offset: number } | null {
  const top = body.getBoundingClientRect().top
  for (const row of body.querySelectorAll<HTMLElement>(ROWS)) {
    const rect = row.getBoundingClientRect()
    const id = rowIdOf(row)
    if (id && rect.height > 0 && rect.bottom > top) return { id, offset: rect.top - top }
  }
  return null
}

function rowIn(body: HTMLElement, id: string): HTMLElement | null {
  for (const row of body.querySelectorAll<HTMLElement>(ROWS)) if (rowIdOf(row) === id) return row
  return null
}

function scrollShelfBy(body: HTMLElement, by: number): void {
  body.scrollTop += by
}

// Past the row's edge, so its focus ring shows whole too: the shelf's --shelf-ring-room.
const RING_ROOM = 3

/** The shelf's first row the keyboard can reach: a session, a task or Show more. */
function firstKeyRow(body: HTMLElement): HTMLElement | null {
  for (const row of body.querySelectorAll<HTMLElement>('[data-sidebar-row]')) {
    if (!isOutOfReach(row)) return row
  }
  return null
}

/** Scrolls only the shelf, never the page, so `row` is in view. */
function scrollShelfTo(body: HTMLElement, row: HTMLElement, room = 0): void {
  const box = body.getBoundingClientRect()
  const rect = row.getBoundingClientRect()
  if (rect.top - room < box.top) scrollShelfBy(body, rect.top - room - box.top)
  else if (rect.bottom + room > box.bottom) scrollShelfBy(body, rect.bottom + room - box.bottom)
}

/**
 * The one Settled shelf at the sidebar's foot, under every project's list. Folded, it still shows
 * the settled session in front, so the row of what is open never disappears.
 */
export function SettledShelf({ variant }: { variant: 'classic' | 'activity' }) {
  const style = useSettingsStore((s) => s.settings.appearance.sidebarStyle)
  const byStatus = useStatusGrouping()
  // Only under the list it belongs to, and not while the Activity view stands in for that list.
  const listed = useViewStore((s) => s.sidebarView !== 'activity')
  return byStatus && listed && style === variant ? <SettledShelfBody /> : null
}

function SettledShelfBody() {
  const { t } = useTranslation('sidebar')
  const sections = useStatusSections()
  const { showHost } = useStatusScope()
  const open = useViewStore((s) => s.settledShelfOpen)
  const shownId = useShownId()
  const settled = sections.settled
  const items = useMemo(
    () => (open ? settled : shownId ? settled.filter((item) => itemHolds(item, shownId)) : []),
    [open, settled, shownId],
  )
  const { shown: dropping, hot } = useStatusDropZone('settled')
  const [listEl, setListEl] = useState<HTMLDivElement | null>(null)
  useOwnSidebarGlide(listEl)
  const [shelfEl, setShelfEl] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (!shelfEl) return
    retainShelfSelection(shelfEl)
    // Show less, a fold or a row leaving drops rows here without the list above changing.
    const observer = new MutationObserver(() => retainShelfSelection(shelfEl))
    observer.observe(shelfEl, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['inert'],
    })
    return () => observer.disconnect()
  }, [shelfEl])
  // A third of the sidebar at most, read from the sidebar itself so the shelf never sizes itself.
  useLayoutEffect(() => {
    if (!shelfEl) return
    const side = shelfEl.closest<HTMLElement>('[data-kettu-region="sidebar"]')
    if (!side) return
    const fit = () => shelfEl.style.setProperty('--status-shelf-room', `${side.clientHeight / 3}px`)
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(side)
    return () => observer.disconnect()
  }, [shelfEl])
  const headRef = useRef<HTMLButtonElement>(null)
  const restoring = useRef(false)
  useLayoutEffect(() => {
    if (!open || !restoring.current || !listEl) return
    restoring.current = false
    const was = foldedAt
    foldedAt = null
    if (!was) return
    // What is open changed while folded: bring that row into view here rather than the old place.
    const shown = shownId && shownId !== was.shownId ? rowIn(listEl, shownId) : null
    if (shown) {
      scrollShelfTo(listEl, shown)
      return
    }
    const row = rowIn(listEl, was.id)
    if (row)
      scrollShelfBy(
        listEl,
        row.getBoundingClientRect().top - listEl.getBoundingClientRect().top - was.offset,
      )
  }, [open, listEl, shownId])
  const toggle = (next: boolean) => {
    quietStatusPreview()
    if (next) restoring.current = true
    else if (listEl) {
      const first = firstShownRow(listEl)
      foldedAt = first && { ...first, shownId }
    }
    setSettledShelfOpen(next)
  }
  const label = t('status.settled')
  const toggleLabel = t(open ? 'status.closeShelf' : 'status.openShelf')

  return (
    <section
      ref={setShelfEl}
      aria-label={label}
      data-status-shelf=""
      data-open={open || undefined}
      data-dropping={dropping || undefined}
      className="kettu-status-shelf"
    >
      <button
        type="button"
        data-status-drop="settled"
        data-hot={hot || undefined}
        aria-expanded={open}
        title={toggleLabel}
        onClick={() => toggle(!open)}
        ref={headRef}
        onKeyDown={(event) => {
          if (event.key === 'ArrowRight' && !open) toggle(true)
          else if (event.key === 'ArrowLeft' && open) toggle(false)
          // Under the Classic list the rows hold no Tab stop, so the arrows lead into them.
          else if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
            const row = listEl && firstKeyRow(listEl)
            if (!row) return
            event.preventDefault()
            row.focus()
          }
        }}
        className="kettu-status-shelf__head"
      >
        <Glyph icon={InboxCheckIcon} size={14} />
        <span className="kettu-status-shelf__name">
          {dropping ? t('status.dropToSettle') : label}
        </span>
        <span className="kettu-status-shelf__count tabular-nums">{settled.length}</span>
        <span className="kettu-status-shelf__chev" aria-hidden="true">
          <Glyph icon={ArrowDown01Icon} size={13} />
        </span>
      </button>
      {(items.length > 0 || (open && settled.length === 0)) && (
        <div
          ref={setListEl}
          className="kettu-status-shelf__body"
          role="presentation"
          onKeyDown={(event) => {
            const up = event.key === 'ArrowUp' && !event.defaultPrevented
            if (up && document.activeElement === firstKeyRow(event.currentTarget)) {
              event.preventDefault()
              headRef.current?.focus()
            } else moveRowFocus(event)
          }}
          // Focus scrolls a row that is half in view no further, which would cut its ring.
          onFocus={(event) => {
            const row = event.target
            if (listEl && row instanceof HTMLElement && row.matches(':focus-visible')) {
              scrollShelfTo(listEl, row, RING_ROOM)
            }
          }}
        >
          {items.length > 0 ? (
            <StatusSectionList
              section="settled"
              label={label}
              items={items}
              showHost={showHost}
              hideLabel
            />
          ) : (
            <p className="kettu-status-shelf__empty">{t('status.shelfEmpty')}</p>
          )}
        </div>
      )}
    </section>
  )
}
