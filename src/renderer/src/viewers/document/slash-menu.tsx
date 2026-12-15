// The `/` menu as drawn: the blocks the typed words match, under the caret or above it.

import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type CSSProperties } from 'react'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { setSlash, slashState, subscribeSlash, type BlockCommand } from './slash'
import { useDocView } from './use-drive'

const MENU_WIDTH = 260
const MENU_HEIGHT = 380
// The window's tool capsule floats over the foot of the page.
const CAPSULE_ROOM = 76

/** The `/` menu under the caret, or above it where the room below runs out. */
export function SlashMenu({ label }: { label: (command: BlockCommand) => string }) {
  const { t } = useTranslation('viewers')
  const state = useSyncExternalStore(subscribeSlash, slashState)
  const view = useDocView()
  const list = useRef<HTMLDivElement>(null)
  const glide = useRef<HTMLSpanElement>(null)
  const shownRef = useRef(false)
  useEffect(() => {
    list.current?.querySelector('[data-active]')?.scrollIntoView({ block: 'nearest' })
  }, [state?.active])
  useLayoutEffect(() => {
    const box = list.current
    const fill = glide.current
    if (!state?.rect || !box || !fill) {
      shownRef.current = false
      return
    }
    const target = box.querySelector<HTMLElement>('[data-active]')
    if (!target) {
      fill.style.opacity = '0'
      shownRef.current = false
      return
    }
    const base = box.getBoundingClientRect()
    const rect = target.getBoundingClientRect()
    const x = rect.left - base.left - box.clientLeft + box.scrollLeft
    const y = rect.top - base.top - box.clientTop + box.scrollTop
    fill.dataset.glide = shownRef.current ? 'true' : 'false'
    fill.style.transform = `translate3d(${x}px, ${y}px, 0)`
    fill.style.width = `${rect.width}px`
    fill.style.height = `${rect.height}px`
    fill.style.opacity = '1'
    shownRef.current = true
  }, [state?.rect, state?.active, state?.items.length])
  if (!state?.rect) return null
  const { rect, items, active } = state
  const page = document.documentElement
  // A frame laid out whole is scrolled by the window, so only the part it shows has room.
  const top = view?.top ?? 0
  const bottom = view ? view.top + view.height : window.innerHeight
  const roomBelow = bottom - CAPSULE_ROOM - rect.bottom - 6
  const roomAbove = rect.top - top - 14
  const up = roomBelow < Math.min(MENU_HEIGHT, 200) && roomAbove > roomBelow
  const left = Math.max(8, Math.min(rect.left + window.scrollX, page.clientWidth - MENU_WIDTH - 8))
  const style: CSSProperties = up
    ? {
        top: rect.top + window.scrollY - 6,
        transform: 'translateY(-100%)',
        maxHeight: Math.min(MENU_HEIGHT, roomAbove),
      }
    : { top: rect.bottom + window.scrollY + 6, maxHeight: Math.min(MENU_HEIGHT, roomBelow) }
  Object.assign(style, { left, width: MENU_WIDTH })
  return (
    <div
      ref={list}
      className="kd-pop kd-slash"
      data-glide=""
      role="listbox"
      aria-label={t('document.slash.label')}
      style={style}
      onMouseDown={(event) => event.preventDefault()}
    >
      <span ref={glide} className="kd-slash__glide" aria-hidden />
      {items.length === 0 && <div className="kd-pop__empty">{t('document.slash.none')}</div>}
      {(['basic', 'insert'] as const).map((group) => {
        const shown = items.filter((item) => item.group === group)
        if (!shown.length) return null
        return (
          <div key={group} role="group" aria-label={t(`document.slash.${group}`)}>
            <div className="kd-pop__label">{t(`document.slash.${group}`)}</div>
            {shown.map((item) => {
              const on = items.indexOf(item) === active
              return (
                <div
                  key={item.command}
                  role="option"
                  aria-selected={on}
                  data-active={on || undefined}
                  className="kd-item"
                  onMouseEnter={() => setSlash({ ...state, active: items.indexOf(item) })}
                  onClick={() => state.pick(item)}
                >
                  <span className="kd-item__icon" aria-hidden>
                    <HugeiconsIcon icon={item.icon} size={16} strokeWidth={1.9} />
                  </span>
                  {label(item.command)}
                  {item.hint && <span className="kd-item__hint">{item.hint}</span>}
                </div>
              )
            })}
          </div>
        )
      })}
    </div>
  )
}
