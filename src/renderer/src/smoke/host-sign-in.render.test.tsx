import type { ReactElement } from 'react'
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
  const mount = (view: ReactElement) => {
    vi.spyOn(platform, 'isWeb', 'get').mockReturnValue(isWeb)
    vi.spyOn(platform, 'isHosted', 'get').mockReturnValue(isHosted)
    useAccountStore.setState({ status: SIGNED_OUT })
    render(view)
  }
  const sentToHost = () => screen.queryByText(/kettu login/) !== null

  it('is offered on the Cloud Sync card only where it can work', () => {
    mount(<SyncFreeHeroCard />)
    expect(screen.queryByRole('button', { name: 'Sign in to Kettu' }) !== null).toBe(offered)
    expect(sentToHost()).toBe(!offered)
  })

  // The row's own button sits in a protected surface's shadow root, out of a query's reach.
  it('is left to the host on the account row only where it cannot work', () => {
    mount(<AccountRow />)
    expect(sentToHost()).toBe(!offered)
  })
})
