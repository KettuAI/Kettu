// The switch that lets through the pictures and previews whose address seems to carry something.

import { DEFAULT_SETTINGS } from '@shared/settings'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { useSettingsStore } from '@renderer/stores/settings-store'

export function useLoadsRiskyLinks(): boolean {
  return useSettingsStore(
    (s) => s.settings.thread.loadRiskyLinks ?? DEFAULT_SETTINGS.thread.loadRiskyLinks,
  )
}

async function setLoadsRiskyLinks(loadRiskyLinks: boolean): Promise<boolean> {
  try {
    await useSettingsStore.getState().update({ thread: { loadRiskyLinks } })
    return true
  } catch (error) {
    toast(errorMessage(error), undefined, { tone: 'warning' })
    return false
  }
}

/** From now on nothing asks, here and in Settings. */
export async function alwaysLoadRiskyLinks(): Promise<void> {
  if (!(await setLoadsRiskyLinks(true))) return
  toast(i18n.t('session:riskyLinks.allowed'), {
    label: i18n.t('common:actions.undo'),
    onClick: () => void setLoadsRiskyLinks(false),
  })
}

const MAX_SITE = 48

/** A site's name for a sentence: a long one is cut at its start, since its end says whose it is. */
export function siteInWords(url: string): string {
  const host = URL.parse(url)?.hostname ?? ''
  return host.length > MAX_SITE ? `…${host.slice(1 - MAX_SITE)}` : host
}
