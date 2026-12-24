import { broadcast } from './events'
import type { SafeIpcHandle } from './native-plugins/ipc'
import { onUnreadFiles, retryUnread, unreadFiles } from './unread-files'

export function registerUnreadFilesIpc(handle: SafeIpcHandle): void {
  handle('unread-files:list', 0, () => unreadFiles())
  handle('unread-files:retry', 0, () => retryUnread())
  onUnreadFiles((names) => broadcast('unread-files:changed', names))
}
