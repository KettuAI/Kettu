import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BETA_VOTING_CLOSED_ERROR_CODE,
  isBetaPromptEligible,
  type BetaVerificationSnapshot,
  type BetaVerificationStatus,
  type BetaVoteInput,
} from '@shared/updates'
import { AccountNetworkError, AccountServiceError } from './account/service'
import { NotSignedIn } from './account'
import { AppStateStore, type AppState } from './app-state'
import { BetaVerificationService, parseBetaVoteRequest } from './beta-verification'
import { JsonFileWriter } from './json-file'

const tempDirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function makeStatus(overrides: Partial<BetaVerificationStatus> = {}): BetaVerificationStatus {
  return {
    version: '0.1.78',
    isActiveBeta: true,
    gateStatus: 'testing',
    minActiveMinutes: 10,
    summary: {
      approves: 4,
      blocks: 0,
      totalVoters: 4,
      approvalRate: 1,
      minVoters: 5,
      minApprovalRate: 0.8,
      gateMet: false,
    },
    rewards: {
      approveAccuratePoints: 2,
      blockAccuratePoints: 3,
      wrongConsolationPoints: 0,
      settleObserveHours: 24,
    },
    myVote: null,
    ...overrides,
  }
}

async function makeTempStore(): Promise<{ dir: string; store: AppStateStore }> {
  const dir = await mkdtemp(join(tmpdir(), 'kettu-beta-verify-'))
  tempDirs.push(dir)
  return { dir, store: await AppStateStore.load(dir) }
}

describe('parseBetaVoteRequest', () => {
  it('accepts approve votes without a reason and strips attachReport', () => {
    expect(
      parseBetaVoteRequest({ verdict: 'approve', reason: 'ignored', attachReport: true }),
    ).toEqual({
      verdict: 'approve',
      reason: null,
      attachReport: false,
    })
  })

  it('requires a non-empty reason for block votes and preserves attachReport', () => {
    expect(() => parseBetaVoteRequest({ verdict: 'block', reason: '   ' })).toThrow()
    expect(
      parseBetaVoteRequest({ verdict: 'block', reason: '  Terminal hangs  ', attachReport: true }),
    ).toEqual({
      verdict: 'block',
      reason: 'Terminal hangs',
      attachReport: true,
    })
  })

  it('rejects malformed payloads and invalid verdicts', () => {
    expect(() => parseBetaVoteRequest(null)).toThrow()
    expect(() => parseBetaVoteRequest({ verdict: 'maybe' })).toThrow()
    expect(() => parseBetaVoteRequest({ verdict: 'block', reason: 'x'.repeat(2001) })).toThrow()
  })
})

