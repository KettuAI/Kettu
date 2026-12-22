import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SIGNED_OUT } from '@shared/account'
import { AccountRow } from '@renderer/features/settings/account-section'
import { SyncFreeHeroCard } from '@renderer/features/settings/sync-section'
import * as platform from '@renderer/lib/platform'
import { useAccountStore } from '@renderer/stores/account'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

// Where a sign-in may start: a self-hosted page has none, so its button would lead nowhere.
describe.each([
  { client: 'desktop app', isWeb: false, isHosted: false, offered: true },
  { client: 'hosted web client', isWeb: true, isHosted: true, offered: true },
  { client: 'self-hosted web client', isWeb: true, isHosted: false, offered: false },
])('signing in from the $client', ({ isWeb, isHosted, offered }) => {
  it.each([
    { place: 'Cloud Sync card', View: SyncFreeHeroCard },
    { place: 'account row', View: AccountRow },
  ])('is offered on the $place only where it can work', ({ View }) => {
    vi.spyOn(platform, 'isWeb', 'get').mockReturnValue(isWeb)
    vi.spyOn(platform, 'isHosted', 'get').mockReturnValue(isHosted)
    useAccountStore.setState({ status: SIGNED_OUT })
    render(<View />)
    expect(screen.queryByRole('button', { name: /^Sign in/ }) !== null).toBe(offered)
    expect(screen.queryByText(/kettu login/) === null).toBe(offered)
  })
})
