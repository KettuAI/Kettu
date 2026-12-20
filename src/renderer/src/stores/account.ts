import { create } from 'zustand'
import type { AccountStatus } from '@shared/account'

/** Minimum gap between automatic account refreshes triggered by window focus. */
export const FOCUS_CHECK_COOLDOWN_MS = 10 * 60_000

interface AccountStore {
  /** What main has; null until the first read. */
  status: AccountStatus | null
  /** Timestamp when a browser sign-in flow completed in this window; cleared on sign-out. */
  signedInAt: number | null
}

export const useAccountStore = create<AccountStore>()(() => ({ status: null, signedInAt: null }))

let lastCheckedAt = 0
let inFlightCheck: Promise<void> | null = null

function shouldRecordCheck(status: AccountStatus): boolean {
  return status.state !== 'signed-in' || !status.refreshProblem
}

async function take(
  call: () => Promise<AccountStatus>,
  what: string,
): Promise<AccountStatus | null> {
  try {
    const status = await call()
    const prev = useAccountStore.getState()
    const signedInAt =
      status.state === 'signed-in'
        ? prev.status?.state === 'signing-in'
          ? Date.now()
          : prev.signedInAt
        : null
    useAccountStore.setState({ status, signedInAt })
    return status
  } catch (error) {
    console.error(`Could not ${what}`, error)
    return null
  }
}

/**
 * Reads the status and follows main's changes, then reads the account from the service, at start,
 * on network recovery, and on window focus (throttled by {@link FOCUS_CHECK_COOLDOWN_MS}) so the
 * sidebar's row stays current without polling on every rapid window switch. Called once at
 * bootstrap.
 */
export async function initAccount(): Promise<void> {
  window.kettu.account.onChanged((status) => {
    const prevState = useAccountStore.getState()
    const prev = prevState.status
    const prevId = prev?.state === 'signed-in' ? prev.account.id : null
    const nextId = status.state === 'signed-in' ? status.account.id : null
    if (prevId !== nextId) lastCheckedAt = 0
    const signedInAt =
      status.state === 'signed-in'
        ? prev?.state === 'signing-in'
          ? Date.now()
          : prevState.signedInAt
        : null
    useAccountStore.setState({ status, signedInAt })
  })
  window.addEventListener('focus', () => {
    if (Date.now() - lastCheckedAt < FOCUS_CHECK_COOLDOWN_MS) return
    void checkAccount()
  })
  window.addEventListener('online', () => void checkAccount())
  await take(() => window.kettu.account.status(), 'read the account')
  await checkAccount()
}

/** Reads the account from the service again, as when Settings › Account shows. */
export function checkAccount(): Promise<void> {
  if (inFlightCheck) return inFlightCheck
  inFlightCheck = (async () => {
    const status = await take(() => window.kettu.account.check(), 'check the account')
    if (status && shouldRecordCheck(status)) {
      lastCheckedAt = Date.now()
    } else {
      lastCheckedAt = 0
    }
  })().finally(() => {
    inFlightCheck = null
  })
  return inFlightCheck
}

export async function signIn(): Promise<void> {
  lastCheckedAt = 0
  await take(() => window.kettu.account.signIn(), 'start signing in')
}

export async function cancelSignIn(): Promise<void> {
  await take(() => window.kettu.account.cancelSignIn(), 'cancel signing in')
}

export async function signOut(): Promise<void> {
  lastCheckedAt = 0
  await take(() => window.kettu.account.signOut(), 'sign out')
}
