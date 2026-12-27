// The soft light around New session's composer, and the button that turns it on and off.

import { memo, useEffect, useRef } from 'react'
import { ApproximatelyEqualIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Glyph } from '@renderer/features/shell/glyph'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useDark } from '@renderer/hooks/use-dark'
import { useHasThemeBackground } from '@renderer/hooks/use-theme-background'
import { recordAction } from '@renderer/lib/action-log'
import { errorMessage } from '@renderer/lib/host'
import { useLowPowerOrBattery } from '@renderer/lib/power-state'
import { onThemeStyleChange } from '@renderer/lib/theme-style'
import { usePrefersReducedMotion, useSettingsStore } from '@renderer/stores/settings'
import { useDraftHoldsMessage, type DraftTextBridge } from './draft-text-bridge'
import { createGlow, type Glow } from './glow'

export const StartGlow = memo(function StartGlow({
  bridge,
  draftKey,
}: {
  bridge: DraftTextBridge
  draftKey: string
}) {
  // A theme's own picture behind the page takes its place.
  const windowPicture = useHasThemeBackground('window')
  const threadPicture = useHasThemeBackground('thread')
  const on = useSettingsStore((s) => s.settings.appearance.newSessionGlow)
  const quiet = useDraftHoldsMessage(bridge, draftKey)
  if (windowPicture || threadPicture) return null
  return (
    <>
      <GlowCanvas on={on} quiet={quiet} />
      <GlowSwitch on={on} />
    </>
  )
})

function GlowCanvas({ on, quiet }: { on: boolean; quiet: boolean }) {
  const dark = useDark()
  const reducedMotion = usePrefersReducedMotion()
  const lowPower = useLowPowerOrBattery()
  const still = reducedMotion || lowPower
  const host = useRef<HTMLDivElement>(null)
  const glow = useRef<Glow | null>(null)
  const state = useRef({ still, quiet })

  useEffect(() => {
    state.current = { still, quiet }
    glow.current?.set(state.current)
  }, [still, quiet])

  useEffect(() => {
    const element = host.current
    if (!on || !element) return
    const page = element.parentElement
    const made = createGlow(
      element,
      () => page?.querySelector('.kettu-start > .kettu-composer') ?? null,
      state.current,
    )
    glow.current = made
    return () => {
      glow.current = null
      made?.leave()
    }
  }, [on])

  useEffect(() => {
    glow.current?.recolor()
    return onThemeStyleChange(() => glow.current?.recolor())
  }, [dark])

  return <div ref={host} aria-hidden className="kettu-start-glow" />
}

function GlowSwitch({ on }: { on: boolean }) {
  const { t } = useTranslation('session')
  const toggle = (): void => {
    recordAction('newSession.glow', { on: !on })
    useSettingsStore
      .getState()
      .update({ appearance: { newSessionGlow: !on } })
      .catch((error: unknown) => toast(errorMessage(error)))
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            role="switch"
            aria-checked={on}
            aria-label={t('newSession.glow.label')}
            className="kettu-start-glow-switch"
            onClick={toggle}
          >
            <Glyph icon={ApproximatelyEqualIcon} size={16} />
          </button>
        }
      />
      <TooltipContent>{on ? t('newSession.glow.off') : t('newSession.glow.on')}</TooltipContent>
    </Tooltip>
  )
}
