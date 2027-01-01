import { useRef, useState } from 'react'
import { resolveInlineRenameValue } from '@shared/inline-rename'
import { useRenameSelection } from '@renderer/lib/rename-selection'

/** A tab's label as a text field over the tab. Enter or a blur accepts; Esc cancels. */
export function TabNameInput({
  initial,
  label,
  onFinish,
}: {
  initial: string
  label: string
  onFinish: (value: string | null, restoreFocus: boolean) => void
}) {
  // Enter unmounts the input, which blurs it in some engines; only the first outcome counts.
  const [openedWith] = useState(initial)
  const finished = useRef(false)
  const field = useRef<HTMLInputElement>(null)
  useRenameSelection(field)
  const finish = (value: string | null, restoreFocus: boolean) => {
    if (finished.current) return
    finished.current = true
    const resolved = resolveInlineRenameValue({
      value,
      openedWith,
      current: initial,
      allowEmpty: true,
    })
    onFinish(resolved.commit ? resolved.value : null, restoreFocus)
  }
  return (
    <div className="kp-stab__rename">
      <input
        ref={field}
        autoFocus
        aria-label={label}
        defaultValue={openedWith}
        autoComplete="off"
        spellCheck={false}
        onBlur={(e) => finish(e.currentTarget.value, false)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          if (e.key === 'Enter') {
            e.preventDefault()
            finish(e.currentTarget.value, true)
          } else if (e.key === 'Escape') {
            e.preventDefault()
            finish(null, true)
          }
        }}
      />
    </div>
  )
}
