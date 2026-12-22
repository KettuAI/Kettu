import { effectiveIdleArchiveDays, type IdleArchiveDays } from '@shared/idle-archive'
import { useHostScope } from '@renderer/stores/host-scope'

/** The days chosen, and whether they came from another computer and wait for an answer here. */
export function useIdleArchiveChoice(): {
  days: IdleArchiveDays | null
  confirmed: IdleArchiveDays | null
  waiting: boolean
} {
  const { useSettingsStore } = useHostScope()
  const days = useSettingsStore((s) => s.settings.general.archiveInactiveDays ?? null)
  const confirmed = useSettingsStore((s) => s.settings.general.archiveInactiveConfirmedDays ?? null)
  return {
    days,
    confirmed,
    waiting: days !== null && effectiveIdleArchiveDays(days, confirmed) === null,
  }
}
