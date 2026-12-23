import { copyText } from './copy-text'

/**
 * Copies the path and says so, where the desktop app shows its own files in the file manager: a
 * host reached over the channel keeps its files where this device cannot show them.
 */
export async function copyPath(path: string): Promise<void> {
  const copied = await copyText(path)
  const [{ toast }, { i18n }] = await Promise.all([
    import('@renderer/components/ui/toast'),
    import('@renderer/lib/i18n'),
  ])
  if (copied) toast(i18n.t('web:copiedPath', { path }))
  else toast(i18n.t('common:copyFailed'), undefined, { tone: 'warning' })
}
