// What the model menus say where a model has no effort levels to pick from: that it has none, or
// that only a session can tell them.

import type { TFunction } from 'i18next'
import type { AgentOptions } from '@shared/agent-host'
import { providerLevelsUnknown, type EffortProvider } from '@shared/provider-start-levels'
import type { HarnessId, SessionProviderView } from '@shared/thread'

export interface EffortNote {
  text: string
  hint: string
}

export function effortUnavailableNote(
  t: TFunction<'composer'>,
  harnessId: HarnessId | null,
  provider:
    | { view: SessionProviderView | null | undefined; record: EffortProvider | undefined }
    | null
    | undefined,
  options: AgentOptions | undefined,
): EffortNote {
  return providerLevelsUnknown(harnessId, provider?.view, provider?.record, options)
    ? { text: t('controls.effortUnknown'), hint: t('controls.effortUnknownHint') }
    : { text: t('controls.effortUnsupported'), hint: t('controls.effortUnsupportedHint') }
}
