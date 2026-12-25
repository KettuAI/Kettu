import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Tooltip as TooltipPrimitive } from '@base-ui/react/tooltip'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useNoHover } from '@renderer/hooks/use-no-hover'
import { fullTime, longAgo, mediumAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'

/**
 * Displays a concise relative message timestamp ("just now", "12 min ago") while revealing the
 * full localized local-timezone date and time in Kettu's Tooltip on hover, keyboard focus, or tap
 * on touch/no-hover devices. Shared by user messages, assistant replies, and side chat.
 */
export function MessageTime({
  at,
  format = 'long',
  capitalize = false,
  side = 'top',
  align = 'center',
  className,
  onOpenChange,
}: {
  at: number
  format?: 'long' | 'medium'
  capitalize?: boolean
  side?: 'top' | 'bottom' | 'left' | 'right'
  align?: 'start' | 'center' | 'end'
  className?: string
  onOpenChange?: (open: boolean) => void
}) {
  const { i18n } = useTranslation()
  const now = useNow()
  const noHover = useNoHover()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)

  const updateOpen = useCallback(
    (next: boolean) => {
      setOpen(next)
      onOpenChange?.(next)
    },
    [onOpenChange],
  )

  const handleOpenChange = useCallback(
    (next: boolean, details: TooltipPrimitive.Root.ChangeEventDetails) => {
      if (noHover) {
        // On touch devices without hover, tap toggles cleanly without synthetic hover/press races.
        if (details.reason === 'trigger-hover' || details.reason === 'trigger-press') {
          details.cancel()
          return
        }
        if (
          details.reason === 'trigger-focus' &&
          next &&
          !triggerRef.current?.matches(':focus-visible')
        ) {
          details.cancel()
          return
        }
      }
      updateOpen(next)
    },
    [noHover, updateOpen],
  )

  useEffect(() => {
    if (!noHover || !open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && triggerRef.current?.contains(target)) return
      if (target && popupRef.current?.contains(target)) return
      updateOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [noHover, open, updateOpen])

  if (!Number.isFinite(at)) return null

  const raw = format === 'medium' ? mediumAgo(at, now) : longAgo(at, now)
  const relative = capitalize ? raw.charAt(0).toLocaleUpperCase(i18n.language) + raw.slice(1) : raw
  const exact = fullTime(at)
  const iso = new Date(at).toISOString()

  return (
    <Tooltip open={open} onOpenChange={handleOpenChange}>
      <TooltipTrigger
        closeOnClick={!noHover}
        render={
          <button
            ref={triggerRef}
            type="button"
            className={cn('ks-msg-time tabular', className)}
            data-open={open ? '' : undefined}
            aria-label={exact}
            onClick={
              noHover
                ? (event) => {
                    event.stopPropagation()
                    updateOpen(!open)
                  }
                : undefined
            }
          />
        }
      >
        <time dateTime={iso}>{relative}</time>
      </TooltipTrigger>
      <TooltipContent ref={popupRef} side={side} align={align} className="tabular">
        {exact}
      </TooltipContent>
    </Tooltip>
  )
}
