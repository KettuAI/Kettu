import { afterEach, describe, expect, it, vi } from 'vitest'
import { PortRequestError } from '@shared/port-rpc'
import type { HostAdminMethod, HostInfo } from '@shared/remote/host-admin'
import {
  isUpdateRestartError,
  type UpdateBusySummary,
  type UpdateConfirmationAction,
  type UpdateInitiator,
  type UpdateStatus,
} from '@shared/updates'
import { createWebUpdateController } from './update-restart'

const SELF_DEVICE_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const OTHER_DEVICE_ID = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

const SELF_INITIATOR: UpdateInitiator = {
  kind: 'remote',
  deviceId: SELF_DEVICE_ID,
  deviceName: 'Chrome Web',
}

const OTHER_INITIATOR: UpdateInitiator = {
  kind: 'remote',
  deviceId: OTHER_DEVICE_ID,
  deviceName: 'Other Mac',
}

function makeStatus(overrides: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    current: '0.1.88',
    mode: 'install',
    readOnly: false,
    updatedFrom: null,
    dismissed: null,
    restartWhenIdle: null,
    state: { kind: 'ready', version: '0.1.89' },
    phase: 'ready',
    requestId: null,
    initiator: null,
    confirmation: null,
    hostConfirmation: null,
    outcome: null,
    progress: null,
    ...overrides,
  }
}

function makeConfirmationStatus(
  options: {
    requestId?: string
    initiator?: UpdateInitiator
    busy?: Partial<UpdateBusySummary>
    choices?: UpdateConfirmationAction[]
  } = {},
): UpdateStatus {
  const requestId = options.requestId ?? 'req-1'
  const initiator = options.initiator ?? SELF_INITIATOR
  const busy: UpdateBusySummary = {
    sessions: 1,
    waitableSessions: 1,
    terminals: 0,
    unsavedFiles: 0,
    ...options.busy,
  }
  const choices = options.choices ?? ['now', 'whenIdle', 'cancel']
  return makeStatus({
    phase: 'awaiting_confirmation',
    requestId,
    initiator,
    confirmation: {
      requestId,
      version: '0.1.89',
      initiator,
      busy,
      choices,
      requestedAt: 1_700_000_000_000,
    },
  })
}

function makeHostInfo(overrides: Partial<HostInfo> = {}): HostInfo {
  return {
    name: 'Kettu',
    version: '0.1.88',
    system: 'Linux',
    userDataPath: '/var/lib/kettu',
    isPackaged: true,
    sharing: false,
    updates: true,
    remoteUpdateFlow: true,
    remoteSwitch: false,
    remoteReset: true,
    thumbnails: false,
    ...overrides,
  }
}

function createHarness(options: {
  adminImpl: (
    method: HostAdminMethod,
    params: unknown,
    emitChanged: (status: UpdateStatus) => void,
  ) => Promise<unknown>
  hostInfo?: HostInfo | null
  cachedHostInfo?: HostInfo | null
  selfDeviceId?: string | null
  transitionTimeoutMs?: number
  pollIntervalMs?: number
  confirmTimeoutMs?: number
}) {
  const adminListeners = new Set<(status: UpdateStatus) => void>()
  const observed: UpdateStatus[] = []
  const emitChanged = (status: UpdateStatus) => {
    for (const listener of adminListeners) listener(status)
  }
  const admin = vi.fn((method: HostAdminMethod, params?: unknown) =>
    options.adminImpl(method, params, emitChanged),
  )
  const controller = createWebUpdateController({
    admin: admin as never,
    onAdminChanged: (listener) => {
      adminListeners.add(listener)
      return () => adminListeners.delete(listener)
    },
    getHostInfo: vi.fn(async () =>
      options.hostInfo === undefined ? makeHostInfo() : options.hostInfo,
    ),
    getCachedHostInfo: () => (options.cachedHostInfo === undefined ? null : options.cachedHostInfo),
    getSelfDeviceId: () =>
      options.selfDeviceId === undefined ? SELF_DEVICE_ID : options.selfDeviceId,
    transitionTimeoutMs: options.transitionTimeoutMs ?? 500,
    pollIntervalMs: options.pollIntervalMs ?? 50,
    confirmTimeoutMs: options.confirmTimeoutMs ?? 500,
  })
  controller.onChanged((status) => observed.push(status))
  return { controller, admin, observed, emitChanged }
}

