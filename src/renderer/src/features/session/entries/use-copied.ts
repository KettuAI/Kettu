import { useCallback, useEffect, useRef, useState } from 'react'
import { copyOrTell } from '@renderer/lib/clipboard'

/** Copies text, and says for a moment that it did. */
export function useCopied(): [copied: boolean, copy: (text: string) => void] {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const copy = useCallback((text: string) => {
    void copyOrTell(text, () => {
      setCopied(true)
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setCopied(false), 1500)
    })
  }, [])
  return [copied, copy]
}
