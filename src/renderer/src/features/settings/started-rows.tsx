// The rows of Settings › Agents › Sessions agents start.

import { STARTED_LIMIT_NUMBER_FIELDS } from '@shared/number-field'
import type { StartedLimitKey } from '@shared/started-sessions'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError } from './controls'
import { NumberField } from './number-field'
import { useApply } from './use-apply'

/** One optional limit as a select-or-type number field (empty / No limit = unlimited). */
export function LimitField({ limit, label }: { limit: StartedLimitKey; label: string }) {
  const { useSettingsStore } = useHostScope()
  const value = useSettingsStore((s) => s.settings.startedSessions[limit])
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <NumberField
        label={label}
        value={value}
        spec={STARTED_LIMIT_NUMBER_FIELDS[limit]}
        data-number-field={`started-${limit}`}
        onChange={(next) => apply({ startedSessions: { [limit]: next } })}
      />
    </>
  )
}
