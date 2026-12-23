import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import {
  formatEffortLabel,
  namedEffortLevel,
  resolveSessionEffectiveEffortLabel,
} from '@shared/effort'
import { useSettingsStore } from '@renderer/stores/settings'

/** Older versions put this before Pi's levels, so an older computer or a cached list still does. */
const PI_PREFIX = /^thinking\s*:\s*/i

/** Whether the interface's language has names of its own for the levels, so the switch does something. */
export function levelsTranslate(language: string): boolean {
  return !language.startsWith('en')
}

/**
 * How an effort level reads, from its value and the agent's name for it: as the agent names it, or
 * in the interface's language when the user asked for that and Kettu knows the level. Every place
 * that shows a level uses this, so they all agree. Only for showing: what is stored or sent keeps
 * the level's value. An agent's plain "Default" is no level, so it always says whose default it is.
 * `translated` is for a page that shows another computer's setting.
 */
export function useLevelName(translated?: boolean) {
  const { t } = useTranslation('composer')
  const own = useSettingsStore((s) => s.settings.appearance.effortTranslated)
  const on = translated ?? own
  return useCallback(
    (value: string, name?: string | null): string => {
      const bare = name?.replace(PI_PREFIX, '')
      if (/^default$/i.test(value) && (!bare || /^default$/i.test(bare))) {
        return t('controls.effortDefault')
      }
      const known = on ? (namedEffortLevel(value) ?? namedEffortLevel(bare)) : null
      if (known) return t(`controls.effortLevels.${known}`)
      return (bare !== name ? formatEffortLabel(bare) : bare) || formatEffortLabel(value) || value
    },
    [on, t],
  )
}

/** The confirmed level of another session, as its card shows it; null when it has none. */
export function useSessionLevelName(
  input: Parameters<typeof resolveSessionEffectiveEffortLabel>[0],
): string | null {
  const levelName = useLevelName()
  const level = resolveSessionEffectiveEffortLabel(input)
  return level && levelName(level)
}
