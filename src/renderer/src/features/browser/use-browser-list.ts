import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { classifyExternalChromeError } from '@shared/browser'
import { errorMessage } from '@renderer/lib/host'

export interface BrowserList<T> {
  /** What the last read that worked found; null before one has. */
  items: readonly T[] | null
  /** Whether a read is under way. */
  reading: boolean
  /** What the last read to finish threw; null when it worked. */
  failure: { error: unknown } | null
  read(): void
}

/** A list read from the connected browser. A read that fails keeps what was shown and says so. */
export function useBrowserList<T>(request: () => Promise<readonly T[]>): BrowserList<T> {
  const [items, setItems] = useState<readonly T[] | null>(null)
  const [reading, setReading] = useState(false)
  const [failure, setFailure] = useState<{ error: unknown } | null>(null)
  const latest = useRef(0)

  const read = useCallback(() => {
    const own = ++latest.current
    setReading(true)
    request().then(
      (next) => {
        if (latest.current !== own) return
        setItems(next)
        setFailure(null)
        setReading(false)
      },
      (error: unknown) => {
        if (latest.current !== own) return
        setFailure({ error })
        setReading(false)
      },
    )
  }, [request])

  return { items, reading, failure, read }
}

/** Why a read failed, in the user's language where Kettu knows the cause; null when none was given. */
export function useBrowserListReason(): (error: unknown) => string | null {
  const { t } = useTranslation(['browser', 'settings'])
  return (error) => {
    // Main's tool failures arrive with the name of their class.
    const raw =
      error == null
        ? ''
        : errorMessage(error)
            .replace(/^ToolFailure:/, '')
            .trim()
    if (/external chrome|remote debugging/i.test(raw)) {
      const code = classifyExternalChromeError(raw)
      if (code) return t(`settings:browser.engine.errors.${code}`)
    }
    if (/extension is not connected/i.test(raw)) return t('external.extensionOfflineTitle')
    if (/timed out/i.test(raw)) return t('external.browserTimeout')
    return raw || null
  }
}
