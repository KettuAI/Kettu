import { beforeEach, expect, it } from 'vitest'
import { openMarketInbox } from '@renderer/features/marketplace/needs-inbox-store'
import { LOCAL_SCOPE, scopeOfHost } from '@renderer/stores/host-scope'
import { useHostsStore, type OtherHost } from '@renderer/stores/hosts'
import { openMarketplace, useViewStore } from '@renderer/stores/view'

const host = (id: string) =>
  ({ id, name: id, connection: { state: 'connected' } }) as unknown as OtherHost

const query = (hostId: string | null) => scopeOfHost(hostId).useMarketplaceStore.getState().query

beforeEach(() => {
  useHostsStore.setState({ status: null, kept: [host('picked'), host('pinned'), host('other')] })
  useViewStore.setState({ hostFilter: 'picked' })
  LOCAL_SCOPE.useMarketplaceStore.setState({ query: 'notes' })
  for (const id of ['picked', 'pinned', 'other']) {
    scopeOfHost(id).useMarketplaceStore.setState({ query: 'notes' })
  }
})

it.each([undefined, 'pinned'])(
  'clears the search of the picked computer on the way to Installed (pin: %s)',
  (hostId) => {
    openMarketplace({ tab: 'mcp', ...(hostId ? { hostId } : {}) })
    openMarketInbox()
    expect(useViewStore.getState().main).toMatchObject({ kind: 'marketplace', tab: 'installed' })
    expect(query(null)).toBe('')
    expect(query('picked')).toBe('')
    expect(query('pinned')).toBe(hostId ? '' : 'notes')
    expect(query('other')).toBe('notes')
  },
)
