import { useTranslation } from 'react-i18next'
import { useLocalHostLabel, useOtherHost } from '@renderer/stores/hosts'

/** A host's display name: custom local name when set, otherwise "This computer" for local. */
export function useHostLabel(hostId: string | null): string {
  const { t } = useTranslation('sidebar')
  const host = useOtherHost(hostId)
  const localLabel = useLocalHostLabel(t('hosts.thisComputer'))
  return hostId === null ? localLabel : (host?.name ?? t('hosts.unknown'))
}