describe('createWebUpdateController (#7105)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('confirms "now" after updates.restart transitions from accepted to awaiting_confirmation', async () => {
    const h = createHarness({
      adminImpl: async (method, params, emit) => {
        if (method === 'updates.restart') {
          queueMicrotask(() => emit(makeConfirmationStatus({ requestId: 'req-now' })))
          return makeStatus({ phase: 'accepted', requestId: 'req-now', initiator: SELF_INITIATOR })
        }
        if (method === 'updates.confirm') {
          expect(params).toEqual({ requestId: 'req-now', action: 'now' })
          return makeStatus({
            phase: 'restarting',
            requestId: 'req-now',
            initiator: SELF_INITIATOR,
          })
        }
        throw new Error(`unexpected ${method}`)
      },
    })

    await expect(h.controller.restartConfirmed()).resolves.toBeUndefined()
    expect(h.admin.mock.calls.map(([m]) => m)).toEqual(['updates.restart', 'updates.confirm'])
    expect(h.observed.at(-1)?.phase).toBe('restarting')
  })

  it('confirms "whenIdle" on hosts supporting remoteUpdateFlow and enters waiting_for_idle', async () => {
    const h = createHarness({
      cachedHostInfo: makeHostInfo({ remoteUpdateFlow: true }),
      adminImpl: async (method, params, emit) => {
        if (method === 'updates.restart') {
          queueMicrotask(() => emit(makeConfirmationStatus({ requestId: 'req-idle' })))
          return makeStatus({ phase: 'accepted', requestId: 'req-idle', initiator: SELF_INITIATOR })
        }
        if (method === 'updates.confirm') {
          expect(params).toEqual({ requestId: 'req-idle', action: 'whenIdle' })
          return makeStatus({
            phase: 'waiting_for_idle',
            requestId: 'req-idle',
            initiator: SELF_INITIATOR,
            restartWhenIdle: { sessions: 1 },
          })
        }
        throw new Error(`unexpected ${method}`)
      },
    })

    await expect(h.controller.restartWhenIdle()).resolves.toBeUndefined()
    expect(h.admin.mock.calls.map(([m]) => m)).toEqual(['updates.restart', 'updates.confirm'])
    expect(h.observed.at(-1)).toMatchObject({
      phase: 'waiting_for_idle',
      restartWhenIdle: { sessions: 1 },
    })
  })

  it('handles awaiting_confirmation arriving before the updates.restart RPC reply resolves', async () => {
    const h = createHarness({
      cachedHostInfo: makeHostInfo({ remoteUpdateFlow: true }),
      adminImpl: async (method, params, emit) => {
        if (method === 'updates.restart') {
          emit(makeConfirmationStatus({ requestId: 'req-fast' }))
          return makeStatus({
            phase: 'accepted',
            requestId: 'req-fast',
            initiator: SELF_INITIATOR,
          })
        }
        if (method === 'updates.confirm') {
          expect(params).toEqual({ requestId: 'req-fast', action: 'whenIdle' })
          return makeStatus({
            phase: 'waiting_for_idle',
            requestId: 'req-fast',
            initiator: SELF_INITIATOR,
            restartWhenIdle: { sessions: 1 },
          })
        }
        throw new Error(`unexpected ${method}`)
      },
    })

    await expect(h.controller.restartWhenIdle()).resolves.toBeUndefined()
    expect(h.admin.mock.calls.map(([m]) => m)).toEqual(['updates.restart', 'updates.confirm'])
  })

  it('falls back to polling updates.status when updates.changed is missed during accepted', async () => {
    vi.useFakeTimers()
    let statusPolls = 0
    const h = createHarness({
      pollIntervalMs: 40,
      transitionTimeoutMs: 400,
      adminImpl: async (method, params) => {
        if (method === 'updates.restart') {
          return makeStatus({ phase: 'accepted', requestId: 'req-poll', initiator: SELF_INITIATOR })
        }
        if (method === 'updates.status') {
          statusPolls++
          return statusPolls === 1
            ? makeStatus({ phase: 'accepted', requestId: 'req-poll', initiator: SELF_INITIATOR })
            : makeConfirmationStatus({ requestId: 'req-poll' })
        }
        if (method === 'updates.confirm') {
          expect(params).toEqual({ requestId: 'req-poll', action: 'now' })
          return makeStatus({ phase: 'restarting', requestId: 'req-poll' })
        }
        throw new Error(`unexpected ${method}`)
      },
    })

    const promise = h.controller.restartConfirmed()
    await vi.advanceTimersByTimeAsync(100)
    await expect(promise).resolves.toBeUndefined()
    expect(statusPolls).toBe(2)
  })

  it('reuses an existing owned awaiting_confirmation directly on retry without calling updates.restart again', async () => {
    let confirmAttempts = 0
    const h = createHarness({
      cachedHostInfo: makeHostInfo({ remoteUpdateFlow: true }),
      adminImpl: async (method, params) => {
        if (method === 'updates.confirm') {
          confirmAttempts++
          expect(params).toEqual({ requestId: 'req-existing', action: 'now' })
          if (confirmAttempts === 1) {
            throw new Error('temporary network drop')
          }
          return makeStatus({ phase: 'restarting', requestId: 'req-existing' })
        }
        throw new Error(`unexpected ${method}`)
      },
    })

    h.emitChanged(makeConfirmationStatus({ requestId: 'req-existing' }))

    await expect(h.controller.restartConfirmed()).rejects.toThrow('temporary network drop')
    expect(h.admin.mock.calls.map(([m]) => m)).toEqual(['updates.confirm'])

    // Retry reuses the same active confirmation requestId directly.
    await expect(h.controller.restartConfirmed()).resolves.toBeUndefined()
    expect(h.admin.mock.calls.map(([m]) => m)).toEqual(['updates.confirm', 'updates.confirm'])
  })

  it('recovers from conflict on a stale cached confirmation by refreshing and restarting', async () => {
    let confirmCalls = 0
    const h = createHarness({
      cachedHostInfo: makeHostInfo({ remoteUpdateFlow: true }),
      adminImpl: async (method, params, emit) => {
        if (method === 'updates.confirm') {
          confirmCalls++
          if (confirmCalls === 1) {
            expect(params).toEqual({ requestId: 'req-stale', action: 'whenIdle' })
            throw new PortRequestError({ code: 'conflict', message: 'Confirmation expired' })
          }
          expect(params).toEqual({ requestId: 'req-fresh', action: 'whenIdle' })
          return makeStatus({
            phase: 'waiting_for_idle',
            requestId: 'req-fresh',
            restartWhenIdle: { sessions: 1 },
          })
        }
        if (method === 'updates.status') {
          return makeStatus({ phase: 'ready' })
        }
        if (method === 'updates.restart') {
          queueMicrotask(() => emit(makeConfirmationStatus({ requestId: 'req-fresh' })))
          return makeStatus({ phase: 'accepted', requestId: 'req-fresh' })
        }
        throw new Error(`unexpected ${method}`)
      },
    })

    h.emitChanged(makeConfirmationStatus({ requestId: 'req-stale' }))
    await expect(h.controller.restartWhenIdle()).resolves.toBeUndefined()
    expect(h.admin.mock.calls.map(([m]) => m)).toEqual([
      'updates.confirm',
      'updates.status',
      'updates.restart',
      'updates.confirm',
    ])
  })

  it('cancels waiting_for_idle on older daemons whose updates.restart returns waiting_for_idle unchanged', async () => {
    let restartCalls = 0
    const h = createHarness({
      adminImpl: async (method, params, emit) => {
        if (method === 'updates.restart') {
          restartCalls++
          if (restartCalls === 1) {
            return makeStatus({
              phase: 'waiting_for_idle',
              requestId: 'req-wait',
              restartWhenIdle: { sessions: 1 },
            })
          }
          queueMicrotask(() => emit(makeConfirmationStatus({ requestId: 'req-override' })))
          return makeStatus({ phase: 'accepted', requestId: 'req-override' })
        }
        if (method === 'updates.cancel') {
          return makeStatus({ phase: 'cancelled', restartWhenIdle: null })
        }
        if (method === 'updates.confirm') {
          expect(params).toEqual({ requestId: 'req-override', action: 'now' })
          return makeStatus({ phase: 'restarting', requestId: 'req-override' })
        }
        throw new Error(`unexpected ${method}`)
      },
    })

    await expect(h.controller.restartConfirmed()).resolves.toBeUndefined()
    expect(h.admin.mock.calls.map(([m]) => m)).toEqual([
      'updates.restart',
      'updates.cancel',
      'updates.restart',
      'updates.confirm',
    ])
  })

  it('never calls updates.restart when restartWhenIdle targets an older host without remoteUpdateFlow', async () => {
    const h = createHarness({
      hostInfo: makeHostInfo({ remoteUpdateFlow: undefined }),
      adminImpl: async (method) => {
        throw new Error(`unexpected ${method}`)
      },
    })

    const err = await h.controller.restartWhenIdle().catch((e: unknown) => e)
    expect(isUpdateRestartError(err, 'when_idle_unsupported')).toBe(true)
    expect(h.admin).not.toHaveBeenCalled()
  })

  it('allows restartConfirmed on legacy hosts omitting phase without waiting for confirmation', async () => {
    const h = createHarness({
      cachedHostInfo: makeHostInfo({ remoteUpdateFlow: undefined }),
      adminImpl: async (method) => {
        if (method === 'updates.restart') {
          const legacy = makeStatus()
          delete legacy.phase
          return legacy
        }
        throw new Error(`unexpected ${method}`)
      },
    })

    await expect(h.controller.restartConfirmed()).resolves.toBeUndefined()
    expect(h.admin.mock.calls.map(([m]) => m)).toEqual(['updates.restart'])
  })

  it('rejects restartWhenIdle without confirming when the host disallows whenIdle', async () => {
    const h = createHarness({
      cachedHostInfo: makeHostInfo({ remoteUpdateFlow: true }),
      adminImpl: async (method, _params, emit) => {
        if (method === 'updates.restart') {
          queueMicrotask(() =>
            emit(
              makeConfirmationStatus({
                requestId: 'req-bg',
                busy: { sessions: 1, waitableSessions: 1, terminals: 1, backgroundTerminals: 1 },
                choices: ['now', 'cancel'],
              }),
            ),
          )
          return makeStatus({ phase: 'accepted', requestId: 'req-bg' })
        }
        throw new Error(`unexpected ${method}`)
      },
    })

    const err = await h.controller.restartWhenIdle().catch((e: unknown) => e)
    expect(isUpdateRestartError(err, 'when_idle_disallowed')).toBe(true)
    expect(h.admin.mock.calls.map(([m]) => m)).toEqual(['updates.restart'])
  })

  it('guards unseen unsaved desktop files on first restartConfirmed click and confirms on explicit second click', async () => {
    const h = createHarness({
      cachedHostInfo: makeHostInfo({ remoteUpdateFlow: true }),
      adminImpl: async (method, params, emit) => {
        if (method === 'updates.restart') {
          queueMicrotask(() =>
            emit(
              makeConfirmationStatus({
                requestId: 'req-unsaved',
                busy: { sessions: 1, waitableSessions: 1, terminals: 0, unsavedFiles: 2 },
                choices: ['now', 'cancel'],
              }),
            ),
          )
          return makeStatus({ phase: 'accepted', requestId: 'req-unsaved' })
        }
        if (method === 'updates.confirm') {
          expect(params).toEqual({ requestId: 'req-unsaved', action: 'now' })
          return makeStatus({ phase: 'accepted', requestId: 'req-unsaved', confirmation: null })
        }
        throw new Error(`unexpected ${method}`)
      },
    })

    const err = await h.controller.restartConfirmed().catch((e: unknown) => e)
    expect(isUpdateRestartError(err, 'unsaved_files_confirmation_required')).toBe(true)
    expect(h.admin.mock.calls.map(([m]) => m)).toEqual(['updates.restart'])

    // After UpdateDialog displays the unsaved-file warning, the user's explicit second click confirms.
    await expect(h.controller.restartConfirmed()).resolves.toBeUndefined()
    expect(h.admin.mock.calls.map(([m]) => m)).toEqual(['updates.restart', 'updates.confirm'])
  })

  it('does not auto-confirm when restart() (from idle dialog) encounters newly started busy work', async () => {
    const h = createHarness({
      cachedHostInfo: makeHostInfo({ remoteUpdateFlow: true }),
      adminImpl: async (method, _params, emit) => {
        if (method === 'updates.restart') {
          queueMicrotask(() => emit(makeConfirmationStatus({ requestId: 'req-new-work' })))
          return makeStatus({ phase: 'accepted', requestId: 'req-new-work' })
        }
        throw new Error(`unexpected ${method}`)
      },
    })

    const err = await h.controller.restart().catch((e: unknown) => e)
    expect(isUpdateRestartError(err, 'confirmation_required')).toBe(true)
    expect(h.admin.mock.calls.map(([m]) => m)).toEqual(['updates.restart'])
    expect(h.observed.at(-1)?.phase).toBe('awaiting_confirmation')
  })

  it('rejects confirmation_other_initiator without calling updates.confirm when another device owns confirmation', async () => {
    const h = createHarness({
      cachedHostInfo: makeHostInfo({ remoteUpdateFlow: true }),
      adminImpl: async (method) => {
        if (method === 'updates.restart') {
          return makeConfirmationStatus({ requestId: 'req-other', initiator: OTHER_INITIATOR })
        }
        throw new Error(`unexpected ${method}`)
      },
    })

    const err = await h.controller.restartConfirmed().catch((e: unknown) => e)
    expect(isUpdateRestartError(err, 'confirmation_other_initiator')).toBe(true)
    expect(h.admin.mock.calls.map(([m]) => m)).toEqual(['updates.restart'])
  })

  it('resolves when an idle host proceeds directly to restarting during restartWhenIdle or restartConfirmed', async () => {
    const h = createHarness({
      cachedHostInfo: makeHostInfo({ remoteUpdateFlow: true }),
      adminImpl: async (method, _params, emit) => {
        if (method === 'updates.restart') {
          queueMicrotask(() => emit(makeStatus({ phase: 'restarting', requestId: 'req-idle-now' })))
          return makeStatus({ phase: 'accepted', requestId: 'req-idle-now' })
        }
        throw new Error(`unexpected ${method}`)
      },
    })

    await expect(h.controller.restartWhenIdle()).resolves.toBeUndefined()
    expect(h.admin.mock.calls.map(([m]) => m)).toEqual(['updates.restart'])
  })

  it('times out cleanly with confirmation_timeout if the host stays stuck in accepted', async () => {
    vi.useFakeTimers()
    const h = createHarness({
      pollIntervalMs: 50,
      transitionTimeoutMs: 120,
      adminImpl: async (method) => {
        if (method === 'updates.restart' || method === 'updates.status') {
          return makeStatus({ phase: 'accepted', requestId: 'req-stuck' })
        }
        throw new Error(`unexpected ${method}`)
      },
    })

    const settled = h.controller.restartConfirmed().catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(150)
    const err = await settled
    expect(isUpdateRestartError(err, 'confirmation_timeout')).toBe(true)
  })

  it('sends updates.confirm(cancel) when cancelling an owned awaiting_confirmation and updates.cancel for cancelRestartWhenIdle', async () => {
    const h = createHarness({
      adminImpl: async (method, params) => {
        if (method === 'updates.confirm') {
          expect(params).toEqual({ requestId: 'req-cancel', action: 'cancel' })
          return makeStatus({ phase: 'cancelled', confirmation: null })
        }
        if (method === 'updates.cancel') {
          return makeStatus({ phase: 'cancelled', restartWhenIdle: null })
        }
        throw new Error(`unexpected ${method}`)
      },
    })

    h.emitChanged(makeConfirmationStatus({ requestId: 'req-cancel' }))
    await expect(h.controller.cancel()).resolves.toBeUndefined()
    await expect(h.controller.cancelRestartWhenIdle()).resolves.toBeUndefined()
    expect(h.admin.mock.calls.map(([m]) => m)).toEqual(['updates.confirm', 'updates.cancel'])
  })
})
