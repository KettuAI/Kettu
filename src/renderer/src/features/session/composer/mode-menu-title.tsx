import { useLayoutEffect, useRef, type ReactNode } from 'react'

/**
 * Stamps `data-mode-menu` on the enclosing `.ui-ccc__menu` while mounted so composer mode menu
 * styles can target `.ui-ccc__menu[data-mode-menu]` directly instead of `:has(.kettu-mode-title)`.
 */
export function ModeMenuTitle({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const menu = ref.current?.closest('.ui-ccc__menu')
    if (!menu) return
    menu.setAttribute('data-mode-menu', '')
    return () => {
      menu.removeAttribute('data-mode-menu')
    }
  }, [])
  return (
    <span ref={ref} className="kettu-mode-title">
      {children}
    </span>
  )
}
