// A bookmark another synced computer has with a different host key, and an item automatic sync
// left out (#10786).

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConfigSyncState } from '@shared/config-sync'
import type { ManagedSshServer } from '@shared/ssh-vault'
import { applyLanguage } from '@renderer/lib/i18n'
import { SshSyncedKeyNotice } from '@renderer/features/settings/ssh-servers/ssh-synced-key'
import { SyncPausedItemsRow } from '@renderer/features/settings/sync-section'
import { useConfigSyncStore } from '@renderer/stores/config-sync'

const HERE = `SHA256:${'A'.repeat(43)}`
const THERE = `SHA256:${'B'.repeat(43)}`
const server = {
  id: 'one',
  alias: 'build-box',
  host: '192.0.2.10',
  hostKey: { algorithm: 'ssh-ed25519', fingerprint: HERE, verifiedAt: 1 },
} as ManagedSshServer

function syncState(over: Partial<ConfigSyncState>): void {
  const conflict = {
    id: 'conflict-one',
    itemId: 'ssh-bookmark:one',
    remoteDeviceName: 'Other computer',
    hostKeys: { local: HERE, remote: THERE },
  }
  const state = { status: 'idle', conflicts: [conflict], ...over } as unknown as ConfigSyncState
  useConfigSyncStore.setState({ state, busy: null })
}

afterEach(() => {
  cleanup()
  useConfigSyncStore.setState({ state: null })
})

describe('the host key of another synced computer', () => {
  it.each([
    ['Keep this computer’s', 'local'],
    ['Use the other one', 'remote'],
  ])('shows both and lets the user choose: %s', async (label, strategy) => {
    applyLanguage('en')
    const resolveConflict = vi.fn(async () => {})
    useConfigSyncStore.setState({ resolveConflict })
    syncState({})
    const { container } = render(<SshSyncedKeyNotice server={server} />)
    expect(container.textContent).toContain(HERE)
    expect(container.textContent).toContain(THERE)
    expect(container.textContent).toContain('Other computer')
    await act(async () => fireEvent.click(screen.getByText(label)))
    expect(resolveConflict).toHaveBeenCalledWith('conflict-one', strategy)
  })

  it('says nothing about other servers, or once the same key is trusted here', () => {
    syncState({})
    const { container, rerender } = render(<SshSyncedKeyNotice server={{ ...server, id: 'two' }} />)
    expect(container.innerHTML).toBe('')
    const hostKey = { ...server.hostKey!, fingerprint: THERE }
    rerender(<SshSyncedKeyNotice server={{ ...server, hostKey }} />)
    expect(container.innerHTML).toBe('')
  })
})

describe('an item left out of automatic sync', () => {
  it('is named, and goes on with the next sync by hand', async () => {
    applyLanguage('en')
    const syncNow = vi.fn(async () => {})
    useConfigSyncStore.setState({ syncNow })
    syncState({ pausedItems: ['build-box'] })
    const { container } = render(<SyncPausedItemsRow />)
    expect(container.textContent).toContain('build-box')
    await act(async () => fireEvent.click(screen.getByText('Sync now')))
    expect(syncNow).toHaveBeenCalled()
  })

  it('is not mentioned when there is none, or the host does not tell', () => {
    syncState({})
    expect(render(<SyncPausedItemsRow />).container.innerHTML).toBe('')
  })
})
