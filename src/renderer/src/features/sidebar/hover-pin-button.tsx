// Hover pin trigger on sidebar session and task rows (`... · pin · archive`).
// The pin button never pins by itself: resting on it for 140 ms, clicking it, or pressing
// Enter/Space opens the places popover under the row (or above when there is no room); passing
// over opens nothing; leaving both button and menu for 200 ms closes it; Esc closes and returns
// focus; no confirming tooltip appears over the open menu.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { PinIcon, PinOffIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PinMenuPlan, PinPlace } from '@shared/sidebar-pin-model'
import { Glyph } from '@renderer/features/shell/glyph'
import { attachGlideFill, supportsFineHover } from '@renderer/lib/glide-fill'
import { formatShortcut } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { useViewStore } from '@renderer/stores/view'
import { placeIcon, placeLabelKey } from './pin-menu-meta'

const OPEN_REST_MS = 140
const CLOSE_LEAVE_MS = 200

export function HoverPinButton({
  plan,
  hostName,
  onChoose,
  onOpenChange,
}: {
  plan: PinMenuPlan
  hostName: string
  onChoose: (place: PinPlace | null) => void
  onOpenChange?: (open: boolean) => void
}) {
  const { t } = useTranslation('sidebar')
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ left: number; top: number; above: boolean } | null>(null)
  const [focusFirst, setFocusFirst] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearTimers = useCallback(() => {
    if (openTimer.current !== null) {
      clearTimeout(openTimer.current)
      openTimer.current = null
    }
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }, [])

  const closeMenu = useCallback(
    (restoreFocus = false) => {
      clearTimers()
      setOpen(false)
      setPos(null)
      setFocusFirst(false)
      onOpenChange?.(false)
      if (restoreFocus) buttonRef.current?.focus()
    },
    [clearTimers, onOpenChange],
  )

  const openMenu = useCallback(
    (fromKeyboard: boolean) => {
      clearTimers()
      setFocusFirst(fromKeyboard)
      setPos(null)
      setOpen(true)
      onOpenChange?.(true)
    },
    [clearTimers, onOpenChange],
  )

  const scheduleClose = useCallback(() => {
    if (openTimer.current !== null) {
      clearTimeout(openTimer.current)
      openTimer.current = null
    }
    if (closeTimer.current !== null) clearTimeout(closeTimer.current)
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null
      closeMenu(false)
    }, CLOSE_LEAVE_MS)
  }, [closeMenu])

  const cancelClose = useCallback(() => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }, [])

  useEffect(() => clearTimers, [clearTimers])

  // One fill glides across the popover rows on pointer hover and keyboard focus.
  useLayoutEffect(() => {
    if (!open) return
    const menu = menuRef.current
    if (!menu || !supportsFineHover()) return
    return attachGlideFill(menu, {
      resolve: (target) => {
        const item = target.closest('.kettu-pin-pop__item')
        if (item && menu.contains(item)) return item.matches(':disabled') ? null : item
        return target.closest('.kettu-pin-pop__sep') ? undefined : null
      },
      followFocus: true,
    })
  }, [open])

  // Position the popover directly under the row (or above when there is not enough room below).
  useLayoutEffect(() => {
    if (!open) return
    const btn = buttonRef.current
    const menu = menuRef.current
    if (!btn || !menu) return
    const row = btn.closest('.ui-as-chat-row') ?? btn
    const btnRect = btn.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    const menuWidth = menu.offsetWidth
    const menuHeight = menu.offsetHeight
    const left = Math.max(8, Math.min(btnRect.left - 8, window.innerWidth - menuWidth - 8))
    const belowTop = rowRect.bottom + 4
    const fitsBelow = belowTop + menuHeight <= window.innerHeight - 8
    const top = fitsBelow ? belowTop : Math.max(8, rowRect.top - 4 - menuHeight)
    setPos({ left, top, above: !fitsBelow })

    if (focusFirst) {
      const first = menu.querySelector<HTMLButtonElement>('button:not(:disabled)')
      first?.focus()
    }
  }, [open, focusFirst, plan])

  // Close on outside click, scroll, Escape, or menu shortcuts (P / Shift+P).
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) return
      closeMenu(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeMenu(true)
        return
      }
      if (event.key.toLowerCase() === 'p' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault()
        event.stopPropagation()
        if (event.shiftKey) {
          const sidebarOpt = plan.options.find((opt) => opt.place === 'sidebar')
          if (sidebarOpt && !sidebarOpt.disabled) {
            closeMenu(false)
            onChoose('sidebar')
          }
        } else if (plan.canUnpin && !plan.unpinDisabled) {
          closeMenu(false)
          onChoose(null)
        } else {
          const projectOpt = plan.options.find((opt) => opt.place === 'project')
          if (projectOpt && !projectOpt.disabled) {
            closeMenu(false)
            onChoose('project')
          }
        }
      }
    }
    const onScroll = () => closeMenu(false)
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('scroll', onScroll, true)
    const unsubView = useViewStore.subscribe((state, previous) => {
      if ((!state.sidebarDrawer && previous.sidebarDrawer) || state.main !== previous.main) {
        closeMenu(false)
      }
    })
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('scroll', onScroll, true)
      unsubView()
    }
  }, [open, closeMenu, onChoose, plan])

  if (plan.mode === 'none') return null

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return
    }
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
    )
    if (items.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    let next = 0
    if (event.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % items.length
    else if (event.key === 'ArrowUp') next = current <= 0 ? items.length - 1 : current - 1
    else if (event.key === 'End') next = items.length - 1
    items[next]?.focus()
  }

  const pick = (place: PinPlace | null) => {
    closeMenu(false)
    onChoose(place)
  }

  const button = (
    <button
      ref={buttonRef}
      type="button"
      tabIndex={-1}
      aria-label={t('pinned.pin')}
      aria-haspopup="menu"
      aria-expanded={open}
      data-pin-tool=""
      data-hot={open ? '' : undefined}
      className={cn('ui-as-chat-row__tool kettu-pin-tool', open && 'is-hot')}
      onPointerEnter={(event) => {
        if (event.pointerType === 'touch') return
        cancelClose()
        if (open) return
        if (openTimer.current !== null) clearTimeout(openTimer.current)
        openTimer.current = setTimeout(() => {
          openTimer.current = null
          openMenu(false)
        }, OPEN_REST_MS)
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === 'touch') return
        if (openTimer.current !== null) {
          clearTimeout(openTimer.current)
          openTimer.current = null
        }
        if (open) scheduleClose()
      }}
      onClick={(event) => {
        event.stopPropagation()
        if (open) closeMenu(false)
        else openMenu(event.detail === 0)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          event.stopPropagation()
          openMenu(true)
        }
      }}
    >
      <Glyph icon={PinIcon} size={14} />
    </button>
  )

  return (
    <>
      {button}
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={t('pinned.pin')}
            data-pin-popover=""
            data-above={pos?.above ? '' : undefined}
            data-ready={pos ? '' : undefined}
            className="kettu-pin-pop"
            style={
              pos
                ? { left: `${pos.left}px`, top: `${pos.top}px`, visibility: 'visible' }
                : { visibility: 'hidden' }
            }
            onPointerEnter={cancelClose}
            onPointerLeave={scheduleClose}
            onKeyDown={handleMenuKeyDown}
            onClick={(event) => event.stopPropagation()}
          >
            {plan.options.map((opt) => {
              const showReason = opt.disabled && opt.reason === 'update_host'
              return (
                <button
                  key={opt.place}
                  type="button"
                  role="menuitemradio"
                  aria-checked={opt.checked}
                  disabled={opt.disabled}
                  data-pin-place={opt.place}
                  data-reason={showReason ? '' : undefined}
                  className={cn('kettu-pin-pop__item', showReason && 'kettu-pin-pop__item--tall')}
                  onClick={() => pick(opt.place)}
                >
                  <Glyph
                    icon={placeIcon(opt.place)}
                    size={15}
                    className={cn('kettu-pin-pop__icon shrink-0 text-icon', showReason && 'mt-0.5')}
                  />
                  <span className="flex min-w-0 flex-1 flex-col text-left">
                    <span className="truncate">{t(placeLabelKey(opt.place))}</span>
                    {showReason && (
                      <span className="mt-0.5 text-caption leading-snug text-tertiary">
                        {t('pinned.updateHostFirst', { name: hostName })}
                      </span>
                    )}
                  </span>
                  {opt.checked ? (
                    <span className="ml-auto flex shrink-0 items-center pl-4 text-primary">
                      <Glyph icon={Tick02Icon} size={14} />
                    </span>
                  ) : (
                    opt.shortcut && (
                      <kbd className="kettu-pin-pop__key">{formatShortcut(opt.shortcut)}</kbd>
                    )
                  )}
                </button>
              )
            })}
            {plan.canUnpin && (
              <>
                <div role="separator" className="kettu-pin-pop__sep" />
                <button
                  type="button"
                  role="menuitem"
                  disabled={plan.unpinDisabled}
                  data-pin-place=""
                  className="kettu-pin-pop__item"
                  onClick={() => pick(null)}
                >
                  <Glyph
                    icon={PinOffIcon}
                    size={15}
                    className="kettu-pin-pop__icon shrink-0 text-icon"
                  />
                  <span className="min-w-0 flex-1 truncate text-left">{t('pinned.unpin')}</span>
                  {plan.unpinShortcut && (
                    <kbd className="kettu-pin-pop__key">{formatShortcut(plan.unpinShortcut)}</kbd>
                  )}
                </button>
              </>
            )}
          </div>,
          document.body,
        )}
    </>
  )
}
