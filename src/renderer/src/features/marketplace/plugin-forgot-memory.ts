import type { HostEvent } from '@shared/agent-host'
import { toast, undoToast } from '@renderer/components/ui/toast'
import { hostAt } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { memoryErrorText } from '@renderer/lib/memory-errors'

/** What the open notice of each plugin tells of, by host and plugin. */
const shown = new Map<string, { undo: string[]; title: string }>()

/** Says that a plugin removed a memory entry, with Undo, one notice for all it removes at once. */
export function pluginForgotMemory(
  event: Extract<HostEvent, { type: 'memory.forgotten' }>,
  hostId: string | null,
): void {
  const { plugin, title } = event
  const id = `memory-forgotten:${hostId ?? ''}:${plugin}`
  const notice = { undo: [...(shown.get(id)?.undo ?? []), event.undo], title }
  shown.set(id, notice)
  const count = notice.undo.length
  undoToast(
    {
      title: i18n.t('settings:memory.forgotten', { count, plugin }),
      ...(count === 1 ? { description: title } : {}),
    },
    { label: i18n.t('common:actions.undo'), onClick: () => void undoAll(notice.undo, hostId) },
    {
      id,
      onDismiss: () => {
        if (shown.get(id) === notice) shown.delete(id)
      },
    },
  )
}

async function undoAll(ids: readonly string[], hostId: string | null): Promise<void> {
  try {
    const results = await Promise.all(ids.map((undo) => hostAt(hostId, 'memory.undo', { undo })))
    const failed = results.find((result) => result !== 'undone')
    if (failed) toast(i18n.t(`settings:memory.errors.${failed}`), undefined, { tone: 'warning' })
  } catch (error) {
    toast(memoryErrorText(error), undefined, { tone: 'warning' })
  }
}
