import { describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import {
  emptyBrowserExtensionDownloadState,
  type BrowserExtensionUpdateStatus,
} from '@shared/browser-extension-updates'
import { FLEET_UPDATE_ROW, fleetHarnessRowId } from '@shared/fleet-harness-updates'
import type { AgentId, HarnessId } from '@shared/thread'
import type { UpdateStatus } from '@shared/updates'
import {
  collectLocalPendingUpdates,
  createUpdateListRegistry,
  resolveOpenUpdatesPlan,
  type LocalPendingUpdates,
  type OpenUpdatesPlanInput,
} from './open-updates'

const EMPTY_LOCAL: LocalPendingUpdates = {
  activeAppUpdate: false,
  hasAppUpdate: false,
  activeHarnessIds: [],
  skippedHarnessIds: [],
  activeBrowserExtensionUpdate: false,
  hasBrowserExtensionUpdate: false,
}

function makePlanInput(overrides: Partial<OpenUpdatesPlanInput> = {}): OpenUpdatesPlanInput {
  return {
    hasMountedListCard: false,
    narrowWindow: false,
    sidebarCollapsed: false,
    sidebarPeek: null,
    sidebarDrawer: false,
    settingsOpen: false,
    modalOpen: false,
    hasRemoteHosts: false,
    local: EMPTY_LOCAL,
    ...overrides,
  }
}

function makeAppStatus(
  state: UpdateStatus['state'],
  extra: Partial<UpdateStatus> = {},
): UpdateStatus {
  return {
    state,
    mode: 'install',
    readOnly: false,
    current: '0.1.82',
    updatedFrom: null,
    dismissed: null,
    restartWhenIdle: null,
    ...extra,
  }
}

function makeAgent(
  id: AgentId,
  harnessId: HarnessId,
  overrides: Partial<AgentStatus> = {},
): AgentStatus {
  return {
    id,
    harnessId,
    harnessName: harnessId,
    name: harnessId,
    isDefault: true,
    registered: true,
    disabled: false,
    hidden: false,
    state: 'ready',
    signIn: 'signed-in',
    version: '1.0.0',
    updateSkipped: false,
    update: null,
    cli: null,
    package: null,
    release: null,
    task: null,
    ...overrides,
  } as unknown as AgentStatus
}

function makeHarnessWithOffer(
  id: AgentId,
  harnessId: HarnessId,
  overrides: Partial<AgentStatus> = {},
): AgentStatus {
  return makeAgent(id, harnessId, {
    package: { name: harnessId, version: '1.0.0', installed: true },
    update: { adapterVersion: '2.0.0', cliVersion: '2.0.0' },
    ...overrides,
  })
}

function makeBrowserExtStatus(
  dismissedVersion: string | null = null,
): BrowserExtensionUpdateStatus {
  return {
    checking: false,
    checkedAt: 1_000,
    error: null,
    hasOfflineExtension: true,
    currentInstances: [],
    dismissedVersion,
    download: emptyBrowserExtensionDownloadState(),
    latest: {
      version: '0.4.0',
      tag: 'v0.4.0',
      publishedAt: 1_000,
      notes: null,
      releaseUrl: 'https://example.com/release',
      assets: {},
    },
    outdatedInstances: [
      {
        instanceId: 'ext-1',
        browserId: 'chrome',
        browserName: 'Chrome',
        profileName: 'Default',
        extensionVersion: '0.3.0',
        target: 'chrome',
      },
    ],
  }
}

describe('resolveOpenUpdatesPlan (#6761)', () => {
  describe('Scenario 1: mounted list card with collapsed sidebar or closed narrow drawer', () => {
    it('expands a collapsed wide sidebar before opening the mounted update list popover', () => {
      const plan = resolveOpenUpdatesPlan(
        makePlanInput({
          hasMountedListCard: true,
          narrowWindow: false,
          sidebarCollapsed: true,
        }),
      )
      expect(plan).toEqual({
        kind: 'open-list',
        sidebarReveal: 'expand-sidebar',
        closeSettings: false,
        closeModals: false,
      })
    })

    it('pins the sidebar expanded when collapsed and currently hover-peeking or fading out', () => {
      for (const sidebarPeek of ['open', 'closing'] as const) {
        const plan = resolveOpenUpdatesPlan(
          makePlanInput({
            hasMountedListCard: true,
            narrowWindow: false,
            sidebarCollapsed: true,
            sidebarPeek,
          }),
        )
        expect(plan).toEqual({
          kind: 'open-list',
          sidebarReveal: 'expand-sidebar',
          closeSettings: false,
          closeModals: false,
        })
      }
    })

    it('opens the narrow-window drawer before opening the mounted update list popover', () => {
      const plan = resolveOpenUpdatesPlan(
        makePlanInput({
          hasMountedListCard: true,
          narrowWindow: true,
          sidebarDrawer: false,
        }),
      )
      expect(plan).toEqual({
        kind: 'open-list',
        sidebarReveal: 'open-drawer',
        closeSettings: false,
        closeModals: false,
      })
    })

    it('opens the popover directly without changing sidebar state when already visible', () => {
      expect(
        resolveOpenUpdatesPlan(
          makePlanInput({
            hasMountedListCard: true,
            narrowWindow: false,
            sidebarCollapsed: false,
          }),
        ),
      ).toEqual({
        kind: 'open-list',
        sidebarReveal: 'none',
        closeSettings: false,
        closeModals: false,
      })

      expect(
        resolveOpenUpdatesPlan(
          makePlanInput({
            hasMountedListCard: true,
            narrowWindow: true,
            sidebarDrawer: true,
          }),
        ),
      ).toEqual({
        kind: 'open-list',
        sidebarReveal: 'none',
        closeSettings: false,
        closeModals: false,
      })
    })

    it('marks obscuring Settings or top-level modals to close when revealing a mounted list card', () => {
      const plan = resolveOpenUpdatesPlan(
        makePlanInput({
          hasMountedListCard: true,
          sidebarCollapsed: true,
          settingsOpen: true,
          modalOpen: true,
        }),
      )
      expect(plan).toEqual({
        kind: 'open-list',
        sidebarReveal: 'expand-sidebar',
        closeSettings: true,
        closeModals: true,
      })
    })
  })

  describe('Scenario 2: no sidebar list card mounted (dismissed or FleetSidebarCard shouldMount === false)', () => {
    it('routes multi-computer setups to global Settings > Updates when the fleet card is not mounted', () => {
      const plan = resolveOpenUpdatesPlan(
        makePlanInput({
          hasMountedListCard: false,
          hasRemoteHosts: true,
          local: {
            ...EMPTY_LOCAL,
            activeHarnessIds: ['cline', 'codex'],
          },
        }),
      )
      expect(plan).toEqual({
        kind: 'open-settings',
        section: 'updates',
        item: null,
        row: FLEET_UPDATE_ROW,
        hostId: null,
        closeModals: false,
      })
    })

    it('routes single-computer dismissed multi-harness updates to Settings > Updates', () => {
      const plan = resolveOpenUpdatesPlan(
        makePlanInput({
          hasMountedListCard: false,
          hasRemoteHosts: false,
          local: {
            ...EMPTY_LOCAL,
            activeHarnessIds: ['cline', 'codex'],
          },
        }),
      )
      expect(plan).toEqual({
        kind: 'open-settings',
        section: 'updates',
        item: null,
        row: FLEET_UPDATE_ROW,
        hostId: null,
        closeModals: false,
      })
    })

    it('routes single-computer skipped harness updates to Settings > Updates when no app update exists', () => {
      const plan = resolveOpenUpdatesPlan(
        makePlanInput({
          hasMountedListCard: false,
          hasRemoteHosts: false,
          local: {
            ...EMPTY_LOCAL,
            skippedHarnessIds: ['cline', 'codex'],
          },
        }),
      )
      expect(plan).toEqual({
        kind: 'open-settings',
        section: 'updates',
        item: null,
        row: FLEET_UPDATE_ROW,
        hostId: null,
        closeModals: false,
      })
    })

    it('routes to Settings > Updates when a dismissed app update or no local updates are detected (never no-ops)', () => {
      const dismissedApp = resolveOpenUpdatesPlan(
        makePlanInput({
          hasMountedListCard: false,
          hasRemoteHosts: false,
          local: {
            ...EMPTY_LOCAL,
            hasAppUpdate: true,
            skippedHarnessIds: ['codex'],
          },
        }),
      )
      expect(dismissedApp).toEqual({
        kind: 'open-settings',
        section: 'updates',
        item: null,
        row: FLEET_UPDATE_ROW,
        hostId: null,
        closeModals: false,
      })

      const empty = resolveOpenUpdatesPlan(
        makePlanInput({
          hasMountedListCard: false,
          hasRemoteHosts: false,
          modalOpen: true,
          local: EMPTY_LOCAL,
        }),
      )
      expect(empty).toEqual({
        kind: 'open-settings',
        section: 'updates',
        item: null,
        row: FLEET_UPDATE_ROW,
        hostId: null,
        closeModals: true,
      })
    })
  })

  describe('Scenario 3: single update item card (HarnessCard / AppCard / BrowserExtensionCard)', () => {
    it('routes a single local harness update directly to that harness row in Settings > Updates', () => {
      const plan = resolveOpenUpdatesPlan(
        makePlanInput({
          hasMountedListCard: false,
          hasRemoteHosts: false,
          local: {
            ...EMPTY_LOCAL,
            activeHarnessIds: ['codex'],
          },
        }),
      )
      expect(plan).toEqual({
        kind: 'open-settings',
        section: 'updates',
        item: null,
        row: fleetHarnessRowId(null, 'codex'),
        hostId: null,
        closeModals: false,
      })
    })

    it('prefers an active single local harness update over a previously dismissed Kettu update', () => {
      const plan = resolveOpenUpdatesPlan(
        makePlanInput({
          hasMountedListCard: false,
          hasRemoteHosts: false,
          local: {
            ...EMPTY_LOCAL,
            activeAppUpdate: false,
            hasAppUpdate: true,
            activeHarnessIds: ['codex'],
          },
        }),
      )
      expect(plan).toEqual({
        kind: 'open-settings',
        section: 'updates',
        item: null,
        row: fleetHarnessRowId(null, 'codex'),
        hostId: null,
        closeModals: false,
      })
    })

    it('routes a single Kettu app update to Settings > Updates', () => {
      const plan = resolveOpenUpdatesPlan(
        makePlanInput({
          hasMountedListCard: false,
          hasRemoteHosts: false,
          local: {
            ...EMPTY_LOCAL,
            activeAppUpdate: true,
            hasAppUpdate: true,
          },
        }),
      )
      expect(plan).toEqual({
        kind: 'open-settings',
        section: 'updates',
        item: null,
        row: FLEET_UPDATE_ROW,
        hostId: null,
        closeModals: false,
      })
    })

    it('routes a single offline browser extension update to Settings > Updates', () => {
      const plan = resolveOpenUpdatesPlan(
        makePlanInput({
          hasMountedListCard: false,
          hasRemoteHosts: false,
          local: {
            ...EMPTY_LOCAL,
            activeBrowserExtensionUpdate: true,
            hasBrowserExtensionUpdate: true,
          },
        }),
      )
      expect(plan).toEqual({
        kind: 'open-settings',
        section: 'updates',
        item: null,
        row: FLEET_UPDATE_ROW,
        hostId: null,
        closeModals: false,
      })
    })
  })
})

describe('collectLocalPendingUpdates (#6761)', () => {
  it('classifies actionable vs dismissed app updates and ignores idle updatedFrom notices', () => {
    const active = collectLocalPendingUpdates({
      status: makeAppStatus({ kind: 'available', version: '0.1.83', mode: 'install' }),
      statuses: [],
    })
    expect(active.activeAppUpdate).toBe(true)
    expect(active.hasAppUpdate).toBe(true)

    const dismissed = collectLocalPendingUpdates({
      status: makeAppStatus(
        { kind: 'available', version: '0.1.83', mode: 'install' },
        { dismissed: '0.1.83' },
      ),
      statuses: [],
    })
    expect(dismissed.activeAppUpdate).toBe(false)
    expect(dismissed.hasAppUpdate).toBe(true)

    const postUpdate = collectLocalPendingUpdates({
      status: makeAppStatus({ kind: 'idle', checkedAt: 1_000 }, { updatedFrom: '0.1.81' }),
      statuses: [makeHarnessWithOffer('codex', 'codex')],
    })
    expect(postUpdate.activeAppUpdate).toBe(false)
    expect(postUpdate.hasAppUpdate).toBe(false)
    expect(postUpdate.activeHarnessIds).toEqual(['codex'])
  })

  it('collects active, skipped, failed, running, waiting, and manual CLI harness updates cleanly', () => {
    const result = collectLocalPendingUpdates({
      status: null,
      statuses: [
        makeHarnessWithOffer('codex', 'codex'),
        // Another agent of the same harness adds no second entry.
        makeHarnessWithOffer('codex~work' as AgentId, 'codex', { isDefault: false }),
        // Unregistered default agent should be ignored.
        makeHarnessWithOffer('claude-code', 'claude-code', { registered: false }),
        // Skipped offer goes into skippedHarnessIds.
        makeHarnessWithOffer('cline', 'cline', { updateSkipped: true }),
        // Failed task error counts as active even without an offer.
        makeAgent('opencode', 'opencode'),
        // Waiting harness counts as active even when updateSkipped is set.
        makeAgent('cursor', 'cursor', { updateSkipped: true }),
        // Manual CLI newerVersion counts as active.
        makeAgent('devin', 'devin', {
          package: null,
          cli: {
            installed: { version: '1.0.0' },
            newerVersion: '1.1.0',
            update: null,
            method: null,
          },
        } as unknown as Partial<AgentStatus>),
      ],
      taskErrors: { opencode: { kind: 'update', message: 'failed' } },
      waiting: ['cursor'],
    })

    expect(result.activeHarnessIds).toEqual(['codex', 'opencode', 'cursor', 'devin'])
    expect(result.skippedHarnessIds).toEqual(['cline'])
  })

  it('collects the update of a harness whose default agent is off (#10128)', () => {
    const local = collectLocalPendingUpdates({
      status: null,
      statuses: [
        makeHarnessWithOffer('codex', 'codex', { registered: false }),
        makeHarnessWithOffer('codex~1' as AgentId, 'codex', { isDefault: false }),
        makeHarnessWithOffer('codex~2' as AgentId, 'codex', { isDefault: false }),
      ],
    })
    expect(local.activeHarnessIds).toEqual(['codex'])
    expect(resolveOpenUpdatesPlan(makePlanInput({ local }))).toMatchObject({
      section: 'updates',
      row: fleetHarnessRowId(null, 'codex~1' as AgentId),
    })
  })

  it('detects active and dismissed offline browser extension updates', () => {
    const active = collectLocalPendingUpdates({
      status: null,
      statuses: [],
      browserExtension: makeBrowserExtStatus(null),
    })
    expect(active.activeBrowserExtensionUpdate).toBe(true)
    expect(active.hasBrowserExtensionUpdate).toBe(true)

    const dismissed = collectLocalPendingUpdates({
      status: null,
      statuses: [],
      browserExtension: makeBrowserExtStatus('0.4.0'),
    })
    expect(dismissed.activeBrowserExtensionUpdate).toBe(false)
    expect(dismissed.hasBrowserExtensionUpdate).toBe(true)
  })
})

describe('createUpdateListRegistry (#6761)', () => {
  it('tracks mounted list cards, invokes openers, and cleans up idempotently on unmount', () => {
    const registry = createUpdateListRegistry()
    expect(registry.hasMounted()).toBe(false)
    expect(registry.openAll()).toBe(false)

    const openA = vi.fn()
    const openB = vi.fn()
    const unregisterA = registry.register(openA)
    const unregisterB = registry.register(openB)

    expect(registry.hasMounted()).toBe(true)
    expect(registry.openAll()).toBe(true)
    expect(openA).toHaveBeenCalledTimes(1)
    expect(openB).toHaveBeenCalledTimes(1)

    // Calling cleanup twice is idempotent and does not affect other mounted cards.
    unregisterA()
    unregisterA()
    expect(registry.hasMounted()).toBe(true)
    expect(registry.openAll()).toBe(true)
    expect(openA).toHaveBeenCalledTimes(1)
    expect(openB).toHaveBeenCalledTimes(2)

    unregisterB()
    expect(registry.hasMounted()).toBe(false)
    expect(registry.openAll()).toBe(false)
  })
})
