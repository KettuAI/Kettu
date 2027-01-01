import { Archive03Icon } from '@hugeicons/core-free-icons'
import type { ToastId } from '@renderer/components/affect/toaster'
import {
  namedTitle,
  toast,
  undoToast,
  type NamedTitle,
  type ToastTitle,
} from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'

/** What one archive put away. */
export interface Archived {
  /** What its toast says while it stands alone, such as “Archived “Fix the login””. */
  title: ToastTitle
  sessions?: readonly string[]
  tasks?: readonly string[]
  /** Brings them back and resolves to what went wrong. */
  restore: () => Promise<readonly unknown[]>
}

/** The archives whose one toast is up, which its Undo brings back together. */
let batch: { toastId: ToastId; archives: readonly Archived[] } | null = null

/** “Archived 3 sessions”, with the number standing out. */
export function countTitle(say: (count: number) => string, count: number): ToastTitle {
  const text = say(count)
  const at = text.indexOf(String(count))
  if (at < 0) return text
  const end = at + String(count).length
  return { parts: [text.slice(0, at), text.slice(at, end), text.slice(end)] }
}

/** “Archived “Fix the login””, with the name standing out. */
export const archivedTitle = (name: string): NamedTitle =>
  namedTitle((title) => i18n.t('sidebar:row.archived', { title }), name)

/** What the toast of several archives says: how many sessions, or items with tasks among them. */
function sumTitle(archives: readonly Archived[]): ToastTitle {
  const sessions = new Set(archives.flatMap((archived) => archived.sessions ?? []))
  const tasks = new Set(archives.flatMap((archived) => archived.tasks ?? []))
  return tasks.size === 0
    ? countTitle((count) => i18n.t('sidebar:row.archivedCount', { count }), sessions.size)
    : countTitle(
        (count) => i18n.t('sidebar:row.archivedItems', { count }),
        sessions.size + tasks.size,
      )
}

/**
 * Says what was archived, with an Undo that brings it back. An archive while the toast of others
 * is still up adds up in that one, wherever each was made, and Undo brings all of them back. One
 * that skipped or failed to archive something has more to say, so its caller gives it its own.
 */
export function archivedToast(archived: Archived): void {
  const archives = [...(batch?.archives ?? []), archived]
  const forget = () => {
    if (batch?.toastId === toastId) batch = null
  }
  const toastId = undoToast(
    { title: archives.length === 1 ? archived.title : sumTitle(archives) },
    {
      label: i18n.t('sidebar:row.undo'),
      onClick: () => {
        forget()
        void Promise.all(archives.map(({ restore }) => restore())).then((results) => {
          const failed = results.flat()
          if (failed.length > 0) toast(errorMessage(failed[0]), undefined, { tone: 'warning' })
        })
      },
    },
    {
      ...(batch && { id: batch.toastId }),
      duration: 6000,
      icon: Archive03Icon,
      onDismiss: forget,
    },
  )
  batch = { toastId, archives }
}

/** Says a Bot's chat was archived; `next` names the one that became the default in its place. */
export function archivedChatToast(chat: {
  sessionId: string
  name: string
  next: string | null
  restore: () => Promise<unknown>
}): void {
  const { sessionId, name, next, restore } = chat
  archivedToast({
    title:
      next === null
        ? namedTitle((title) => i18n.t('bots:chats.archivedToast', { title }), name)
        : i18n.t('bots:chats.archivedDefaultToast', { title: name, next }),
    sessions: [sessionId],
    restore: () =>
      restore().then(
        () => [],
        (error: unknown) => [error],
      ),
  })
}
