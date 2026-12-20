// Registry of active teardown callbacks for the currently mounted web view (app root, pairing page,
// HostLink, WebDataLane). Invoked synchronously when the browser lock screen engages so all live
// connections are severed and the DOM is unmounted before the lock screen renders.

type Teardown = () => void

const teardowns = new Set<Teardown>()
let appMounted = false

export function registerWebTeardown(fn: Teardown): () => void {
  teardowns.add(fn)
  return () => {
    teardowns.delete(fn)
  }
}

export function markWebAppMounted(): void {
  appMounted = true
}

export function hasWebAppMounted(): boolean {
  return appMounted
}

export function runWebTeardown(): void {
  const callbacks = [...teardowns]
  teardowns.clear()
  for (const fn of callbacks) {
    try {
      fn()
    } catch (error) {
      console.error('Error during web lock teardown', error)
    }
  }
}
