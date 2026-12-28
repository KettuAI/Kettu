// Cloud and onboarding state helpers shared across desktop, host, and renderer processes.

import type { OnboardingState, SettingsFile } from './settings'

/**
 * Whether this computer may read the public Kettu Marketplace catalog: always when Kettu cloud
 * is on, or in Local mode when the user turned on the anonymous read-only catalog switch.
 */
export function marketplaceCatalogEnabled(
  cloud: Partial<SettingsFile['cloud']> | undefined,
): boolean {
  if (!cloud) return true
  return cloud.enabled !== false || cloud.marketplaceCatalog === true
}

/**
 * Whether the desktop user has chosen Local or Account mode during first-run onboarding (or
 * already completed onboarding). While false, the desktop app must not contact Kettu's servers
 * or check for updates.
 */
export function isOnboardingModeSelected(
  onboarding: Partial<OnboardingState> | undefined,
): boolean {
  if (!onboarding) return true
  return onboarding.done === true || onboarding.step === 'sign-in' || onboarding.step === 'agents'
}

/**
 * Effective Kettu cloud state for the desktop app: only active once a mode has been selected in
 * onboarding (or onboarding is done) and `cloud.enabled` is true.
 */
export function effectiveDesktopCloudEnabled(
  settings: Pick<SettingsFile, 'cloud' | 'onboarding'>,
): boolean {
  return isOnboardingModeSelected(settings.onboarding) && settings.cloud.enabled
}

/**
 * Effective public Marketplace catalog state for the desktop app: stays off until onboarding
 * selects a mode, then follows `marketplaceCatalogEnabled`.
 */
export function effectiveDesktopMarketplaceCatalogEnabled(
  settings: Pick<SettingsFile, 'cloud' | 'onboarding'>,
): boolean {
  return isOnboardingModeSelected(settings.onboarding) && marketplaceCatalogEnabled(settings.cloud)
}
