import { useTranslation } from 'react-i18next'
import { useNotices } from '@renderer/features/sidebar/notices'
import { useUpdates } from '@renderer/features/updates/use-updates'
import { useFleetCombinedView } from '@renderer/stores/fleet-updates'
import { useHostsStore } from '@renderer/stores/hosts'
import { useRemoteStore } from '@renderer/stores/remote'
import { useSettingsStore } from '@renderer/stores/settings'
import { useUpdatesStore } from '@renderer/stores/updates'
import { settingsAttention } from './model'

/** This computer's name, as devices see it: "Studio Mac". */
export function useThisComputerName(): string {
  const { t } = useTranslation('sidebar')
  const custom = useSettingsStore((s) => s.settings.remote.name)
  const remote = useRemoteStore((s) => s.status?.hostName)
  const self = useHostsStore((s) => s.status?.self.name)
  return custom || remote || self || t('hosts.thisComputer')
}

/** Whether Settings needs you, which its button marks with a dot. */
export function useSettingsAttention(): boolean {
  const { signIn } = useNotices()
  const dot = useUpdatesStore((s) => s.settingsDot)
  const status = useUpdatesStore((s) => s.status)
  const { items } = useUpdates()
  const { combined, harnesses } = useFleetCombinedView()
  const fleetPending =
    combined.totalAttention > 0 ||
    combined.totalTriggerable > 0 ||
    harnesses.counts.manual > 0 ||
    harnesses.counts.skipped > 0
  return settingsAttention({ signIn: signIn.length, dot, status, items, fleetPending })
}
