import { useTranslation } from 'react-i18next'
import { hostPlatform } from '@renderer/lib/platform'

/** This computer's route, named for its system: "This Mac", "This PC" or "This computer". */
export function useThisDeviceText(): string {
  const { t } = useTranslation('sidebar')
  const system = hostPlatform()
  return system === 'darwin'
    ? t('hostBar.thisMac')
    : system === 'win32'
      ? t('hostBar.thisPc')
      : t('hostBar.thisComputer')
}
