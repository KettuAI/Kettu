import { useCallback, useEffect, useRef, useState } from 'react'
import type { LoginItemStatus } from '@shared/ipc'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'

export interface LoginItemState {
  status: LoginItemStatus | null
  refresh(): Promise<LoginItemStatus | null>
}

/** Login item status read when Settings › General is open and refreshed on toggle or locale change. */
export function useLoginItemStatus(): LoginItemState {
  const openAtLogin = useSettingsStore((s) => s.settings.general.openAtLogin)
  const language = useSettingsStore((s) => s.settings.general.language)
  const active = useViewStore(
    (s) => s.settings.open && (s.settings.section ?? 'general') === 'general',
  )
  const [status, setStatus] = useState<LoginItemStatus | null>(null)
  const mounted = useRef(true)
  const seq = useRef(0)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const refresh = useCallback(async (): Promise<LoginItemStatus | null> => {
    const id = ++seq.current
    try {
      const next = await window.kettu.loginItem.getStatus()
      if (mounted.current && seq.current === id) setStatus(next)
      return next
    } catch {
      return null
    }
  }, [])

  useEffect(() => {
    if (!active) return
    const id = ++seq.current
    window.kettu.loginItem.getStatus().then(
      (next) => {
        if (mounted.current && seq.current === id) setStatus(next)
      },
      () => {},
    )
  }, [active, openAtLogin, language])

  return { status, refresh }
}
