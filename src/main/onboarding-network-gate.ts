// Desktop-only onboarding network gate: keeps Kettu service traffic and background checks
// deferred until the user chooses Local or Account mode, and tracks transitions for immediate
// catch-up once a mode is selected.

import type { Session } from 'electron'
import type { AccountFetch } from '@shared/account-api'
import { guardKettuFetch, isKettuServiceUrl } from '@shared/kettu-hosts'
import {
  effectiveDesktopCloudEnabled,
  effectiveDesktopMarketplaceCatalogEnabled,
  isOnboardingModeSelected,
  type SettingsFile,
} from '@shared/settings'
import { refuseRequests } from './request-filter'

export interface OnboardingSettingsTransition {
  nextModeSelected: boolean
  modeSelectionChanged: boolean
  modeJustSelected: boolean
  nextCloudOn: boolean
  effectiveCloudChanged: boolean
}

export interface DesktopAccountGateTarget {
  status: () => { state: string }
  signOut: () => Promise<unknown>
  cancelSignIn: () => void
  check: () => Promise<unknown>
  syncClientName: () => Promise<unknown>
}

export interface SessionFetchOptions {
  extraUrls?: readonly string[]
  publicMarketplace?: boolean
}

type SessionFetch = (url: string, init?: RequestInit) => Promise<Response>

export interface DesktopNetworkGate {
  modeSelected: () => boolean
  cloudOn: () => boolean
  marketCatalogOn: () => boolean
  /** Blocks Electron session requests to Kettu services while onboarding mode is unselected. */
  guardSessions: (targets: readonly Session[]) => void
  /** Check the current network policy synchronously before invoking the supplied operation. */
  guardFetch: (send: AccountFetch, options?: SessionFetchOptions) => SessionFetch
  sessionFetch: (
    target: Session,
    ready?: () => Promise<void>,
    options?: SessionFetchOptions,
  ) => SessionFetch
  /** Advances the tracked onboarding/cloud state and reports what transitioned. */
  observeChange: (next: SettingsFile) => OnboardingSettingsTransition
}

export function createDesktopNetworkGate(
  getSettings: () => SettingsFile,
  accountBase: string,
): DesktopNetworkGate {
  const modeSelected = (): boolean => isOnboardingModeSelected(getSettings().onboarding)
  const cloudOn = (): boolean => effectiveDesktopCloudEnabled(getSettings())
  const marketCatalogOn = (): boolean => effectiveDesktopMarketplaceCatalogEnabled(getSettings())

  const guardFetch = (send: AccountFetch, options?: SessionFetchOptions): SessionFetch => {
    const guarded = guardKettuFetch(
      send,
      cloudOn,
      options?.extraUrls,
      options?.publicMarketplace ? { publicMarketplace: marketCatalogOn } : undefined,
    )
    return (url, init = {}) => guarded(url, init)
  }

  let lastModeSelected = modeSelected()
  let lastCloudOn = cloudOn()

  return {
    modeSelected,
    cloudOn,
    marketCatalogOn,
    guardSessions(targets) {
      for (const target of targets) {
        refuseRequests(
          target,
          (details) => !modeSelected() && isKettuServiceUrl(details.url, [accountBase]),
        )
      }
    },
    guardFetch,
    sessionFetch(target, ready, options) {
      // No await between the final policy check and Electron's fetch.
      const send = guardFetch(
        (url, init) => target.fetch(url, init) as unknown as Promise<Response>,
        options,
      )
      if (!ready) return send
      return guardFetch(async (url, init) => {
        await ready()
        return send(url, init)
      }, options)
    },
    observeChange(next) {
      const nextModeSelected = isOnboardingModeSelected(next.onboarding)
      const modeSelectionChanged = nextModeSelected !== lastModeSelected
      const modeJustSelected = !lastModeSelected && nextModeSelected
      lastModeSelected = nextModeSelected

      const nextCloudOn = effectiveDesktopCloudEnabled(next)
      const effectiveCloudChanged = nextCloudOn !== lastCloudOn
      lastCloudOn = nextCloudOn

      return {
        nextModeSelected,
        modeSelectionChanged,
        modeJustSelected,
        nextCloudOn,
        effectiveCloudChanged,
      }
    },
  }
}

/**
 * Reconciles the stored account when cloud or onboarding mode changes.
 * Leaves any stored account untouched and offline while mode is still undecided; signs out once
 * Local mode is explicitly active, and triggers an immediate catch-up check when Account mode
 * becomes effective.
 */
export function reconcileDesktopAccountChange(
  account: DesktopAccountGateTarget,
  next: SettingsFile,
  transition: OnboardingSettingsTransition,
): void {
  if (
    transition.nextModeSelected &&
    !next.cloud.enabled &&
    account.status().state !== 'signed-out'
  ) {
    void account.signOut()
  } else if (!transition.nextCloudOn && account.status().state === 'signing-in') {
    account.cancelSignIn()
  }
  if (transition.nextCloudOn) {
    if (transition.effectiveCloudChanged) void account.check()
    void account.syncClientName()
  }
}
