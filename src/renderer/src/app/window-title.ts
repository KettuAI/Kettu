import { hostOfPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { ownSession, ownTab } from '@renderer/lib/window-role'
import { otherHosts, useHostsStore } from '@renderer/stores/hosts'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { useTabTitle } from '@renderer/stores/tab-windows'
import { useViewStore } from '@renderer/stores/view'

/**
 * The window's title: Kettu, with the other host the session in front is on before it. A session's
 * own window has the session's name, and a tab's the tab's, which tell them from the others in the
 * system's lists.
 */
export function windowTitle(): string {
  if (ownTab()) return useTabTitle.getState() || 'Kettu'
  const own = ownSession()
  const shown = own && useSessionsStore.getState().byId[own.sessionId]
  if (shown) return sessionTitle(shown)
  const { main, settings } = useViewStore.getState()
  if (settings.open || main.kind !== 'session') return 'Kettu'
  const summary = useSessionsStore.getState().byId[main.sessionId]
  const hostId = summary ? hostOfPath(summary.projectPath) : null
  const host = hostId && otherHosts(useHostsStore.getState()).find((h) => h.id === hostId)
  return host ? i18n.t('windowTitle.onHost', { host: host.name }) : 'Kettu'
}

/** Keeps the window's title, which the system's window lists show, naming the host. */
export function followWindowTitle(): void {
  const update = () => {
    const title = windowTitle()
    if (document.title !== title) document.title = title
  }
  useViewStore.subscribe(update)
  useSessionsStore.subscribe(update)
  useHostsStore.subscribe(update)
  useTabTitle.subscribe(update)
  update()
}
