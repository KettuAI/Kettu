import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'

interface TextSetting {
  value: string
  /** Why the text is not saved, until it is changed. */
  error: string | null
  onChange: (next: string) => void
  /** Saves the text, as leaving the field does. */
  commit: () => void
  onKeyDown: (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => void
}

/**
 * A text field that applies itself when it loses the focus, with Enter in a single line, and when
 * its page goes away. Text the host refuses stays in the field with the reason, to be put right;
 * Esc takes back what is not saved.
 */
export function useTextSetting({
  saved,
  save,
  check,
  multiline = false,
}: {
  saved: string
  save: (next: string) => Promise<void>
  /** Why the text cannot be saved, before asking the host. */
  check?: (next: string) => string | null
  multiline?: boolean
}): TextSetting {
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const now = useRef({ draft, saved, save, check })
  const sending = useRef<string | null>(null)
  const alive = useRef(true)
  useLayoutEffect(() => {
    now.current = { draft, saved, save, check }
  })

  const commit = useCallback(async () => {
    const { draft, saved, save, check } = now.current
    if (draft === null || sending.current === draft) return
    if (draft === saved) {
      setDraft(null)
      setError(null)
      return
    }
    const fail = (message: string) => {
      if (alive.current) setError(message)
      else toast(message, undefined, { tone: 'warning' })
    }
    const problem = check?.(draft) ?? null
    if (problem !== null) return fail(problem)
    sending.current = draft
    try {
      await save(draft)
      // What was typed since stays.
      setDraft((current) => (current === draft ? null : current))
      setError(null)
    } catch (failure) {
      fail(errorMessage(failure))
    } finally {
      sending.current = null
    }
  }, [])

  useLayoutEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      void commit()
    }
  }, [commit])

  return {
    value: draft ?? saved,
    error,
    onChange: (next) => {
      setDraft(next)
      setError(null)
    },
    commit: () => void commit(),
    onKeyDown: (event) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.key === 'Enter' && !multiline) {
        event.preventDefault()
        void commit()
      } else if (event.key === 'Escape' && draft !== null && draft !== saved) {
        event.preventDefault()
        event.stopPropagation()
        setDraft(null)
        setError(null)
      }
    },
  }
}
