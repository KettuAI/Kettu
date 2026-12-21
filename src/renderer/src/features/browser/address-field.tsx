import { useState, type ReactNode, type Ref } from 'react'
import { Alert02Icon, Globe02Icon, SquareLock02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { cn } from '@renderer/lib/utils'
import { addressText, copiedAddress, isLocalHost, normalizeAddress } from './address'

/**
 * The address the page shows, after a lock for a page served over https or from this computer;
 * focusing selects the whole address, and Esc puts back what the page shows.
 */
export function AddressField({
  url,
  onNavigate,
  readOnly = false,
  certWarning = false,
  className,
  autoFocus,
  ref,
  trailing,
}: {
  url: string | null
  onNavigate: (url: string) => void
  readOnly?: boolean
  /** True when the current page has a TLS certificate error or active certificate exception. */
  certWarning?: boolean
  className?: string
  autoFocus?: boolean
  ref?: Ref<HTMLInputElement>
  /** What sits at the field's end while it is not being edited, such as a sign-in to use. */
  trailing?: ReactNode
}) {
  const { t } = useTranslation('browser')
  const shown = (url ? addressText(url) : '') ?? ''
  const [text, setText] = useState(shown)
  const [editing, setEditing] = useState(false)
  const [invalid, setInvalid] = useState(false)

  // While the field does not have focus, it follows the page.
  if (!editing && text !== shown) setText(shown)

  const finish = (): boolean => {
    const nextUrl = normalizeAddress(text, url)
    if (!nextUrl) {
      setInvalid(true)
      return false
    }
    setInvalid(false)
    onNavigate(nextUrl)
    return true
  }

  const showCertWarning = Boolean(url && !editing && certWarning)
  const secure = url && !editing && !showCertWarning ? isSecure(url) : false

  return (
    <label
      className={cn('kp-addr app-region-no-drag', className)}
      data-invalid={invalid || undefined}
      data-cert-warning={showCertWarning || undefined}
    >
      <PaneIcon
        icon={showCertWarning ? Alert02Icon : secure ? SquareLock02Icon : Globe02Icon}
        size={14}
        className={showCertWarning ? 'kp-addr__warn' : undefined}
      />
      <input
        ref={ref}
        readOnly={readOnly}
        autoFocus={autoFocus}
        aria-label={t('address.label')}
        aria-invalid={invalid || undefined}
        title={invalid ? t('address.invalid') : undefined}
        placeholder={t('address.placeholder')}
        value={text}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        onChange={(event) => {
          if (readOnly) return
          setText(event.currentTarget.value)
          setInvalid(false)
        }}
        onFocus={(event) => {
          if (!readOnly) setEditing(true)
          event.currentTarget.select()
        }}
        onBlur={(event) => {
          setEditing(false)
          setInvalid(false)
          setText(shown)
          // The address starts at its beginning, not where the field was scrolled to.
          event.currentTarget.scrollLeft = 0
        }}
        onCopy={(event) => {
          const input = event.currentTarget
          if (input.selectionStart === null || input.selectionEnd === null) return
          const full = copiedAddress(input.value, input.selectionStart, input.selectionEnd, url)
          if (!full || !event.clipboardData) return
          event.clipboardData.setData('text/plain', full)
          event.preventDefault()
        }}
        onKeyDown={(event) => {
          if (readOnly) {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.currentTarget.blur()
            }
            return
          }
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          if (event.key === 'Enter') {
            event.preventDefault()
            if (finish()) event.currentTarget.blur()
          } else if (event.key === 'Escape') {
            event.preventDefault()
            setText(shown)
            setInvalid(false)
            event.currentTarget.blur()
          }
        }}
      />
      {!editing && trailing}
    </label>
  )
}

function isSecure(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || isLocalHost(parsed.hostname)
  } catch {
    return false
  }
}
