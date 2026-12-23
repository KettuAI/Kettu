import { toast } from '@renderer/components/ui/toast'
import { copyText } from './copy-text'
import { i18n } from './i18n'

/** Copies text and runs `done` once it is copied; says so when the browser allows no copy. */
export async function copyOrTell(text: string, done?: () => void): Promise<boolean> {
  const copied = await copyText(text)
  if (copied) done?.()
  else toast(i18n.t('common:copyFailed'), undefined, { tone: 'warning' })
  return copied
}

/** Copies text to the clipboard and shows a toast with the result. */
export function copyWithToast(text: string, done: string): void {
  void copyOrTell(text, () => toast(done))
}