describe('BetaVerificationService', () => {
  it('accumulates active minutes across restarts and resets when app version changes', async () => {
    const { dir, store } = await makeTempStore()
    let version = '0.1.78'
    const events: BetaVerificationSnapshot[] = []
    const service = new BetaVerificationService({
      appState: store,
      currentVersion: () => version,
      isSignedIn: () => true,
      isCloudEnabled: () => true,
      fetchStatus: async () => makeStatus(),
      submitVote: async () => makeStatus(),
      onChanged: (snap) => events.push(snap),
    })

    expect(service.snapshot().activeMinutes).toBe(0)
    service.recordActiveMinute()
    service.recordActiveMinute()
    expect(service.snapshot().activeMinutes).toBe(2)
    expect(events.at(-1)?.activeMinutes).toBe(2)
    await store.flush()

    // Reloading on the same version resumes accumulated minutes.
    const reloadedStore = await AppStateStore.load(dir)
    const serviceSame = new BetaVerificationService({
      appState: reloadedStore,
      currentVersion: () => '0.1.78',
      isSignedIn: () => true,
      isCloudEnabled: () => true,
      fetchStatus: async () => makeStatus(),
      submitVote: async () => makeStatus(),
    })
    expect(serviceSame.snapshot().activeMinutes).toBe(2)
    serviceSame.recordActiveMinute()
    expect(serviceSame.snapshot().activeMinutes).toBe(3)
    await reloadedStore.flush()

    // Upgrading to a new version resets active minutes to 0.
    version = '0.1.79'
    const upgradedStore = await AppStateStore.load(dir)
    const serviceUpgraded = new BetaVerificationService({
      appState: upgradedStore,
      currentVersion: () => version,
      isSignedIn: () => true,
      isCloudEnabled: () => true,
      fetchStatus: async () => makeStatus({ version: '0.1.79' }),
      submitVote: async () => makeStatus({ version: '0.1.79' }),
    })
    expect(serviceUpgraded.snapshot().activeMinutes).toBe(0)
    expect(upgradedStore.get().versionActiveMinutes).toEqual({ version: '0.1.79', minutes: 0 })
    await upgradedStore.flush()
  })

  it('saves the minutes every ten, and the rest with another change, for sleep and at a quit', async () => {
    const { dir, store } = await makeTempStore()
    const service = new BetaVerificationService({
      appState: store,
      currentVersion: () => '0.1.78',
      isSignedIn: () => false,
      isCloudEnabled: () => false,
      fetchStatus: async () => makeStatus(),
      submitVote: async () => makeStatus(),
    })
    await store.flush()
    const count = (minutes: number): void => {
      for (let i = 0; i < minutes; i++) service.recordActiveMinute()
    }
    const schedule = vi.spyOn(JsonFileWriter.prototype, 'schedule')
    /** The minutes in each state handed to the file since this was asked last. */
    const saved = (): unknown[] => {
      const states = schedule.mock.calls.map(([state]) => state as AppState)
      schedule.mockClear()
      return states.map((state) => state.versionActiveMinutes?.minutes)
    }

    count(9)
    expect(service.snapshot().activeMinutes).toBe(9)
    expect(saved()).toEqual([])
    count(1)
    expect(saved()).toEqual([10])
    count(3)
    expect(saved()).toEqual([])
    store.update({ dismissedUpdate: '0.1.79' })
    expect(saved()).toEqual([13])
    count(1)
    service.pause()
    expect(saved()).toEqual([14])
    await store.flush()
    expect(saved()).toEqual([])
    count(1)
    await store.flush()
    expect(saved()).toEqual([15])
    const { versionActiveMinutes } = (await AppStateStore.load(dir)).get()
    expect(versionActiveMinutes).toEqual({ version: '0.1.78', minutes: 15 })
  })

  it('tracks prompt eligibility and scopes prompt dismissal to the running version', async () => {
    const { store } = await makeTempStore()
    store.update({ versionActiveMinutes: { version: '0.1.78', minutes: 9 } })
    let version = '0.1.78'
    const service = new BetaVerificationService({
      appState: store,
      currentVersion: () => version,
      isSignedIn: () => true,
      isCloudEnabled: () => true,
      fetchStatus: async (v) => makeStatus({ version: v }),
      submitVote: async () => makeStatus(),
    })

    const beforeTen = await service.getStatus(true)
    expect(beforeTen.activeMinutes).toBe(9)
    expect(isBetaPromptEligible(beforeTen)).toBe(false)

    const atTen = service.recordActiveMinute()
    expect(atTen.activeMinutes).toBe(10)
    expect(isBetaPromptEligible(atTen)).toBe(true)

    const dismissed = service.dismissPrompt()
    expect(dismissed.dismissedPrompt).toBe(true)
    expect(store.get().dismissedBetaPromptVersion).toBe('0.1.78')
    expect(isBetaPromptEligible(dismissed)).toBe(false)

    // A later version is not suppressed by an earlier version's dismissal.
    version = '0.1.79'
    expect(service.snapshot().dismissedPrompt).toBe(false)
    await store.flush()
  })

  it('suppresses all cloud requests in Local mode and when signed out', async () => {
    const { store } = await makeTempStore()
    let cloudEnabled = false
    let signedIn = true
    const fetchStatus = vi.fn(async () => makeStatus())
    const submitVote = vi.fn(async () => makeStatus())
    const changes: BetaVerificationSnapshot[] = []

    const service = new BetaVerificationService({
      appState: store,
      currentVersion: () => '0.1.78',
      isSignedIn: () => signedIn,
      isCloudEnabled: () => cloudEnabled,
      fetchStatus,
      submitVote,
      onChanged: (snap) => changes.push(snap),
    })

    const localSnap = await service.getStatus(true)
    expect(localSnap.cloudEnabled).toBe(false)
    expect(localSnap.signedIn).toBe(false)
    expect(localSnap.status).toBeNull()
    expect(fetchStatus).not.toHaveBeenCalled()
    await expect(service.vote({ verdict: 'approve' })).rejects.toThrow(/Local mode/i)

    // Enable cloud but signed out -> still no network requests.
    cloudEnabled = true
    signedIn = false
    const signedOutSnap = await service.getStatus(true)
    expect(signedOutSnap.cloudEnabled).toBe(true)
    expect(signedOutSnap.signedIn).toBe(false)
    expect(signedOutSnap.status).toBeNull()
    expect(fetchStatus).not.toHaveBeenCalled()
    await expect(service.vote({ verdict: 'approve' })).rejects.toBeInstanceOf(NotSignedIn)

    // Sign in -> fetches status, then switching back to Local mode clears cached status.
    signedIn = true
    const loaded = await service.getStatus(true)
    expect(loaded.status?.isActiveBeta).toBe(true)
    expect(fetchStatus).toHaveBeenCalledTimes(1)

    cloudEnabled = false
    service.onAccountOrCloudChanged()
    expect(service.snapshot().status).toBeNull()
    expect(changes.at(-1)?.cloudEnabled).toBe(false)
    await store.flush()
  })

  it('caches status within TTL and handles 404 and network failures without throwing', async () => {
    const { store } = await makeTempStore()
    let now = 1_000_000
    let behavior: 'ok' | '404' | 'network' = 'ok'
    const fetchStatus = vi.fn(async () => {
      if (behavior === '404') {
        throw new AccountServiceError('not_found', 'Not found', 404)
      }
      if (behavior === 'network') {
        throw new AccountNetworkError('Offline')
      }
      return makeStatus()
    })

    const service = new BetaVerificationService({
      appState: store,
      currentVersion: () => '0.1.78',
      isSignedIn: () => true,
      isCloudEnabled: () => true,
      fetchStatus,
      submitVote: async () => makeStatus(),
      now: () => now,
      cacheTtlMs: 600_000,
    })

    const first = await service.getStatus()
    expect(first.status?.version).toBe('0.1.78')
    expect(fetchStatus).toHaveBeenCalledTimes(1)

    // Cached within TTL.
    now += 60_000
    const cached = await service.getStatus()
    expect(cached.status?.version).toBe('0.1.78')
    expect(fetchStatus).toHaveBeenCalledTimes(1)

    // 404 clears status silently with no error surfaced.
    behavior = '404'
    const notFound = await service.getStatus(true)
    expect(notFound.status).toBeNull()
    expect(notFound.error).toBeUndefined()

    // Network failure resolves cleanly with error detail instead of throwing.
    behavior = 'network'
    const offline = await service.getStatus(true)
    expect(offline.status).toBeNull()
    expect(offline.error).toBe('Offline')
    await store.flush()
  })

  it('submits approve and block votes with optional non-blocking diagnostic report upload', async () => {
    const { store } = await makeTempStore()
    store.update({ versionActiveMinutes: { version: '0.1.78', minutes: 14 } })
    const sent: BetaVoteInput[] = []
    let reportResult: 'ok' | 'fail' = 'ok'

    const service = new BetaVerificationService({
      appState: store,
      currentVersion: () => '0.1.78',
      platform: 'darwin',
      arch: 'arm64',
      isSignedIn: () => true,
      isCloudEnabled: () => true,
      fetchStatus: async () => makeStatus(),
      submitDiagnosticReport: async () => {
        if (reportResult === 'fail') throw new Error('upload failed')
        return 'KR-7F3K2Q'
      },
      submitVote: async (input) => {
        sent.push(input)
        return makeStatus({
          myVote: {
            verdict: input.verdict,
            reason: input.reason ?? null,
            reportId: input.reportId ?? null,
            activeMinutes: input.activeMinutes,
            updatedAt: '2026-12-16T03:00:00Z',
            settlementStatus: 'pending',
            settledPoints: null,
          },
        })
      },
    })

    const approved = await service.vote({ verdict: 'approve' })
    expect(sent[0]).toEqual({
      version: '0.1.78',
      verdict: 'approve',
      os: 'darwin',
      arch: 'arm64',
      activeMinutes: 14,
      reason: null,
    })
    expect(approved.status?.myVote?.verdict).toBe('approve')

    const blockedWithReport = await service.vote({
      verdict: 'block',
      reason: 'Sidebar freezes after wake',
      attachReport: true,
    })
    expect(sent[1]).toEqual({
      version: '0.1.78',
      verdict: 'block',
      os: 'darwin',
      arch: 'arm64',
      activeMinutes: 14,
      reason: 'Sidebar freezes after wake',
      reportId: 'KR-7F3K2Q',
    })
    expect(blockedWithReport.status?.myVote?.reportId).toBe('KR-7F3K2Q')

    // Report upload failure falls back cleanly so the block vote still lands.
    reportResult = 'fail'
    const blockedFallback = await service.vote({
      verdict: 'block',
      reason: 'Editor loses focus',
      attachReport: true,
    })
    expect(sent[2]).toEqual({
      version: '0.1.78',
      verdict: 'block',
      os: 'darwin',
      arch: 'arm64',
      activeMinutes: 14,
      reason: 'Editor loses focus',
    })
    expect(blockedFallback.status?.myVote?.verdict).toBe('block')
    await store.flush()
  })

  it('revalidates stale cache before popping up the voting card at minActiveMinutes and on TTL expiry (#6505)', async () => {
    const { store } = await makeTempStore()
    store.update({ versionActiveMinutes: { version: '0.1.78', minutes: 9 } })
    let now = 1_000_000
    let serverStatus: BetaVerificationStatus = makeStatus({ minActiveMinutes: 10 })
    const fetchStatus = vi.fn(async () => serverStatus)
    const changes: BetaVerificationSnapshot[] = []

    const service = new BetaVerificationService({
      appState: store,
      currentVersion: () => '0.1.78',
      isSignedIn: () => true,
      isCloudEnabled: () => true,
      fetchStatus,
      submitVote: async () => serverStatus,
      onChanged: (snap) => changes.push(snap),
      now: () => now,
      cacheTtlMs: 600_000,
      promptRevalidateAgeMs: 60_000,
    })

    await service.getStatus(true)
    expect(fetchStatus).toHaveBeenCalledTimes(1)
    changes.length = 0

    // Server closes beta voting while client cache ages past promptRevalidateAgeMs.
    serverStatus = makeStatus({ isActiveBeta: false, gateStatus: 'full', minActiveMinutes: 10 })
    now += 120_000

    // Reaching minActiveMinutes must revalidate first and never emit a stale eligible prompt.
    const immediate = service.recordActiveMinute()
    expect(isBetaPromptEligible(immediate)).toBe(false)
    await vi.waitFor(() => {
      expect(fetchStatus).toHaveBeenCalledTimes(2)
    })
    expect(changes.every((snap) => !isBetaPromptEligible(snap))).toBe(true)
    expect(service.snapshot().status?.gateStatus).toBe('full')
    expect(isBetaPromptEligible(service.snapshot())).toBe(false)

    // When cache expires after OS suspend, resume() also triggers revalidation.
    serverStatus = makeStatus({ isActiveBeta: true, gateStatus: 'testing', minActiveMinutes: 10 })
    await service.getStatus(true)
    expect(fetchStatus).toHaveBeenCalledTimes(3)
    serverStatus = makeStatus({ isActiveBeta: false, gateStatus: 'rolling_out' })
    now += 600_000
    service.resume()
    await vi.waitFor(() => {
      expect(fetchStatus).toHaveBeenCalledTimes(4)
    })
    expect(service.snapshot().status?.gateStatus).toBe('rolling_out')
    await store.flush()
  })

  it('refreshes status and throws beta_voting_closed when vote submission is rejected after beta close (#6505)', async () => {
    const { store } = await makeTempStore()
    store.update({ versionActiveMinutes: { version: '0.1.78', minutes: 16 } })
    let serverStatus: BetaVerificationStatus = makeStatus({
      isActiveBeta: true,
      gateStatus: 'testing',
    })
    const fetchStatus = vi.fn(async () => serverStatus)
    const changes: BetaVerificationSnapshot[] = []

    const service = new BetaVerificationService({
      appState: store,
      currentVersion: () => '0.1.78',
      isSignedIn: () => true,
      isCloudEnabled: () => true,
      fetchStatus,
      submitVote: async () => {
        serverStatus = makeStatus({ isActiveBeta: false, gateStatus: 'full' })
        throw new AccountServiceError(
          'voting_closed',
          'Voting is closed because this Beta version is settled or no longer in testing.',
          409,
        )
      },
      onChanged: (snap) => changes.push(snap),
    })

    await service.getStatus(true)
    expect(isBetaPromptEligible(service.snapshot())).toBe(true)
    changes.length = 0

    await expect(service.vote({ verdict: 'approve' })).rejects.toThrow(
      BETA_VOTING_CLOSED_ERROR_CODE,
    )
    expect(fetchStatus).toHaveBeenCalledTimes(2)
    expect(changes.at(-1)?.status?.isActiveBeta).toBe(false)
    expect(changes.at(-1)?.status?.gateStatus).toBe('full')
    expect(isBetaPromptEligible(service.snapshot())).toBe(false)

    // Non-closed 400 error while voting is still open preserves the original error.
    const openServer = makeStatus({
      isActiveBeta: true,
      gateStatus: 'testing',
      minActiveMinutes: 30,
    })
    const openService = new BetaVerificationService({
      appState: store,
      currentVersion: () => '0.1.78',
      isSignedIn: () => true,
      isCloudEnabled: () => true,
      fetchStatus: async () => openServer,
      submitVote: async () => {
        throw new AccountServiceError(
          'insufficient_active_minutes',
          'Use longer before voting',
          400,
        )
      },
    })
    await expect(openService.vote({ verdict: 'approve' })).rejects.toThrow(
      'Use longer before voting',
    )
    await store.flush()
  })

  it('supports snoozing the prompt by 30 active minutes and revalidates before the second prompt (#6838)', async () => {
    const { store } = await makeTempStore()
    store.update({ versionActiveMinutes: { version: '0.1.82', minutes: 10 } })
    let now = 1_000_000
    const serverStatus = makeStatus({ version: '0.1.82', minActiveMinutes: 10 })
    const fetchStatus = vi.fn(async () => serverStatus)

    const service = new BetaVerificationService({
      appState: store,
      currentVersion: () => '0.1.82',
      isSignedIn: () => true,
      isCloudEnabled: () => true,
      fetchStatus,
      submitVote: async () => serverStatus,
      now: () => now,
      cacheTtlMs: 600_000,
      promptRevalidateAgeMs: 60_000,
    })

    await service.getStatus(true)
    expect(isBetaPromptEligible(service.snapshot())).toBe(true)

    const snoozed = service.snoozePrompt()
    expect(snoozed.snoozedUntilMinutes).toBe(40)
    expect(store.get().betaPromptSnooze).toEqual({ version: '0.1.82', untilMinutes: 40 })
    expect(isBetaPromptEligible(snoozed)).toBe(false)

    // Still ineligible at 39 active minutes.
    store.update({ versionActiveMinutes: { version: '0.1.82', minutes: 38 } })
    expect(isBetaPromptEligible(service.recordActiveMinute())).toBe(false)
    expect(service.snapshot().activeMinutes).toBe(39)

    // Crossing minute 40 with a stale cache triggers server revalidation before re-surfacing.
    now += 120_000
    const crossing = service.recordActiveMinute()
    expect(crossing.activeMinutes).toBe(40)
    expect(isBetaPromptEligible(crossing)).toBe(false)
    await vi.waitFor(() => {
      expect(fetchStatus).toHaveBeenCalledTimes(2)
    })
    expect(isBetaPromptEligible(service.snapshot())).toBe(true)
    await store.flush()
  })

  it('retries failed startup or threshold revalidation fetches and re-checks untracked beta releases (#6838)', async () => {
    const { store } = await makeTempStore()
    store.update({ versionActiveMinutes: { version: '0.1.83', minutes: 9 } })
    let now = 1_000_000
    let betaChannel = true
    let mode: 'fail' | 'untracked' | 'open' = 'fail'
    const fetchStatus = vi.fn(async () => {
      if (mode === 'fail') throw new AccountNetworkError('temporary network failure')
      if (mode === 'untracked') {
        return makeStatus({ version: '0.1.83', isActiveBeta: false, gateStatus: null })
      }
      return makeStatus({ version: '0.1.83', isActiveBeta: true, gateStatus: 'testing' })
    })

    const service = new BetaVerificationService({
      appState: store,
      currentVersion: () => '0.1.83',
      isSignedIn: () => true,
      isCloudEnabled: () => true,
      isBetaChannel: () => betaChannel,
      fetchStatus,
      submitVote: async () => makeStatus({ version: '0.1.83' }),
      now: () => now,
      cacheTtlMs: 600_000,
      retryDelayMs: 120_000,
    })

    // Initial fetch fails with transient network error.
    const failed = await service.getStatus(true)
    expect(failed.status).toBeNull()
    expect(failed.error).toContain('temporary network failure')

    // After retryDelayMs, recordActiveMinute automatically retries and caches untracked status.
    mode = 'untracked'
    now += 120_000
    service.recordActiveMinute()
    await vi.waitFor(() => {
      expect(fetchStatus).toHaveBeenCalledTimes(2)
    })
    expect(service.snapshot().status?.gateStatus).toBeNull()

    // After cacheTtlMs on the beta channel, untracked version is re-checked and discovers active beta.
    mode = 'open'
    now += 600_000
    service.recordActiveMinute()
    await vi.waitFor(() => {
      expect(fetchStatus).toHaveBeenCalledTimes(3)
    })
    expect(isBetaPromptEligible(service.snapshot())).toBe(true)

    // When channel is switched to beta with no open status cached, onChannelChanged refreshes.
    betaChannel = true
    service.onAccountOrCloudChanged()
    await vi.waitFor(() => {
      expect(fetchStatus).toHaveBeenCalledTimes(4)
    })
    await store.flush()
  })

  it('keeps recording active usage and allows approval voting while an active beta is blocked (#8110)', async () => {
    const { store } = await makeTempStore()
    store.update({ versionActiveMinutes: { version: '0.1.86', minutes: 9 } })
    let now = 1_765_000_000_000
    const blockedStatus = makeStatus({
      version: '0.1.86',
      isActiveBeta: true,
      gateStatus: 'blocked',
      minActiveMinutes: 10,
    })
    const fetchStatus = vi.fn(async () => blockedStatus)
    const submitVote = vi.fn(async () =>
      makeStatus({
        version: '0.1.86',
        isActiveBeta: true,
        gateStatus: 'testing',
        myVote: {
          verdict: 'approve',
          reason: null,
          reportId: null,
          activeMinutes: 10,
          updatedAt: '2026-12-20T00:00:00Z',
          settlementStatus: 'pending',
          settledPoints: null,
        },
      }),
    )

    const service = new BetaVerificationService({
      appState: store,
      currentVersion: () => '0.1.86',
      isSignedIn: () => true,
      isCloudEnabled: () => true,
      isBetaChannel: () => true,
      fetchStatus,
      submitVote,
      now: () => now,
      promptRevalidateAgeMs: 60_000,
    })

    await service.getStatus(true)
    now += 10_000
    const reached = service.recordActiveMinute()
    expect(reached.activeMinutes).toBe(10)
    expect(isBetaPromptEligible(reached)).toBe(true)

    const voted = await service.vote({ verdict: 'approve' })
    expect(submitVote).toHaveBeenCalledTimes(1)
    expect(voted.status?.gateStatus).toBe('testing')
    expect(voted.status?.myVote?.verdict).toBe('approve')
    await store.flush()
  })

  it('drops in-flight vote results after an account change or stop (#11965)', async () => {
    const { store } = await makeTempStore()
    store.update({ versionActiveMinutes: { version: '0.1.86', minutes: 30 } })
    let resolveVote!: (status: BetaVerificationStatus) => void
    const votePromise = new Promise<BetaVerificationStatus>((resolve) => {
      resolveVote = resolve
    })
    let resolveFetch!: (status: BetaVerificationStatus) => void
    const fetchStatus = vi.fn(
      () =>
        new Promise<BetaVerificationStatus>((resolve) => {
          resolveFetch = resolve
        }),
    )
    const events: BetaVerificationSnapshot[] = []
    const service = new BetaVerificationService({
      appState: store,
      currentVersion: () => '0.1.86',
      isSignedIn: () => true,
      isCloudEnabled: () => true,
      fetchStatus,
      submitVote: vi.fn(() => votePromise),
      onChanged: (snap) => events.push(snap),
    })

    const pending = service.vote({ verdict: 'approve' })
    service.onAccountOrCloudChanged()
    expect(service.snapshot().status).toBeNull()
    events.length = 0

    resolveVote(
      makeStatus({
        version: '0.1.86',
        myVote: {
          verdict: 'approve',
          reason: null,
          reportId: null,
          activeMinutes: 30,
          updatedAt: '2026-12-20T00:00:00Z',
          settlementStatus: 'pending',
          settledPoints: null,
        },
      }),
    )
    const returned = await pending
    expect(returned.status).toBeNull()
    expect(service.snapshot().status).toBeNull()
    expect(events).toEqual([])
    resolveFetch?.(makeStatus({ version: '0.1.86' }))

    // stop() while a vote is in flight also discards the late result without broadcasting.
    const stopEvents: BetaVerificationSnapshot[] = []
    let resolveStopVote!: (status: BetaVerificationStatus) => void
    const stopService = new BetaVerificationService({
      appState: store,
      currentVersion: () => '0.1.86',
      isSignedIn: () => true,
      isCloudEnabled: () => true,
      fetchStatus: vi.fn(async () => makeStatus({ version: '0.1.86' })),
      submitVote: vi.fn(
        () =>
          new Promise<BetaVerificationStatus>((resolve) => {
            resolveStopVote = resolve
          }),
      ),
      onChanged: (snap) => stopEvents.push(snap),
    })
    const pendingStop = stopService.vote({ verdict: 'approve' })
    stopService.stop()
    resolveStopVote(makeStatus({ version: '0.1.86' }))
    expect((await pendingStop).status).toBeNull()
    expect(stopEvents).toEqual([])
    await store.flush()
  })

  it('does not submit a vote if account changes while diagnostic report is uploading (#11965)', async () => {
    const { store } = await makeTempStore()
    store.update({ versionActiveMinutes: { version: '0.1.86', minutes: 30 } })
    let resolveReport!: (id: string) => void
    const submitDiagnosticReport = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveReport = resolve
        }),
    )
    const submitVote = vi.fn(async () => makeStatus({ version: '0.1.86' }))
    const service = new BetaVerificationService({
      appState: store,
      currentVersion: () => '0.1.86',
      isSignedIn: () => true,
      isCloudEnabled: () => true,
      fetchStatus: vi.fn(async () => makeStatus({ version: '0.1.86' })),
      submitDiagnosticReport,
      submitVote,
    })

    const pending = service.vote({
      verdict: 'block',
      reason: 'Crashes on start',
      attachReport: true,
    })
    await vi.waitFor(() => expect(submitDiagnosticReport).toHaveBeenCalledTimes(1))
    service.onAccountOrCloudChanged()
    resolveReport('rep_123')
    const returned = await pending
    expect(submitVote).not.toHaveBeenCalled()
    expect(returned.status?.myVote ?? null).toBeNull()
    await store.flush()
  })

  it('keeps the later vote when two concurrent votes settle out of order (#11965)', async () => {
    const { store } = await makeTempStore()
    store.update({ versionActiveMinutes: { version: '0.1.86', minutes: 30 } })
    const resolvers: ((status: BetaVerificationStatus) => void)[] = []
    const submitVote = vi.fn(
      () =>
        new Promise<BetaVerificationStatus>((resolve) => {
          resolvers.push(resolve)
        }),
    )
    const events: BetaVerificationSnapshot[] = []
    const service = new BetaVerificationService({
      appState: store,
      currentVersion: () => '0.1.86',
      isSignedIn: () => true,
      isCloudEnabled: () => true,
      fetchStatus: vi.fn(async () => makeStatus({ version: '0.1.86' })),
      submitVote,
      onChanged: (snap) => events.push(snap),
    })

    const first = service.vote({ verdict: 'approve' })
    const second = service.vote({ verdict: 'block', reason: 'Found regression' })
    expect(resolvers).toHaveLength(2)

    const blockStatus = makeStatus({
      version: '0.1.86',
      myVote: {
        verdict: 'block',
        reason: 'Found regression',
        reportId: null,
        activeMinutes: 30,
        updatedAt: '2026-12-20T00:01:00Z',
        settlementStatus: 'pending',
        settledPoints: null,
      },
    })
    const approveStatus = makeStatus({
      version: '0.1.86',
      myVote: {
        verdict: 'approve',
        reason: null,
        reportId: null,
        activeMinutes: 30,
        updatedAt: '2026-12-20T00:00:00Z',
        settlementStatus: 'pending',
        settledPoints: null,
      },
    })
    resolvers[1]!(blockStatus)
    await second
    expect(service.snapshot().status?.myVote?.verdict).toBe('block')
    const broadcastCountAfterSecond = events.length

    resolvers[0]!(approveStatus)
    const firstResult = await first
    expect(firstResult.status?.myVote?.verdict).toBe('block')
    expect(service.snapshot().status?.myVote?.verdict).toBe('block')
    expect(events).toHaveLength(broadcastCountAfterSecond)
    await store.flush()
  })
})
