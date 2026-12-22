import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from 'react'

/**
 * Which look a menu takes. `kettu` is the sidebar's one menu: 12 px radius, 30 px rows, 16 px
 * icons, a width from its widest row between 200 and 300 px, and never a native scrollbar.
 */
export type MenuLookName = 'default' | 'kettu'

const MenuLookContext = createContext<MenuLookName>('default')

/** Gives every menu opened inside `children`, submenus included, the look `value`. */
export function MenuLook({ value, children }: { value: MenuLookName; children: ReactNode }) {
  return <MenuLookContext.Provider value={value}>{children}</MenuLookContext.Provider>
}

export function useMenuLook(): MenuLookName {
  return useContext(MenuLookContext)
}

/**
 * A 4 px thumb drawn over a menu that cannot fit its rows, in place of the system scrollbar the
 * popup hides: it takes no width and has no track, so "Always show scroll bars" changes nothing.
 * It renders inside the scrolling popup and follows its scroll position.
 */
export function MenuScrollThumb() {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const thumb = ref.current
    const list = thumb?.parentElement
    if (!thumb || !list) return
    let frame = 0
    const place = () => {
      frame = 0
      const { scrollHeight, clientHeight, scrollTop } = list
      if (scrollHeight <= clientHeight + 1) {
        thumb.style.display = 'none'
        return
      }
      const inset = 4
      const track = clientHeight - inset * 2
      const size = Math.max(24, (track * clientHeight) / scrollHeight)
      const at = ((track - size) * scrollTop) / (scrollHeight - clientHeight)
      thumb.style.display = ''
      thumb.style.height = `${size}px`
      thumb.style.transform = `translateY(${scrollTop + inset + at}px)`
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(place)
    }
    place()
    list.addEventListener('scroll', schedule, { passive: true })
    const observer = new ResizeObserver(schedule)
    observer.observe(list)
    for (const child of Array.from(list.children)) observer.observe(child)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      list.removeEventListener('scroll', schedule)
      observer.disconnect()
    }
  }, [])
  return <span ref={ref} aria-hidden data-menu-thumb="" className="kettu-menu-thumb" />
}
