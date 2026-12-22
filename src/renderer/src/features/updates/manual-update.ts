import type { TFunction } from 'i18next'
import type { AgentCliManual } from '@shared/agent-host'

/** Why Kettu runs no update for the user's own program, and what updates it instead. */
export function manualUpdateText(
  t: TFunction<'updates'>,
  name: string,
  manual: AgentCliManual | undefined,
): string {
  const manager = manual?.manager ?? ''
  switch (manual?.reason) {
    case 'manager':
      return t('manual.manager', { name, manager })
    case 'not-global':
      return t('manual.notGlobal', { name, manager })
    case 'app':
      return t('manual.app', { name })
    case 'launcher':
      return t('manual.launcher', { name })
    case 'unknown':
      return t('manual.unknown', { name })
    default:
      return t('manual.unsupported', { name })
  }
}
