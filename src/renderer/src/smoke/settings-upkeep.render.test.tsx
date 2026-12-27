// Settings blocks that show what the host last answered: what they show has to follow the latest
// read or action, never an earlier one.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IdleReleaseState } from '@shared/idle-release'
import type { StorageCleanResult, StorageScanResult } from '@shared/storage-cleanup'
import { StorageGroup } from '@renderer/features/settings/storage-section'
import { SettingsContent } from '@renderer/features/settings/settings-page'
import { applyLanguage } from '@renderer/lib/i18n'
import { HostScopeContext, LOCAL_SCOPE } from '@renderer/stores/host-scope'
import { useIdleReleaseStore } from '@renderer/stores/idle-release'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { openSettings } from '@renderer/stores/view'
import { seedStores, settle } from './fixtures'

beforeEach(() => {
  applyLanguage('en')
  seedStores()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const MB = 1024 * 1024

const scanOf = (cacheBytes: number): StorageScanResult => ({
  scannedAt: 1,
  totalBytes: cacheBytes + 10 * MB,
  cleanableBytes: cacheBytes,
  protectedBytes: 10 * MB,
  categories: [
    { id: 'threads', bytes: 10 * MB, fileCount: 1, protected: true, cleanable: false },
    {
      id: 'caches',
      bytes: cacheBytes,
      fileCount: cacheBytes > 0 ? 1 : 0,
      protected: false,
      cleanable: true,
    },
  ],
})

const cleaned = (left: number, error?: string): StorageCleanResult => ({
  cleanedAt: 2,
  freedBytes: 4 * MB,
  removedFiles: 1,
  items: [
    {
      id: 'caches',
      beforeBytes: left + 4 * MB,
      afterBytes: left,
      freedBytes: 4 * MB,
      removedFiles: 1,
      ok: error === undefined,
      ...(error === undefined ? {} : { error }),
    },
  ],
  scan: scanOf(left),
})

/** The storage group over a host whose answers the test sets. */
async function mountStorage() {
  const scan = vi.fn<() => Promise<StorageScanResult>>().mockResolvedValue(scanOf(8 * MB))
  const clean = vi.fn<() => Promise<StorageCleanResult>>()
  const api = { ...LOCAL_SCOPE.api, storage: { scan, clean } }
  const { container } = render(
    <HostScopeContext value={{ ...LOCAL_SCOPE, api }}>
      <StorageGroup />
    </HostScopeContext>,
  )
  await settle()
  const press = async (name: RegExp) => {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name }))
    })
    await settle()
  }
  return {
    scan,
    clean,
    rescan: () => press(/rescan/i),
    cleanUp: () => press(/^safe cleanup/i),
    summary: () => container.querySelector('[data-setting-row="storage"]')?.textContent ?? '',
  }
}

describe('Settings › storage', () => {
  it('drops the error of the scan before once a cleanup starts (#9503)', async () => {
    const storage = await mountStorage()
    storage.scan.mockRejectedValueOnce(new Error('scan broke'))
    await storage.rescan()
    expect(screen.getByRole('alert').textContent).toBe('scan broke')

    storage.clean.mockResolvedValueOnce(cleaned(0))
    await storage.cleanUp()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('drops the error of the cleanup before once a scan starts (#9503)', async () => {
    const storage = await mountStorage()
    storage.clean.mockResolvedValueOnce(cleaned(4 * MB, 'clean broke'))
    await storage.cleanUp()
    expect(screen.getByRole('alert').textContent).toContain('clean broke')

    await storage.rescan()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows what the latest scan found instead of what was freed before it (#9504)', async () => {
    const storage = await mountStorage()
    const before = storage.summary()
    storage.clean.mockResolvedValueOnce(cleaned(0))
    await storage.cleanUp()
    const freed = storage.summary()
    expect(freed).toContain('Freed')

    // A scan that fails has nothing newer to show.
    storage.scan.mockRejectedValueOnce(new Error('scan broke'))
    await storage.rescan()
    expect(storage.summary()).toContain('Freed')

    await storage.rescan()
    expect(storage.summary()).toBe(before)
  })
})

describe('Settings › idle sessions', () => {
  it('reads the memory state each time the page opens (#9501)', async () => {
    const stateOf = (memory: 'plenty' | 'tight'): IdleReleaseState => ({
      memory,
      rule: { outOfView: 15, inView: 30, limit: 5, now: false },
      fallback: [],
    })
    let memory: 'plenty' | 'tight' = 'plenty'
    const load = vi.fn(async () => {
      useIdleReleaseStore.setState({ byHost: { '': stateOf(memory) } })
    })
    useIdleReleaseStore.setState({ byHost: {}, load })

    openSettings('agents')
    render(<SettingsContent />)
    await settle()
    expect(load).toHaveBeenCalledTimes(1)
    expect(screen.getByText(/Memory is plentiful/)).toBeTruthy()

    act(() => openSettings('general'))
    await settle()
    // No agent runs, so the host says nothing of the change.
    memory = 'tight'
    act(() => openSettings('agents'))
    await settle()
    expect(load).toHaveBeenCalledTimes(2)
    expect(screen.getByText(/Memory is tight/)).toBeTruthy()
  })

  it('reveals configurable idle compaction parameters when enabled', async () => {
    openSettings('agents')
    render(<SettingsContent />)
    await settle()
    expect(screen.queryByText('Minimum context usage')).toBeNull()
    expect(screen.queryByText('Compact before cache expires')).toBeNull()
    expect(screen.queryByText('Include 5-minute short caches')).toBeNull()

    act(() => {
      const current = useSettingsStore.getState().settings
      useSettingsStore.setState({
        settings: {
          ...current,
          idleSessions: { ...current.idleSessions, compact: true },
        },
      })
    })
    await settle()
    expect(screen.getByText('Minimum context usage')).toBeTruthy()
    expect(screen.getByText('Compact before cache expires')).toBeTruthy()
    expect(screen.getByText('Include 5-minute short caches')).toBeTruthy()
  })
})
