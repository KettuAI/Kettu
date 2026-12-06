import { useEffect, useState } from 'react'
import type { LoginItemStatus } from '@shared/ipc'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'

/** 开机自启项状态，仅在常规设置页打开且开关变化时读取。 */
export function useLoginItemStatus(): LoginItemStatus | null {
  const openAtLogin = useSettingsStore((s) => s.settings.general.openAtLogin)
  const active = useViewStore(
    (s) => s.settings.open && (s.settings.section ?? 'general') === 'general',
  )
  const [status, setStatus] = useState<LoginItemStatus | null>(null)
  useEffect(() => {
    if (!active) return
    let live = true
    window.kettu.loginItem.getStatus().then(
      (next) => {
        if (live) setStatus(next)
      },
      () => {},
    )
    return () => {
      live = false
    }
  }, [active, openAtLogin])
  return status
}
