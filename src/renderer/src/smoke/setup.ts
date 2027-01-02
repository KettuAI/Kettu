// The render smoke tests' page: a `window.kettu` whose requests never answer, so every view
// mounts with what the stores hold and shows its loading state for anything it asks main or a
// host for. These tests prove that each view mounts, not what it shows, and no made-up answer can
// leak into a view's state and fail it in a way a real answer never would.

import { configure } from '@testing-library/react'

type Namespace = ((...args: unknown[]) => unknown) & Record<PropertyKey, unknown>

const pending = new Promise<never>(() => {})

/** What a call returns: a request that stays pending, and an unsubscribe for a listener. */
function answer(): unknown {
  return Object.assign((): void => {}, {
    then: pending.then.bind(pending),
    catch: pending.catch.bind(pending),
    finally: pending.finally.bind(pending),
  })
}

/** A namespace of the API: every member is another one, and calling one makes a request. */
function namespace(): Namespace {
  const members = new Map<PropertyKey, Namespace>()
  return new Proxy((() => answer()) as Namespace, {
    get(_target, key) {
      // Not a promise itself, or awaiting the namespace would call `then`.
      if (key === 'then' || typeof key === 'symbol') return undefined
      let member = members.get(key)
      if (!member) members.set(key, (member = namespace()))
      return member
    },
  })
}

// Optional flags of the API mark the web clients; left undefined, the page is the desktop app's.
const kettu = new Proxy(
  {
    platform: 'darwin',
    client: 'desktop',
    systemLocale: 'en',
    hostPlatform: () => 'darwin',
    hosted: undefined,
    relayPage: undefined,
    clientVersion: undefined,
    webLock: undefined,
    // The main window's page, with no session in a window of its own: the launch waits to know.
    sessionWindows: { own: null, list: () => Promise.resolve([]), onChanged: answer },
    tabWindows: { own: null, list: () => Promise.resolve([]), onChanged: answer },
  } as Record<PropertyKey, unknown>,
  {
    get(known, key) {
      if (key in known) return known[key]
      if (key === 'then' || typeof key === 'symbol') return undefined
      return namespace()
    },
  },
)

Object.defineProperty(window, 'kettu', { value: kettu, configurable: true })

// What happy-dom leaves out and the views call while mounting.
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}

// `waitFor` and the `findBy` queries wait as long as the other tests' waits do.
configure({ asyncUtilTimeout: 10_000 })
