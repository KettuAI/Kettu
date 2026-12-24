import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * Whether the compact rail's search field is open. The page moves up as the field closes, so a
 * press elsewhere closes it only once it is over: what was pressed would else move from under the
 * pointer and miss its click.
 */
export function useCompactSearch(): [open: boolean, setOpen: (next: boolean) => void] {
  const [open, setOpen] = useState(false)
  const pressed = useRef(false)
  const closing = useRef(false)

  useEffect(() => {
    if (!open) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const down = () => {
      pressed.current = true
    }
    const up = () => {
      pressed.current = false
      if (!closing.current) return
      // The click comes right after the release.
      timer = setTimeout(() => setOpen(false))
    }
    window.addEventListener('pointerdown', down, true)
    window.addEventListener('pointerup', up, true)
    window.addEventListener('pointercancel', up, true)
    return () => {
      clearTimeout(timer)
      pressed.current = false
      closing.current = false
      window.removeEventListener('pointerdown', down, true)
      window.removeEventListener('pointerup', up, true)
      window.removeEventListener('pointercancel', up, true)
    }
  }, [open])

  const change = useCallback((next: boolean) => {
    if (!next && pressed.current) closing.current = true
    else setOpen(next)
  }, [])
  return [open, change]
}
