// Shared React contexts and tooltip hook for the menu bar panel widgets.

import { createContext, useCallback, useContext, useEffect, useRef, type ReactNode } from 'react'
import type { TrayPanelApi } from '@shared/tray'
import type { TrayController } from './store'

export const PanelApiContext = createContext<TrayPanelApi | null>(null)
export const ControllerContext = createContext<TrayController | null>(null)

export interface TipApi {
  show(key: string, element: HTMLElement, content: ReactNode): void
  hide(key: string): void
}

export const TipContext = createContext<TipApi | null>(null)

const TIP_DELAY_MS = 320
const FAST_TIP_DELAY_MS = 90

export function useTip(key: string, content: () => ReactNode, fast = false) {
  const tips = useContext(TipContext)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancel = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
  }, [])
  useEffect(() => cancel, [cancel])
  const start = (element: HTMLElement) => {
    if (!tips) return
    cancel()
    timer.current = setTimeout(
      () => tips.show(key, element, content()),
      fast ? FAST_TIP_DELAY_MS : TIP_DELAY_MS,
    )
  }
  const stop = () => {
    cancel()
    tips?.hide(key)
  }
  return {
    onPointerEnter: (event: React.PointerEvent<HTMLElement>) => start(event.currentTarget),
    onPointerLeave: stop,
    onPointerDown: stop,
    onFocus: (event: React.FocusEvent<HTMLElement>) => {
      if (event.currentTarget.matches(':focus-visible')) start(event.currentTarget)
    },
    onBlur: stop,
  }
}
