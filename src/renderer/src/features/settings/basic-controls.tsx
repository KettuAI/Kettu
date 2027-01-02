// Lightweight display primitives (`Pill`, `Masked`) shared with cold-boot surfaces such as
// sidebar host pickers and account rows so they do not pull the full Settings controls suite.

import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ThemedBadge } from '@renderer/components/ui/badge'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useUiPart } from '@renderer/components/ui/ui-part'
import { cn } from '@renderer/lib/utils'
import { useSettingsStore } from '@renderer/stores/settings'

/** A state as a quiet badge: gray, green when fine, blue for primary/recommended, amber for warning. */
export function Pill({
  tone = 'neutral',
  className,
  title,
  children,
}: {
  /** An error takes its red from the class it is given. */
  tone?: 'neutral' | 'attention' | 'success' | 'warning' | 'error' | 'primary'
  className?: string
  title?: string
  children: ReactNode
}) {
  const dataTone =
    tone === 'success'
      ? 'ok'
      : tone === 'primary'
        ? 'primary'
        : tone === 'neutral' || tone === 'error'
          ? undefined
          : 'warn'
  const themed = useUiPart('ui.badge')
  const drawn = (
    <span
      data-kettu-slot="badge"
      className={cn('ui-ss-badge', className)}
      data-tone={dataTone}
      title={title}
    >
      {children}
    </span>
  )
  if (!themed) return drawn
  return (
    <ThemedBadge of={themed} tone={tone} className={className} fallback={drawn} props={{ title }}>
      {children}
    </ThemedBadge>
  )
}

// The padding holds the blur's soft edge, so nothing paints past the box; a shown value keeps it.
const MASK_BOX = 'inline-block rounded-full px-1.5 whitespace-nowrap'

/**
 * Account details behind a mask while Settings > Agents hides them: eight dots behind a blur,
 * the same width whatever the value, and the value itself withheld from the accessibility tree
 * and from copying. Clicking the mask shows that one value until it is clicked again; the setting
 * itself stays on. `revealable` is false where the show button cannot sit, as inside a menu item.
 */
export function Masked({
  children,
  revealable = true,
}: {
  children: string
  revealable?: boolean
}) {
  const { t } = useTranslation('settings')
  const hidden = useSettingsStore((s) => s.settings.privacy.hideAccount)
  const [revealed, setRevealed] = useState(false)
  // Hiding accounts again masks every value, including one shown by a click.
  const [hiddenBefore, setHiddenBefore] = useState(hidden)
  if (hidden !== hiddenBefore) {
    setHiddenBefore(hidden)
    setRevealed(false)
  }
  if (!hidden) return <span data-selectable="">{children}</span>
  const dots = (
    <span aria-hidden className="inline-block tracking-tighter blur-mask select-none">
      {'•'.repeat(8)}
    </span>
  )
  if (!revealable)
    return (
      <span data-slot="masked" className={MASK_BOX}>
        {dots}
      </span>
    )
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-slot="masked"
            aria-pressed={revealed}
            aria-label={revealed ? undefined : t('agents.hidden')}
            onClick={() => setRevealed((shown) => !shown)}
            className={cn(
              MASK_BOX,
              'pointer-events-auto outline-none transition-colors duration-(--duration-fast) hover:bg-hover focus-visible:shadow-[inset_0_0_0_2px_var(--focus)]',
            )}
          />
        }
      >
        {revealed ? (
          <span className="inline-block animate-in blur-in-xs fade-in-50 ease-out-quart animation-duration-(--duration-base) motion-reduce:animate-none">
            {children}
          </span>
        ) : (
          dots
        )}
      </TooltipTrigger>
      <TooltipContent>{t(revealed ? 'agents.maskAccount' : 'agents.revealAccount')}</TooltipContent>
    </Tooltip>
  )
}
