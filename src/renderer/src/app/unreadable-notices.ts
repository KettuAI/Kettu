import type { UnreadableNotice } from '@shared/unreadable'
import { toast } from '@renderer/components/ui/toast'
import { basename } from '@renderer/lib/format'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { resolveHostLabel } from '@renderer/stores/hosts'

function show(hostId: string | null, notice: UnreadableNotice): void {
  const { kind, entries, copy, untouched } = notice
  const title =
    entries === null
      ? i18n.t(`unreadable.${kind}.whole`, { ns: 'shell' })
      : i18n.t(`unreadable.${kind}.entries`, { ns: 'shell', count: entries })
  const local = hostId === null && !isWeb
  // The toast cuts a long path before the file's name, which its button makes up for.
  const kept = untouched
    ? local
      ? i18n.t('unreadable.untouchedName', { ns: 'shell', name: basename(copy) })
      : i18n.t('unreadable.untouched', { ns: 'shell', path: copy })
    : local
      ? i18n.t('unreadable.copyName', { ns: 'shell', name: basename(copy) })
      : i18n.t('unreadable.copy', { ns: 'shell', path: copy })
  toast(
    hostId === null ? title : `${resolveHostLabel(hostId)}: ${title}`,
    local
      ? {
          label: i18n.t('unreadable.show', { ns: 'shell' }),
          onClick: () => {
            window.kettu.shell.showItem(copy).catch((error: unknown) => toast(errorMessage(error)))
          },
        }
      : undefined,
    { tone: 'warning', description: kept, duration: Infinity },
  )
}

/** Tells the user, once for each, of the host's files that did not read whole. */
export async function showUnreadableNotices(hostId: string | null): Promise<void> {
  try {
    const notices = await hostAt(hostId, 'sessions.unreadable', {})
    if (notices.length === 0) return
    for (const notice of notices) show(hostId, notice)
    await hostAt(hostId, 'sessions.unreadable', { seen: notices.map((notice) => notice.id) })
  } catch {
    // A host before 0.1.98 has none; any other is asked again with the next connection.
  }
}
