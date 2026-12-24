import { SETTINGS_FILE_NAME } from '@shared/unread-files'
import { dismissToast, showToast, toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'

let trying = false
let shown: { id: ReturnType<typeof showToast>; key: string } | null = null

/** Shows one lasting notice for the files that could not be read, and none once they all are. */
function show(names: readonly string[]): void {
  const key = names.join()
  if (shown?.key === key) return
  if (shown) dismissToast(shown.id)
  shown = null
  if (names.length === 0) return
  const settings = names.includes(SETTINGS_FILE_NAME)
  const id = showToast(
    i18n.t(settings ? 'unread.settings' : 'unread.files', { ns: 'shell' }),
    {
      label: i18n.t('actions.retry', { ns: 'common' }),
      onClick: () => void retry(),
    },
    {
      tone: 'warning',
      description: settings
        ? i18n.t('unread.settingsKept', { ns: 'shell' })
        : i18n.t('unread.filesKept', { ns: 'shell', files: names.join(', ') }),
      duration: Infinity,
    },
  )
  shown = { id, key }
}

async function retry(): Promise<void> {
  // The action closed the notice, so whatever is left is shown anew.
  shown = null
  trying = true
  try {
    const left = (await window.kettu.unreadFiles?.retry()) ?? []
    if (left.length === 0) {
      toast(i18n.t('unread.read', { ns: 'shell' }), undefined, { tone: 'success' })
    }
    show(left)
  } catch (error) {
    toast(errorMessage(error))
  } finally {
    trying = false
  }
}

/** Tells the user of Kettu's own files that could not be read, now and as that changes. */
export async function watchUnreadFiles(): Promise<void> {
  const api = window.kettu.unreadFiles
  if (!api) return
  // While trying again, the files read one after the other and only the end counts.
  api.onChanged((names) => {
    if (!trying) show(names)
  })
  show(await api.list().catch(() => []))
}
