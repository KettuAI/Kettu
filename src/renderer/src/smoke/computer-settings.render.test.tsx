// A computer's own entry sets that computer, and one that is away is only opened (#10495).
import { beforeEach, describe, expect, it } from 'vitest'
import { openComputerSettings } from '@renderer/features/settings/host-sections'
import { useSettingsHostStore } from '@renderer/stores/host-scope'
import { useHostsStore, type OtherHost } from '@renderer/stores/hosts'
import { useViewStore } from '@renderer/stores/view'

const other = (id: string, state: 'online' | 'offline'): OtherHost =>
  ({ id, name: id, connection: { state } }) as unknown as OtherHost
const target = (): string | null => useSettingsHostStore.getState().hostId

beforeEach(() => {
  useHostsStore.setState({ status: null, kept: [other('wsl', 'online'), other('far', 'offline')] })
  useViewStore.setState({ settings: { open: false, section: null, item: null } })
  useSettingsHostStore.setState({ hostId: null })
})

describe('openComputerSettings', () => {
  it('opens the computer and sets it, not the one set before', () => {
    openComputerSettings('wsl')
    expect(useViewStore.getState().settings).toMatchObject({
      open: true,
      section: 'hosts',
      item: 'wsl',
    })
    expect(target()).toBe('wsl')
    openComputerSettings(null)
    expect(target()).toBeNull()
  })

  it('opens a computer that is away without setting it', () => {
    openComputerSettings('far')
    expect(useViewStore.getState().settings.item).toBe('far')
    expect(target()).toBeNull()
  })
})
