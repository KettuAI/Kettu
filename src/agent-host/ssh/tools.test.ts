import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildSshRevokeLeaseParams,
  type ManagedSshServer,
  type SshAccessLease,
  type SshAuditRecord,
  type SshVaultSnapshot,
} from '@shared/ssh-vault'
import { SshExecAbortedError } from './client-pool'
import {
  SSH_EXEC,
  SSH_FORWARD_PORT,
  SSH_LIST_PORTS,
  SSH_LIST_SERVERS,
  SSH_READ_FILE,
  SSH_REQUEST_ACCESS,
  SSH_TOOLS,
  SshTools,
  type SshAccessAnswer,
  type SshExecAnswer,
  type SshToolsDeps,
} from './tools'

const STANDARD_SERVER: ManagedSshServer = {
  id: 'std-1',
  alias: 'stage-web-01',
  host: '10.0.0.11',
  port: 22,
  username: 'ops',
  groups: ['stage'],
  tier: 'standard',
  note: '',
  hostKey: { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:stage', verifiedAt: 1 },
  updatedAt: 1,
}

const PROD_SERVER: ManagedSshServer = {
  id: 'prod-1',
  alias: 'prod-web-01',
  host: '10.0.0.10',
  port: 22,
  username: 'ops',
  groups: ['prod'],
  tier: 'production',
  note: '',
  hostKey: { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:prod', verifiedAt: 1 },
  updatedAt: 1,
}

const VAULT: SshVaultSnapshot = {
  enabled: true,
  servers: [PROD_SERVER, STANDARD_SERVER],
  credentials: [],
  plainTextSecrets: false,
}

function createHarness(options: { waitMs?: number; deps?: Partial<SshToolsDeps> } = {}) {
  let execResolve: ((answer: SshExecAnswer) => void) | null = null
  let accessResolve: ((answer: SshAccessAnswer) => void) | null = null
  const execAsks: string[] = []
  const execDrafts: Parameters<SshToolsDeps['askExec']>[1][] = []
  const accessAsks: string[] = []
  const execUpdates: { entryId: string; changes: Record<string, unknown> }[] = []
  const accessSettlements: { entryId: string; outcome: Record<string, unknown> }[] = []
  const told: { sessionId: string; text: string }[] = []
  const audits: SshAuditRecord[] = []
  const leaseSnapshots: SshAccessLease[][] = []
  const revokedEntries: { sessionId: string; leaseId: string; closed: number }[] = []

  const tools = new SshTools({
    hostName: () => 'Test Host',
    vault: () => VAULT,
    secrets: () => ({ byId: {}, plainText: false }),
    sessionMode: () => ({ mode: 'auto', tier: 'ask', unattended: false, agentName: 'agy' }),
    askAccess: () => {
      const entryId = `access-${accessAsks.length + 1}`
      accessAsks.push(entryId)
      const answer = new Promise<SshAccessAnswer>((resolve) => {
        accessResolve = resolve
      })
      return { entryId, answer }
    },
    settleAccess: (_sessionId, entryId, outcome) => {
      accessSettlements.push({ entryId, outcome: outcome as unknown as Record<string, unknown> })
    },
    askExec: (_sessionId, draft) => {
      const entryId = `exec-${execAsks.length + 1}`
      execAsks.push(entryId)
      execDrafts.push(draft)
      const answer = new Promise<SshExecAnswer>((resolve) => {
        execResolve = resolve
      })
      return { entryId, answer }
    },
    recordExecDirect: () => 'direct-1',
    updateExec: (_sessionId, entryId, changes) => {
      execUpdates.push({ entryId, changes: changes as unknown as Record<string, unknown> })
    },
    askRollout: () => Promise.resolve({ decision: 'stop' }),
    recordAlert: () => {},
    markLeaseRevokedOnEntry: (sessionId, leaseId, closed) => {
      revokedEntries.push({ sessionId, leaseId, closed })
    },
    onLeasesChanged: (active) => {
      leaseSnapshots.push(active)
    },
    audit: (record) => {
      audits.push(record)
    },
    tell: (sessionId, text) => {
      told.push({ sessionId, text })
    },
    waitMs: options.waitMs ?? 50,
    ...options.deps,
  })

  const execSpy = vi.spyOn(tools.pool, 'exec').mockResolvedValue({
    exitCode: 0,
    stdout: 'restarted nginx ok\n',
    stderr: '',
    truncated: false,
    timedOut: false,
    durationMs: 12,
  })

  return {
    tools,
    execSpy,
    execAsks,
    execDrafts,
    accessAsks,
    execUpdates,
    accessSettlements,
    told,
    audits,
    leaseSnapshots,
    revokedEntries,
    answerExec: (answer: SshExecAnswer) => {
      const fn = execResolve
      execResolve = null
      fn?.(answer)
    },
    answerAccess: (answer: SshAccessAnswer) => {
      const fn = accessResolve
      accessResolve = null
      fn?.(answer)
    },
  }
}

describe('SshTools approval wait and late-answer contract', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('documents the pending retry and late-answer contract on ssh_exec and ssh_request_access', () => {
    const execTool = SSH_TOOLS.find((t) => t.name === SSH_EXEC)
    const accessTool = SSH_TOOLS.find((t) => t.name === SSH_REQUEST_ACCESS)
    expect(execTool?.description).toContain('status "pending"')
    expect(execTool?.description).toContain('NOT executed yet')
    expect(accessTool?.description).toContain('~20s')
    expect(accessTool?.description).toContain('status "pending"')
  })

  it('returns an explicit non-executed pending payload after waitMs and reuses the card on retry', async () => {
    vi.useFakeTimers()
    const h = createHarness({ waitMs: 50 })
    const caller = { sessionId: 's-1' } as never
    h.tools.leases.grant({
      sessionId: 's-1',
      agentName: 'agy',
      servers: [PROD_SERVER],
      level: 'exec',
      durationMinutes: 15,
      approvedByDevice: 'Test Host',
    })

    const first = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'systemctl restart nginx' },
      caller,
    )
    await vi.advanceTimersByTimeAsync(50)
    const pending = await first
    expect(pending.isError).toBeUndefined()
    expect(pending.structuredContent).toMatchObject({
      status: 'pending',
      executed: false,
      actionRequired: 'retry_same_args',
    })
    expect((pending.content[0] as { text: string }).text).toContain(
      'has NOT been approved or executed yet',
    )
    expect(h.execAsks).toHaveLength(1)
    expect(h.execSpy).not.toHaveBeenCalled()

    // Retrying with the exact same arguments joins the same card without opening a second one.
    const retry = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'systemctl restart nginx' },
      caller,
    )
    expect(h.execAsks).toHaveLength(1)

    h.answerExec({ decision: 'run', canary: false })
    const done = await retry
    expect(done.isError).toBeUndefined()
    expect(done.structuredContent).toMatchObject({ status: 'done', succeeded: 1 })
    expect(h.execSpy).toHaveBeenCalledTimes(1)
    // Handled in-turn, so no late `tell` notification is sent.
    expect(h.told).toEqual([])
    h.tools.disconnectAll()
  })

  it('keeps an unanswered ssh_exec job alive past abortTurn, runs when approved later, and reports output via tell', async () => {
    vi.useFakeTimers()
    const h = createHarness({ waitMs: 50 })
    const caller = { sessionId: 's-late' } as never
    h.tools.leases.grant({
      sessionId: 's-late',
      agentName: 'agy',
      servers: [PROD_SERVER],
      level: 'exec',
      durationMinutes: 15,
      approvedByDevice: 'Test Host',
    })

    const first = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'systemctl restart nginx' },
      caller,
    )
    await vi.advanceTimersByTimeAsync(50)
    await first

    // Agent does not retry and ends its turn while the approval card is still open.
    h.tools.abortTurn('s-late')
    expect(h.told).toEqual([])

    // User approves after the turn ended -> command runs and Kettu notifies the session.
    h.answerExec({ decision: 'run', canary: false })
    await vi.waitFor(() => expect(h.told).toHaveLength(1))
    expect(h.execSpy).toHaveBeenCalledTimes(1)
    expect(h.told[0]!.sessionId).toBe('s-late')
    expect(h.told[0]!.text).toContain('prod-web-01')
    expect(h.told[0]!.text).toContain('restarted nginx ok')

    // tellJob cleared pendingJobs when reporting, so calling the same args again in the woken
    // turn opens a fresh approval card and executes anew instead of replaying the stale result.
    h.execSpy.mockResolvedValueOnce({
      exitCode: 0,
      stdout: 'restarted nginx second run\n',
      stderr: '',
      truncated: false,
      timedOut: false,
      durationMs: 14,
    })
    const next = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'systemctl restart nginx' },
      caller,
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(h.execAsks).toHaveLength(2)
    h.answerExec({ decision: 'run', canary: false })
    const secondDone = await next
    expect(secondDone.isError).toBeUndefined()
    expect(secondDone.structuredContent).toMatchObject({ status: 'done', succeeded: 1 })
    expect((secondDone.content[0] as { text: string }).text).toContain('restarted nginx second run')
    expect(h.execSpy).toHaveBeenCalledTimes(2)
    h.tools.disconnectAll()
  })

  it('notifies via tell on late denial, stays silent on expired/ended, and clears jobs on abortSession', async () => {
    vi.useFakeTimers()
    const h = createHarness({ waitMs: 50 })
    const caller = { sessionId: 's-deny' } as never
    h.tools.leases.grant({
      sessionId: 's-deny',
      agentName: 'agy',
      servers: [PROD_SERVER],
      level: 'exec',
      durationMinutes: 15,
      approvedByDevice: 'Test Host',
    })

    // 1. Late user denial notifies the session and clears pendingJobs so the woken turn can retry.
    const call1 = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'rm -rf /tmp/old' },
      caller,
    )
    await vi.advanceTimersByTimeAsync(50)
    await call1
    h.tools.abortTurn('s-deny')
    h.answerExec({ decision: 'deny' })
    await vi.waitFor(() => expect(h.told).toHaveLength(1))
    expect(h.told[0]!.text).toContain('User denied the SSH command')

    // Retrying the exact same command in the woken turn (before any further abortTurn) opens a
    // fresh approval card and executes when approved instead of returning stale "User denied".
    h.execSpy.mockResolvedValueOnce({
      exitCode: 0,
      stdout: 'cleaned /tmp/old on retry\n',
      stderr: '',
      truncated: false,
      timedOut: false,
      durationMs: 10,
    })
    const retryAfterDeny = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'rm -rf /tmp/old' },
      caller,
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(h.execAsks).toHaveLength(2)
    h.answerExec({ decision: 'run', canary: false })
    const retriedResult = await retryAfterDeny
    expect(retriedResult.isError).toBeUndefined()
    expect(retriedResult.structuredContent).toMatchObject({ status: 'done', succeeded: 1 })
    expect((retriedResult.content[0] as { text: string }).text).toContain(
      'cleaned /tmp/old on retry',
    )
    expect(h.execSpy).toHaveBeenCalledTimes(1)
    h.tools.abortTurn('s-deny')

    // 2. Late expiration settles the entry cleanly without waking the agent.
    const call2 = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'rm -rf /tmp/old2' },
      caller,
    )
    await vi.advanceTimersByTimeAsync(50)
    await call2
    h.tools.abortTurn('s-deny')
    h.answerExec({ decision: 'expired' })
    await vi.waitFor(() =>
      expect(
        h.execUpdates.some((u) => (u.changes.outcome as { kind?: string })?.kind === 'expired'),
      ).toBe(true),
    )
    expect(h.told).toHaveLength(1)

    // 3. Session close / abortSession silences any late resolution.
    const call3 = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'rm -rf /tmp/old3' },
      caller,
    )
    await vi.advanceTimersByTimeAsync(50)
    await call3
    h.tools.abortSession('s-deny')
    h.answerExec({ decision: 'ended' })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.told).toHaveLength(1)
    h.tools.disconnectAll()
  })

  it('keeps ssh_request_access alive past abortTurn and tells the session once granted', async () => {
    vi.useFakeTimers()
    const h = createHarness({ waitMs: 50 })
    const caller = { sessionId: 's-access' } as never

    const first = h.tools.call(
      SSH_REQUEST_ACCESS,
      { servers: ['prod-web-01'], level: 'exec', reason: 'Inspect service logs' },
      caller,
    )
    await vi.advanceTimersByTimeAsync(50)
    const pending = await first
    expect(pending.structuredContent).toMatchObject({ status: 'pending', executed: false })

    h.tools.abortTurn('s-access')
    h.answerAccess({ decision: 'allow', durationMinutes: 15 })
    await vi.waitFor(() => expect(h.told).toHaveLength(1))
    expect(h.tools.leases.hasAccess('s-access', [PROD_SERVER.id], 'exec')).toBe(true)
    expect(h.told[0]!.text).toContain('Granted exec SSH access')

    // After the lease is revoked, calling ssh_request_access with the exact same arguments in
    // the woken turn opens a new approval card instead of replaying the stale grant.
    const firstLease = h.tools.leases.listActive()[0]!
    expect(h.tools.leases.revoke(firstLease.id)?.id).toBe(firstLease.id)
    expect(h.tools.leases.hasAccess('s-access', [PROD_SERVER.id], 'exec')).toBe(false)

    const retryGrant = h.tools.call(
      SSH_REQUEST_ACCESS,
      { servers: ['prod-web-01'], level: 'exec', reason: 'Inspect service logs' },
      caller,
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(h.accessAsks).toHaveLength(2)
    h.answerAccess({ decision: 'allow', durationMinutes: 30 })
    const regranted = await retryGrant
    expect(regranted.isError).toBeUndefined()
    expect(regranted.structuredContent).toMatchObject({ status: 'granted', level: 'exec' })
    expect((regranted.structuredContent as { leaseId?: string }).leaseId).not.toBe(firstLease.id)
    expect(h.tools.leases.hasAccess('s-access', [PROD_SERVER.id], 'exec')).toBe(true)
    h.tools.disconnectAll()
  })

  it('clears pendingJobs when tellJob reports late ssh_request_access denial or pre-abortTurn completion (#7681)', async () => {
    vi.useFakeTimers()
    const h = createHarness({ waitMs: 50 })
    const caller = { sessionId: 's-7681' } as never

    // 1. Late ssh_request_access denial: retrying with identical args in the woken turn asks again.
    const firstAccess = h.tools.call(
      SSH_REQUEST_ACCESS,
      { servers: ['prod-web-01'], level: 'exec', reason: 'Deploy release' },
      caller,
    )
    await vi.advanceTimersByTimeAsync(50)
    await firstAccess
    h.tools.abortTurn('s-7681')
    h.answerAccess({ decision: 'deny' })
    await vi.waitFor(() => expect(h.told).toHaveLength(1))
    expect(h.told[0]!.text).toContain('User denied the SSH access request')

    const retryAccess = h.tools.call(
      SSH_REQUEST_ACCESS,
      { servers: ['prod-web-01'], level: 'exec', reason: 'Deploy release' },
      caller,
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(h.accessAsks).toHaveLength(2)
    h.answerAccess({ decision: 'allow', durationMinutes: 15 })
    const granted = await retryAccess
    expect(granted.isError).toBeUndefined()
    expect(granted.structuredContent).toMatchObject({ status: 'granted', level: 'exec' })
    expect(h.tools.leases.hasAccess('s-7681', [PROD_SERVER.id], 'exec')).toBe(true)

    // 2. Job settles while waiting === 0 before abortTurn, then abortTurn triggers tellJob:
    // retrying the exact same ssh_exec in the woken turn still executes freshly.
    h.execSpy
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: 'first run output\n',
        stderr: '',
        truncated: false,
        timedOut: false,
        durationMs: 10,
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: 'second run output\n',
        stderr: '',
        truncated: false,
        timedOut: false,
        durationMs: 10,
      })

    const firstExec = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'systemctl status nginx' },
      caller,
    )
    await vi.advanceTimersByTimeAsync(50)
    await firstExec

    // Answer arrives before abortTurn while waiting === 0; abortTurn then reports via tellJob.
    h.answerExec({ decision: 'run', canary: false })
    await vi.waitFor(() => expect(h.execSpy).toHaveBeenCalledTimes(1))
    expect(h.told).toHaveLength(1)
    h.tools.abortTurn('s-7681')
    expect(h.told).toHaveLength(2)
    expect(h.told[1]!.text).toContain('first run output')

    const secondExec = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'systemctl status nginx' },
      caller,
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(h.execAsks).toHaveLength(2)
    h.answerExec({ decision: 'run', canary: false })
    const secondRes = await secondExec
    expect(secondRes.isError).toBeUndefined()
    expect((secondRes.content[0] as { text: string }).text).toContain('second run output')
    expect(h.execSpy).toHaveBeenCalledTimes(2)
    h.tools.disconnectAll()
  })

  it('keeps an approved long-running ssh_exec alive past abortTurn, reports running_in_background, and honors timeoutSec > 60s', async () => {
    vi.useFakeTimers()
    const h = createHarness({ waitMs: 20_000 })
    const caller = { sessionId: 's-long' } as never
    h.tools.leases.grant({
      sessionId: 's-long',
      agentName: 'agy',
      servers: [PROD_SERVER],
      level: 'exec',
      durationMinutes: 30,
      approvedByDevice: 'Test Host',
    })

    let observedSignal: AbortSignal | undefined
    let observedTimeoutSec: number | undefined
    let observedSurviveTurnEnd: boolean | undefined
    let finishRemote: (() => void) | null = null
    h.execSpy.mockImplementation((req) => {
      observedSignal = req.signal
      observedTimeoutSec = req.timeoutSec
      observedSurviveTurnEnd = req.surviveTurnEnd
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve({
            exitCode: 0,
            stdout: 'apt-get install completed\n',
            stderr: '',
            truncated: false,
            timedOut: false,
            remoteStarted: true,
            durationMs: 120_000,
          })
        }, 120_000)
        req.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            reject(new SshExecAbortedError({ remoteStarted: true, alias: req.server.alias }))
          },
          { once: true },
        )
        finishRemote = () => {
          clearTimeout(timer)
          resolve({
            exitCode: 0,
            stdout: 'apt-get install completed\n',
            stderr: '',
            truncated: false,
            timedOut: false,
            remoteStarted: true,
            durationMs: 120_000,
          })
        }
      })
    })
    const disconnectSpy = vi.spyOn(h.tools.pool, 'disconnectSession')

    // T=0s: initial call opens approval card and returns pending at 20s.
    const call1 = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'apt-get install -y nginx', timeoutSec: 300 },
      caller,
    )
    await vi.advanceTimersByTimeAsync(20_000)
    const pending = await call1
    expect(pending.structuredContent).toMatchObject({ status: 'pending', executed: false })

    // T=20s: agent retries while user clicks Allow at T=25s; command starts running for 120s.
    const call2 = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'apt-get install -y nginx', timeoutSec: 300 },
      caller,
    )
    await vi.advanceTimersByTimeAsync(5_000)
    h.answerExec({ decision: 'run', canary: false })
    await vi.advanceTimersByTimeAsync(15_000)

    // T=40s: waitMs elapses while remote command is actively running -> reports running_in_background.
    const running = await call2
    expect(running.isError).toBeUndefined()
    expect(running.structuredContent).toMatchObject({
      status: 'running_in_background',
      approved: true,
      executed: true,
      running: true,
      remoteStarted: true,
      timeoutSec: 300,
      actionRequired: 'retry_same_args',
    })
    expect((running.content[0] as { text: string }).text).toContain('currently running')
    expect((running.content[0] as { text: string }).text).toContain('do NOT start a duplicate')
    expect(observedTimeoutSec).toBe(300)
    expect(observedSurviveTurnEnd).toBe(true)

    // T=42s and T=80s: agent ends turns while approved command is still running -> NOT aborted!
    h.tools.abortTurn('s-long')
    expect(disconnectSpy).toHaveBeenCalledWith('s-long', { keepHeld: true })
    expect(observedSignal?.aborted).toBe(false)
    expect(h.told).toEqual([])

    await vi.advanceTimersByTimeAsync(40_000)
    h.tools.abortTurn('s-long')
    expect(observedSignal?.aborted).toBe(false)
    expect(h.told).toEqual([])

    // T=145s (120s after approval, well past 60s and within timeoutSec: 300): command completes.
    await vi.advanceTimersByTimeAsync(65_000)
    await vi.waitFor(() => expect(h.told).toHaveLength(1))
    expect(h.told[0]!.text).toContain('1/1 succeeded')
    expect(h.told[0]!.text).toContain('apt-get install completed')
    expect(h.told[0]!.text).not.toContain('Cancelled')
    expect(finishRemote).not.toBeNull()

    // After the long-running job completes and tellJob notifies the session, re-running the same
    // command in the woken turn opens a fresh card and executes again instead of replaying stale output.
    h.execSpy.mockResolvedValueOnce({
      exitCode: 0,
      stdout: 'nginx already newest version\n',
      stderr: '',
      truncated: false,
      timedOut: false,
      remoteStarted: true,
      durationMs: 20,
    })
    const rerun = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'apt-get install -y nginx', timeoutSec: 300 },
      caller,
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(h.execAsks).toHaveLength(2)
    h.answerExec({ decision: 'run', canary: false })
    const rerunResult = await rerun
    expect(rerunResult.isError).toBeUndefined()
    expect((rerunResult.content[0] as { text: string }).text).toContain(
      'nginx already newest version',
    )
    expect(h.execSpy).toHaveBeenCalledTimes(2)
    h.tools.disconnectAll()
  })

  it('distinguishes denied, pre-launch cancelled, timed_out, aborted_after_launch, and disconnected_after_launch', async () => {
    const h = createHarness({ waitMs: 500 })
    const caller = { sessionId: 's-states' } as never
    h.tools.leases.grant({
      sessionId: 's-states',
      agentName: 'agy',
      servers: [PROD_SERVER, STANDARD_SERVER],
      level: 'exec',
      durationMinutes: 30,
      approvedByDevice: 'Test Host',
    })

    // 1. User denial -> denied, executed: false, remoteStarted: false.
    const denyCall = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'systemctl restart nginx' },
      caller,
    )
    await vi.waitFor(() => expect(h.execAsks).toHaveLength(1))
    h.answerExec({ decision: 'deny' })
    const denied = await denyCall
    expect(denied.isError).toBe(true)
    expect(denied.structuredContent).toMatchObject({
      status: 'denied',
      executed: false,
      remoteStarted: false,
      maybeStillRunning: false,
    })

    // 2. Pre-launch cancellation -> cancelled, remoteStarted: false, maybeStillRunning: false.
    let preCancelStarted!: () => void
    const preCancelReady = new Promise<void>((resolve) => {
      preCancelStarted = resolve
    })
    h.execSpy.mockImplementationOnce(
      (req) =>
        new Promise((_resolve, reject) => {
          preCancelStarted()
          req.signal?.addEventListener(
            'abort',
            () => reject(new SshExecAbortedError({ remoteStarted: false })),
            { once: true },
          )
        }),
    )
    const preCancelCall = h.tools.call(
      SSH_EXEC,
      { servers: ['stage-web-01'], command: 'echo hi', timeoutSec: 120 },
      caller,
    )
    await preCancelReady
    h.tools.abortTurn('s-states')
    const preCancelled = await preCancelCall
    expect(preCancelled.structuredContent).toMatchObject({
      status: 'cancelled',
      remoteStarted: false,
      maybeStillRunning: false,
    })
    expect((preCancelled.content[0] as { text: string }).text).toContain(
      'Cancelled before remote execution',
    )

    // 3. Execution timeout -> timed_out, remoteStarted: true, maybeStillRunning: true.
    h.execSpy.mockResolvedValueOnce({
      exitCode: null,
      stdout: 'Reading package lists...\n',
      stderr: '',
      truncated: false,
      timedOut: true,
      remoteStarted: true,
      durationMs: 300_000,
    })
    const timedOutCall = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'apt-get upgrade -y', timeoutSec: 300 },
      caller,
    )
    await vi.waitFor(() => expect(h.execAsks).toHaveLength(2))
    h.answerExec({ decision: 'run', canary: false })
    const timedOut = await timedOutCall
    expect(timedOut.structuredContent).toMatchObject({
      status: 'timed_out',
      remoteStarted: true,
      maybeStillRunning: true,
      timedOut: 1,
    })
    expect((timedOut.content[0] as { text: string }).text).toContain('Timed out after 300s')
    expect((timedOut.content[0] as { text: string }).text).toContain('may still be running')
    const timedOutSettled = h.execUpdates.at(-1)?.changes.outcome as {
      kind?: string
      nodes?: { status: string; error?: string }[]
    }
    expect(timedOutSettled.kind).toBe('done')
    expect(timedOutSettled.nodes?.[0]?.status).toBe('timeout')
    expect(timedOutSettled.nodes?.[0]?.error).toContain('may still be running')

    // 4. Post-launch abort -> aborted_after_launch (NOT cancelled!), preserves partial stdout.
    let postAbortStarted!: () => void
    const postAbortReady = new Promise<void>((resolve) => {
      postAbortStarted = resolve
    })
    h.execSpy.mockImplementationOnce(
      (req) =>
        new Promise((_resolve, reject) => {
          postAbortStarted()
          req.signal?.addEventListener(
            'abort',
            () =>
              reject(
                new SshExecAbortedError({
                  remoteStarted: true,
                  alias: req.server.alias,
                  stdout: 'Setting up nginx...\n',
                  stderr: '',
                  durationMs: 42_000,
                }),
              ),
            { once: true },
          )
        }),
    )
    const postAbortCall = h.tools.call(
      SSH_EXEC,
      { servers: ['stage-web-01'], command: 'sleep 120', timeoutSec: 300 },
      caller,
    )
    await postAbortReady
    h.tools.abortTurn('s-states')
    const postAborted = await postAbortCall
    expect(postAborted.structuredContent).toMatchObject({
      status: 'aborted_after_launch',
      remoteStarted: true,
      maybeStillRunning: true,
      abortedAfterLaunch: 1,
    })
    expect((postAborted.content[0] as { text: string }).text).toContain('may still be running')
    expect((postAborted.content[0] as { text: string }).text).not.toMatch(/^Cancelled:/i)
    const abortedResults = (
      postAborted.structuredContent as { results: { stdout?: string; status: string }[] }
    ).results
    expect(abortedResults[0]?.stdout).toBe('Setting up nginx...\n')
    expect(abortedResults[0]?.status).toBe('failed')

    // 5. Mid-command channel drop -> disconnected_after_launch, preserves partial stdout.
    h.execSpy.mockResolvedValueOnce({
      exitCode: null,
      stdout: 'Unpacking package...\n',
      stderr: '',
      truncated: false,
      timedOut: false,
      remoteStarted: true,
      disconnectedAfterLaunch: true,
      durationMs: 18_000,
    })
    const droppedCall = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'dpkg --configure -a', timeoutSec: 300 },
      caller,
    )
    await vi.waitFor(() => expect(h.execAsks).toHaveLength(3))
    h.answerExec({ decision: 'run', canary: false })
    const dropped = await droppedCall
    expect(dropped.structuredContent).toMatchObject({
      status: 'disconnected_after_launch',
      remoteStarted: true,
      maybeStillRunning: true,
      disconnectedAfterLaunch: 1,
    })
    expect((dropped.content[0] as { text: string }).text).toContain('may still be running')
    const droppedResults = (
      dropped.structuredContent as { results: { stdout?: string; error?: string }[] }
    ).results
    expect(droppedResults[0]?.stdout).toBe('Unpacking package...\n')
    expect(droppedResults[0]?.error).toContain('may still be running')

    h.tools.disconnectAll()
  })
})

describe('SshTools after the master switch goes off', () => {
  it('voids cards asked before it: a late approval runs nothing and grants nothing', async () => {
    const h = createHarness()
    const caller = { sessionId: 's-off' } as never
    h.tools.leases.grant({
      sessionId: 's-off',
      agentName: 'agy',
      servers: [PROD_SERVER],
      level: 'exec',
      durationMinutes: 15,
      approvedByDevice: 'Mac',
    })
    const run = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'sudo systemctl restart nginx' },
      caller,
    )
    const access = h.tools.call(
      SSH_REQUEST_ACCESS,
      { servers: ['stage-web-01'], level: 'exec', reason: 'Look at the logs' },
      caller,
    )
    await vi.waitFor(() => {
      expect(h.execAsks).toHaveLength(1)
      expect(h.accessAsks).toHaveLength(1)
    })

    h.tools.disconnectAll()
    h.answerExec({ decision: 'run', canary: false })
    h.answerAccess({ decision: 'allow', durationMinutes: 15 })

    await Promise.all([run, access])
    await vi.waitFor(() => {
      expect(h.execUpdates.at(-1)?.changes).toMatchObject({ outcome: { kind: 'ended' } })
      expect(h.accessSettlements.at(-1)?.outcome).toEqual({ kind: 'ended' })
    })
    expect(h.execSpy).not.toHaveBeenCalled()
    expect(h.tools.leases.listActive()).toEqual([])
  })

  const AUTO = { mode: 'auto', tier: 'auto', unattended: false, agentName: 'agy' } as const
  const ASK = { mode: 'ask', tier: 'ask', unattended: false, agentName: 'agy' } as const

  it.each([
    ['ssh_request_access in Auto', AUTO, SSH_REQUEST_ACCESS],
    ['ssh_request_access in Ask', ASK, SSH_REQUEST_ACCESS],
    ['ssh_read_file in Auto', AUTO, SSH_READ_FILE],
    ['ssh_exec in Auto', AUTO, SSH_EXEC],
    ['ssh_exec needing a card in Auto', AUTO, SSH_EXEC, 'prod-web-01'],
    ['ssh_list_ports in Auto', AUTO, SSH_LIST_PORTS],
    ['ssh_forward_port in Auto', AUTO, SSH_FORWARD_PORT],
    ['a Bot asking in Auto', AUTO, SSH_REQUEST_ACCESS, 'stage-web-01', true],
    ['a Bot asking in Ask', ASK, SSH_REQUEST_ACCESS, 'stage-web-01', true],
  ])(
    'stops %s when it goes off during the host trust check',
    async (_label, info, tool, alias = 'stage-web-01', bot = false) => {
      const grantBotAccess = vi.fn(() => Promise.resolve())
      const askBotAccess = vi.fn(() => null)
      const recordExecDirect = vi.fn(() => 'direct-1')
      const h = createHarness({
        deps: {
          sessionMode: () => info,
          recordExecDirect,
          ...(bot
            ? {
                botGrants: () => ({ botName: 'Ops', canExec: true, servers: [] }),
                grantBotAccess,
                askBotAccess,
              }
            : {}),
        },
      })
      const readSpy = vi.spyOn(h.tools.pool, 'readFile').mockRejectedValue(new Error('reached'))
      const forwardSpy = vi
        .spyOn(h.tools.portForwards, 'start')
        .mockRejectedValue(new Error('reached'))
      let trust!: (trusted: boolean) => void
      const trustSpy = vi.spyOn(h.tools.pool, 'isServerHostTrusted').mockReturnValue(
        new Promise((resolve) => {
          trust = resolve
        }),
      )
      const call = h.tools.call(
        tool,
        {
          server: alias,
          servers: [alias],
          level: 'read',
          reason: 'Look at the logs',
          path: '/var/log/syslog',
          command: 'uptime',
          remotePort: 3000,
        },
        { sessionId: 's-race' } as never,
      )
      expect(trustSpy).toHaveBeenCalledTimes(1)

      h.tools.disconnectAll()
      trust(true)

      const result = await call
      expect(result.isError).toBe(true)
      expect((result.content[0] as { text: string }).text).toContain('currently disabled')
      expect(h.leaseSnapshots).toEqual([])
      expect(h.execAsks).toEqual([])
      expect(h.accessAsks).toEqual([])
      expect(h.audits).toEqual([])
      for (const spy of [
        h.execSpy,
        readSpy,
        forwardSpy,
        recordExecDirect,
        grantBotAccess,
        askBotAccess,
      ]) {
        expect(spy).not.toHaveBeenCalled()
      }
    },
  )
})

describe('SshTools exec leases in Auto', () => {
  const caller = { sessionId: 's-auto' } as never
  const deps: Partial<SshToolsDeps> = {
    sessionMode: () => ({ mode: 'auto', tier: 'auto', unattended: false, agentName: 'agy' }),
  }

  it.each([
    ['production', 'prod-web-01', 'uptime'],
    ['high-risk', 'stage-web-01', 'rm -rf /var/lib/app'],
  ])('grants no lease for a %s command that waits for a card', async (_label, alias, command) => {
    for (const answer of [
      { decision: 'deny' },
      { decision: 'expired' },
      { decision: 'run', canary: false },
    ] as SshExecAnswer[]) {
      const h = createHarness({ waitMs: 5_000, deps })
      const call = h.tools.call(SSH_EXEC, { servers: [alias], command }, caller)
      await vi.waitFor(() => expect(h.execAsks).toHaveLength(1))
      expect(h.tools.leases.listActive()).toEqual([])
      h.answerExec(answer)
      await call
      expect(h.execSpy).toHaveBeenCalledTimes(answer.decision === 'run' ? 1 : 0)
      expect(h.leaseSnapshots).toEqual([])
      h.tools.disconnectAll()
    }
  })

  it('grants no lease when the session cannot show the card', async () => {
    const h = createHarness({ deps: { ...deps, askExec: () => null } })
    const result = await h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'uptime' },
      caller,
    )
    expect(result.isError).toBe(true)
    expect(h.leaseSnapshots).toEqual([])
  })

  it('still runs an ordinary command without a card and grants its lease', async () => {
    const h = createHarness({ deps })
    const result = await h.tools.call(
      SSH_EXEC,
      { servers: ['stage-web-01'], command: 'uptime' },
      caller,
    )
    expect(result.isError).toBeUndefined()
    expect(h.execAsks).toEqual([])
    expect(h.execSpy).toHaveBeenCalledTimes(1)
    expect(h.tools.leases.hasAccess('s-auto', [STANDARD_SERVER.id], 'exec')).toBe(true)
    h.tools.disconnectAll()
  })
})

describe('SshTools production servers below Full access (#8807)', () => {
  const caller = { sessionId: 's-prod' } as never
  type Info = ReturnType<SshToolsDeps['sessionMode']>
  const AUTO: Info = { mode: 'auto', tier: 'auto', unattended: false, agentName: 'agy' }
  const FULL: Info = { mode: 'full_access', tier: 'full', unattended: false, agentName: 'agy' }
  const READS = [
    [SSH_READ_FILE, { path: '/var/log/syslog' }],
    [SSH_LIST_PORTS, {}],
  ] as const

  function start(info: Info, deps: Partial<SshToolsDeps> = {}) {
    const state = { info }
    const h = createHarness({ waitMs: 5_000, deps: { sessionMode: () => state.info, ...deps } })
    vi.spyOn(h.tools.pool, 'isServerHostTrusted').mockResolvedValue(true)
    const reached = vi.fn()
    const reach = () => {
      reached()
      return Promise.reject(new Error('reached'))
    }
    vi.spyOn(h.tools.pool, 'readFile').mockImplementation(reach)
    vi.spyOn(h.tools.portForwards, 'start').mockImplementation(reach)
    h.execSpy.mockImplementation(reach)
    const ask = (alias: string) =>
      h.tools.call(
        SSH_REQUEST_ACCESS,
        { servers: [alias], level: 'read', reason: 'Look at the logs' },
        caller,
      )
    return { ...h, state, reached, ask }
  }

  it.each(READS)(
    'opens no production server with %s before the user confirms',
    async (tool, args) => {
      const h = start(AUTO)
      const result = await h.tools.call(tool, { server: 'prod-web-01', ...args }, caller)
      expect((result.content[0] as { text: string }).text).toContain('ssh_request_access')
      expect(h.reached).not.toHaveBeenCalled()
      expect(h.tools.leases.listActive()).toEqual([])

      await h.tools.call(tool, { server: 'stage-web-01', ...args }, caller)
      expect(h.reached).toHaveBeenCalledTimes(1)
      h.tools.disconnectAll()
    },
  )

  it('asks for access once and then reads within the lease', async () => {
    const h = start(AUTO)
    const asked = h.ask('prod-web-01')
    await vi.waitFor(() => expect(h.accessAsks).toHaveLength(1))
    h.answerAccess({ decision: 'allow', durationMinutes: 30 })
    await asked
    for (const [tool, args] of READS) {
      await h.tools.call(tool, { server: 'prod-web-01', ...args }, caller)
    }
    expect(h.reached).toHaveBeenCalledTimes(READS.length)
    expect(h.accessAsks).toHaveLength(1)
    await h.ask('stage-web-01')
    expect(h.accessAsks).toHaveLength(1)
    h.tools.disconnectAll()
  })

  it('does not take access Full access gave itself for an answer of the user', async () => {
    const h = start(FULL)
    const read = () =>
      h.tools.call(SSH_READ_FILE, { server: 'prod-web-01', path: '/etc/hosts' }, caller)
    await read()
    expect(h.reached).toHaveBeenCalledTimes(1)
    expect(h.accessAsks).toEqual([])
    h.state.info = { ...FULL, tier: 'auto', outside: true }
    await read()
    expect(h.reached).toHaveBeenCalledTimes(1)
    h.state.info = FULL
    await read()
    expect(h.reached).toHaveBeenCalledTimes(2)
    h.tools.disconnectAll()
  })

  it('asks for a Bot without a grant, except in Full access or for other servers', async () => {
    const grantBotAccess = vi.fn(() => Promise.resolve())
    const askBotAccess = vi.fn(() => ({
      entryId: 'bot-ask',
      answer: Promise.resolve({ decision: 'deny' } as const),
    }))
    const h = start(AUTO, {
      botGrants: () => ({ botName: 'Ops', canExec: true, servers: [] }),
      grantBotAccess,
      askBotAccess: askBotAccess as never,
    })
    await h.ask('prod-web-01')
    expect(askBotAccess).toHaveBeenCalledTimes(1)
    expect(grantBotAccess).not.toHaveBeenCalled()
    await h.ask('stage-web-01')
    h.state.info = FULL
    await h.ask('prod-web-01')
    expect(askBotAccess).toHaveBeenCalledTimes(1)
    expect(grantBotAccess).toHaveBeenCalledTimes(2)
    h.tools.disconnectAll()
  })

  it('tells whose turn asked for a Bot, also when the card is answered in a later one', async () => {
    const grantBotAccess = vi.fn<NonNullable<SshToolsDeps['grantBotAccess']>>(async () => {})
    let answer!: (value: unknown) => void
    const h = start(FULL, {
      botGrants: () => ({ botName: 'Ops', canExec: true, servers: [] }),
      grantBotAccess,
      askBotAccess: (() => ({
        entryId: 'bot-ask',
        answer: new Promise((resolve) => {
          answer = resolve
        }),
      })) as never,
    })
    const given = () => grantBotAccess.mock.calls.map(([, grant]) => grant.outside)
    await h.ask('prod-web-01')
    expect(given()).toEqual([false])
    h.state.info = { ...FULL, tier: 'auto', outside: true }
    const waiting = h.ask('prod-web-01')
    await vi.waitFor(() => expect(answer).toBeDefined())
    h.state.info = FULL
    answer({ decision: 'allow_once', level: 'exec' })
    await waiting
    expect(given()).toEqual([false, true])
    h.tools.disconnectAll()
  })

  it("shows a card for a Bot's risky commands only when someone else set off the turn", async () => {
    const h = start(FULL, {
      botGrants: () => ({
        botName: 'Ops',
        canExec: true,
        servers: [{ serverId: PROD_SERVER.id, level: 'exec' }],
      }),
    })
    const run = () =>
      h.tools.call(SSH_EXEC, { servers: ['prod-web-01'], command: 'uptime' }, caller)
    await run()
    expect(h.execAsks).toEqual([])
    expect(h.reached).toHaveBeenCalledTimes(1)
    h.state.info = { ...FULL, tier: 'auto', outside: true }
    const waiting = run()
    await vi.waitFor(() => expect(h.execAsks).toHaveLength(1))
    h.answerExec({ decision: 'deny' })
    await waiting
    expect(h.reached).toHaveBeenCalledTimes(1)
    h.tools.disconnectAll()
  })

  it('requires an exec lease and exec confirmation gate for ssh_forward_port (#13510)', async () => {
    // 1. In Ask mode or strict Auto, a read-only lease cannot open a writable port forward.
    const askInfo: Info = { mode: 'ask', tier: 'ask', unattended: false, agentName: 'agy' }
    const hAsk = start(askInfo)
    hAsk.tools.leases.grant({
      sessionId: 's-prod',
      agentName: 'agy',
      servers: [STANDARD_SERVER, PROD_SERVER],
      level: 'read',
      durationMinutes: 30,
      approvedByDevice: 'Test Mac',
    })
    for (const alias of ['stage-web-01', 'prod-web-01']) {
      const denied = await hAsk.tools.call(
        SSH_FORWARD_PORT,
        { server: alias, remotePort: 6379 },
        caller,
      )
      expect(denied.isError).toBe(true)
      expect((denied.content[0] as { text: string }).text).toContain('level "exec"')
    }
    expect(hAsk.reached).not.toHaveBeenCalled()
    expect(hAsk.execAsks).toEqual([])

    // With a confirmed exec lease in Ask mode, ssh_forward_port still requires confirmation.
    hAsk.tools.leases.grant({
      sessionId: 's-prod',
      agentName: 'agy',
      servers: [STANDARD_SERVER],
      level: 'exec',
      durationMinutes: 30,
      approvedByDevice: 'Test Mac',
    })
    const askWait = hAsk.tools.call(
      SSH_FORWARD_PORT,
      { server: 'stage-web-01', remotePort: 6379 },
      caller,
    )
    await vi.waitFor(() => expect(hAsk.execAsks).toHaveLength(1))
    expect(hAsk.execDrafts[0]?.command).toContain('127.0.0.1:6379')
    hAsk.answerExec({ decision: 'deny' })
    const askDenied = await askWait
    expect(askDenied.isError).toBe(true)
    expect(hAsk.reached).not.toHaveBeenCalled()

    // Plan mode denies port forwarding even when an exec lease already exists.
    hAsk.state.info = { mode: 'plan', tier: 'ask', unattended: false, agentName: 'agy' }
    const planDenied = await hAsk.tools.call(
      SSH_FORWARD_PORT,
      { server: 'stage-web-01', remotePort: 6379 },
      caller,
    )
    expect(planDenied.isError).toBe(true)
    expect((planDenied.content[0] as { text: string }).text).toContain('Plan or Read-only')
    hAsk.tools.disconnectAll()

    // 2. In Auto mode on a production server, even a confirmed read lease triggers the
    //    production confirmation card and grants no lease while waiting.
    const hAuto = start(AUTO)
    const askedRead = hAuto.ask('prod-web-01')
    await vi.waitFor(() => expect(hAuto.accessAsks).toHaveLength(1))
    hAuto.answerAccess({ decision: 'allow', durationMinutes: 30 })
    await askedRead
    const prodDenyWait = hAuto.tools.call(
      SSH_FORWARD_PORT,
      { server: 'prod-web-01', remotePort: 6379 },
      caller,
    )
    await vi.waitFor(() => expect(hAuto.execAsks).toHaveLength(1))
    expect(hAuto.execDrafts[0]?.hasProduction).toBe(true)
    expect(hAuto.execDrafts[0]?.command).toContain('127.0.0.1:6379')
    expect(hAuto.tools.leases.hasAccess('s-prod', [PROD_SERVER.id], 'exec')).toBe(false)
    hAuto.answerExec({ decision: 'deny' })
    const prodDenied = await prodDenyWait
    expect(prodDenied.isError).toBe(true)
    expect(hAuto.reached).not.toHaveBeenCalled()

    // Approving the confirmation card opens the forward and settles the card.
    const prodRunWait = hAuto.tools.call(
      SSH_FORWARD_PORT,
      { server: 'prod-web-01', remotePort: 6379 },
      caller,
    )
    await vi.waitFor(() => expect(hAuto.execAsks).toHaveLength(2))
    hAuto.answerExec({ decision: 'run', canary: false })
    await prodRunWait
    expect(hAuto.reached).toHaveBeenCalledTimes(1)
    expect(hAuto.tools.leases.hasAccess('s-prod', [PROD_SERVER.id], 'exec')).toBe(false)
    hAuto.tools.disconnectAll()

    // 3. Unconfirmed Full-access exec lease cannot bypass production confirmation after dropping tier.
    const hFull = start(FULL)
    await hFull.tools.call(SSH_FORWARD_PORT, { server: 'prod-web-01', remotePort: 6379 }, caller)
    expect(hFull.reached).toHaveBeenCalledTimes(1)
    expect(hFull.tools.leases.hasAccess('s-prod', [PROD_SERVER.id], 'exec')).toBe(true)
    hFull.state.info = { mode: 'auto', tier: 'ask', unattended: false, agentName: 'agy' }
    const dropped = await hFull.tools.call(
      SSH_FORWARD_PORT,
      { server: 'prod-web-01', remotePort: 6379 },
      caller,
    )
    expect(dropped.isError).toBe(true)
    expect((dropped.content[0] as { text: string }).text).toContain('level "exec"')
    expect(hFull.reached).toHaveBeenCalledTimes(1)
    hFull.tools.disconnectAll()

    // 4. Bot with read-only grant is refused; Bot with exec grant on production requires
    //    confirmation during outside turns.
    let botLevel: 'read' | 'exec' = 'read'
    const hBot = start(FULL, {
      botGrants: () => ({
        botName: 'Ops',
        canExec: true,
        servers: [{ serverId: PROD_SERVER.id, level: botLevel }],
      }),
    })
    const botReadDenied = await hBot.tools.call(
      SSH_FORWARD_PORT,
      { server: 'prod-web-01', remotePort: 6379 },
      caller,
    )
    expect(botReadDenied.isError).toBe(true)
    expect((botReadDenied.content[0] as { text: string }).text).toContain('exec grant')
    expect(hBot.reached).not.toHaveBeenCalled()

    botLevel = 'exec'
    await hBot.tools.call(SSH_FORWARD_PORT, { server: 'prod-web-01', remotePort: 6379 }, caller)
    expect(hBot.reached).toHaveBeenCalledTimes(1)
    expect(hBot.execAsks).toEqual([])

    hBot.state.info = { ...FULL, tier: 'auto', outside: true }
    const botOutside = hBot.tools.call(
      SSH_FORWARD_PORT,
      { server: 'prod-web-01', remotePort: 6379 },
      caller,
    )
    await vi.waitFor(() => expect(hBot.execAsks).toHaveLength(1))
    expect(hBot.execDrafts[0]?.hasProduction).toBe(true)
    hBot.answerExec({ decision: 'deny' })
    await botOutside
    expect(hBot.reached).toHaveBeenCalledTimes(1)
    hBot.tools.disconnectAll()
  })
})

describe('SshTools content text output for content-only MCP clients (#6543)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('lists managed SSH server details in ssh_list_servers content text while keeping structuredContent unchanged', async () => {
    const unverifiedServer: ManagedSshServer = {
      ...STANDARD_SERVER,
      id: 'stage-2',
      alias: 'stage-api-02',
      groups: ['stage', 'api'],
      note: 'Staging API backend\nwith extra whitespace',
      hostKey: undefined,
    }
    const prodWithNote: ManagedSshServer = {
      ...PROD_SERVER,
      note: 'Primary web edge',
    }
    const customVault: SshVaultSnapshot = {
      enabled: true,
      servers: [prodWithNote, unverifiedServer],
      credentials: [],
      plainTextSecrets: false,
    }
    const tools = new SshTools({
      hostName: () => 'Test Host',
      vault: () => customVault,
      secrets: () => ({ byId: {}, plainText: false }),
      sessionMode: () => ({ mode: 'auto', tier: 'ask', unattended: false, agentName: 'agy' }),
      askAccess: () => null,
      settleAccess: () => {},
      askExec: () => null,
      recordExecDirect: () => 'direct-1',
      updateExec: () => {},
      askRollout: () => Promise.resolve({ decision: 'stop' }),
      recordAlert: () => {},
      audit: () => {},
      waitMs: 50,
    })

    const caller = { sessionId: 's-list' } as never
    tools.leases.grant({
      sessionId: 's-list',
      agentName: 'agy',
      servers: [prodWithNote],
      level: 'exec',
      durationMinutes: 0,
      approvedByDevice: 'Test Host',
    })

    const res = await tools.call(SSH_LIST_SERVERS, {}, caller)
    expect(res.isError).toBeUndefined()
    const text = (res.content[0] as { text: string }).text
    expect(text).toContain('Found 2 managed SSH servers.')
    expect(text).toContain(
      '- prod-web-01 (tier=production, groups=prod, fingerprint=verified, lease=exec (session), note=Primary web edge)',
    )
    expect(text).toContain(
      '- stage-api-02 (tier=standard, groups=stage,api, fingerprint=unverified, lease=none, note=Staging API backend with extra whitespace)',
    )
    expect(res.structuredContent).toMatchObject({
      message: 'Found 2 managed SSH servers.',
      count: 2,
    })
    const structuredServers = (res.structuredContent as { servers: { alias: string }[] }).servers
    expect(structuredServers.map((s) => s.alias)).toEqual(['prod-web-01', 'stage-api-02'])

    const empty = await tools.call(SSH_LIST_SERVERS, { query: 'no-such-host' }, caller)
    expect((empty.content[0] as { text: string }).text).toBe('No managed SSH servers matched.')
    expect(empty.structuredContent).toMatchObject({
      message: 'No managed SSH servers matched.',
      count: 0,
      servers: [],
    })
    tools.disconnectAll()
  })

  it('includes bounded per-node status, exitCode, stdout, stderr, and error in ssh_exec content text without breaking structuredContent', async () => {
    const h = createHarness({ waitMs: 500 })
    const caller = { sessionId: 's-exec-text' } as never
    h.tools.leases.grant({
      sessionId: 's-exec-text',
      agentName: 'agy',
      servers: [STANDARD_SERVER, PROD_SERVER],
      level: 'exec',
      durationMinutes: 15,
      approvedByDevice: 'Test Host',
    })

    // 1. Direct execution with non-zero exit, large stdout, and stderr preserves stderr while bounding stdout.
    const bigStdout = 'line-output\n'.repeat(1_200)
    h.execSpy.mockResolvedValueOnce({
      exitCode: 2,
      stdout: bigStdout,
      stderr: 'config syntax error on line 42\n',
      truncated: false,
      timedOut: false,
      durationMs: 45,
    })
    const execRes = await h.tools.call(
      SSH_EXEC,
      { servers: ['stage-web-01'], command: 'nginx -t' },
      caller,
    )
    const execText = (execRes.content[0] as { text: string }).text
    expect(execText).toContain('stage-web-01 (failed, exit 2):')
    expect(execText).toContain('stdout:\nline-output')
    expect(execText).toContain('... (truncated)')
    expect(execText).toContain('stderr:\nconfig syntax error on line 42')
    expect(execText.length).toBeLessThan(7_000)

    const structured = execRes.structuredContent as {
      message: string
      results: { alias: string; exitCode: number; stdout: string; stderr: string }[]
    }
    // structuredContent stays unchanged: single-line message and full unmodified stdout/stderr.
    expect(structured.message).toMatch(/^0\/1 succeeded/)
    expect(structured.results[0]?.stdout).toBe(bigStdout)
    expect(structured.results[0]?.stderr).toBe('config syntax error on line 42\n')

    // 2. Timeout includes error and partial stdout in content text.
    h.execSpy.mockResolvedValueOnce({
      exitCode: null,
      stdout: 'partial step 1\n',
      stderr: '',
      truncated: false,
      timedOut: true,
      remoteStarted: true,
      durationMs: 10_000,
    })
    const timedOut = await h.tools.call(
      SSH_EXEC,
      { servers: ['stage-web-01'], command: 'sleep 30', timeoutSec: 10 },
      caller,
    )
    const timedOutText = (timedOut.content[0] as { text: string }).text
    expect(timedOutText).toContain('stage-web-01 (timeout):')
    expect(timedOutText).toContain('stdout:\npartial step 1')
    expect(timedOutText).toContain('error: Timed out after 10s.')

    // 3. Canary stopped includes canary stdout in content text.
    h.execSpy.mockResolvedValueOnce({
      exitCode: 0,
      stdout: 'canary healthcheck green\n',
      stderr: '',
      truncated: false,
      timedOut: false,
      durationMs: 20,
    })
    const canaryCall = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01', 'stage-web-01'], command: 'systemctl status app', canary: true },
      caller,
    )
    await vi.waitFor(() => expect(h.execAsks).toHaveLength(1))
    h.answerExec({ decision: 'run', canary: true, canaryAlias: 'prod-web-01' })
    const canaryRes = await canaryCall
    const canaryText = (canaryRes.content[0] as { text: string }).text
    expect(canaryText).toContain('Canary finished on prod-web-01')
    expect(canaryText).toContain('prod-web-01 (ok, exit 0):')
    expect(canaryText).toContain('stdout:\ncanary healthcheck green')
    expect(canaryText).toContain('stage-web-01 (skipped)')
    expect((canaryRes.structuredContent as { message: string }).message).not.toContain(
      'canary healthcheck green',
    )

    h.tools.disconnectAll()
  })

  it('does not duplicate node output in delayed tell notifications after result.content includes node details', async () => {
    vi.useFakeTimers()
    const h = createHarness({ waitMs: 50 })
    const caller = { sessionId: 's-dedup' } as never
    h.tools.leases.grant({
      sessionId: 's-dedup',
      agentName: 'agy',
      servers: [PROD_SERVER],
      level: 'exec',
      durationMinutes: 15,
      approvedByDevice: 'Test Host',
    })

    h.execSpy.mockResolvedValueOnce({
      exitCode: 0,
      stdout: 'unique-marker-output-7788\n',
      stderr: '',
      truncated: false,
      timedOut: false,
      durationMs: 15,
    })

    const first = h.tools.call(SSH_EXEC, { servers: ['prod-web-01'], command: 'echo ok' }, caller)
    await vi.advanceTimersByTimeAsync(50)
    await first

    h.tools.abortTurn('s-dedup')
    h.answerExec({ decision: 'run', canary: false })
    await vi.waitFor(() => expect(h.told).toHaveLength(1))

    const notice = h.told[0]!.text
    expect(notice.split('unique-marker-output-7788').length - 1).toBe(1)
    expect(notice.split('prod-web-01 (ok, exit 0)').length - 1).toBe(1)
    h.tools.disconnectAll()
  })

  it('revokes a single lease or all active leases across sessions via revokeLeasesFromUi', () => {
    const h = createHarness()
    const disconnectSpy = vi.spyOn(h.tools.pool, 'disconnectServers')

    const lease1 = h.tools.leases.grant({
      sessionId: 's-1',
      agentName: 'agy',
      servers: [STANDARD_SERVER],
      level: 'read',
      durationMinutes: 15,
      approvedByDevice: 'Test Host',
    })
    const lease2 = h.tools.leases.grant({
      sessionId: 's-2',
      agentName: 'agy',
      servers: [PROD_SERVER],
      level: 'exec',
      durationMinutes: 30,
      approvedByDevice: 'Test Host',
    })
    const lease3 = h.tools.leases.grant({
      sessionId: 's-3',
      agentName: 'agy',
      servers: [STANDARD_SERVER, PROD_SERVER],
      level: 'read',
      durationMinutes: 0,
      approvedByDevice: 'Test Host',
    })

    // Revoking one lease removes only that lease and leaves the rest active.
    expect(h.tools.revokeLeasesFromUi(buildSshRevokeLeaseParams(lease1))).toBe(1)
    expect(h.tools.revokeLeasesFromUi(buildSshRevokeLeaseParams(lease1))).toBe(0)
    expect(h.tools.leases.listActive().map((l) => l.id)).toEqual([lease2.id, lease3.id])
    expect(disconnectSpy).toHaveBeenCalledWith('s-1', [STANDARD_SERVER.id])
    expect(h.revokedEntries).toEqual([{ sessionId: 's-1', leaseId: lease1.id, closed: 0 }])

    // Revoking all leases with { all: true } clears every remaining lease across sessions.
    expect(h.tools.revokeLeasesFromUi(buildSshRevokeLeaseParams())).toBe(2)
    expect(h.tools.leases.listActive()).toEqual([])
    expect(h.leaseSnapshots.at(-1)).toEqual([])
    expect(h.revokedEntries.map((r) => r.leaseId)).toEqual([lease1.id, lease2.id, lease3.id])
    expect(h.audits.filter((a) => a.action === 'revoke')).toHaveLength(3)
    expect(h.tools.revokeLeasesFromUi(buildSshRevokeLeaseParams())).toBe(0)

    h.tools.disconnectAll()
  })
})

describe('SshTools server names', () => {
  const caller = { sessionId: 's-names' } as never
  const NAMED = { ...STANDARD_SERVER, name: 'caf\u00E9' }
  const text = (result: { content: unknown[] }) => (result.content[0] as { text: string }).text

  it('puts the name and the address of a server on its approval cards', async () => {
    const askExec = vi.fn<SshToolsDeps['askExec']>(() => null)
    const askBotAccess = vi.fn<NonNullable<SshToolsDeps['askBotAccess']>>(() => null)
    const vault = () => ({ ...VAULT, servers: [NAMED, PROD_SERVER] })
    const h = createHarness({ deps: { vault, askExec } })
    h.tools.leases.grant({
      ...{ sessionId: 's-names', agentName: 'agy', servers: [NAMED, PROD_SERVER] },
      ...{ level: 'exec', durationMinutes: 15, approvedByDevice: 'Test Host' },
    })
    await h.tools.call(
      SSH_EXEC,
      { servers: ['cafe\u0301', 'prod-web-01'], command: 'reboot' },
      caller,
    )
    const [first, second] = askExec.mock.calls[0]![1].targets
    expect(first).toMatchObject({ name: 'caf\u00E9', endpoint: 'ops@10.0.0.11:22' })
    expect(second).toMatchObject({ alias: 'prod-web-01', endpoint: 'ops@10.0.0.10:22' })
    expect(second).not.toHaveProperty('name')

    const bot = createHarness({
      deps: {
        ...{ vault, askBotAccess, grantBotAccess: async () => {} },
        botGrants: () => ({ botName: 'Ops', canExec: true, servers: [] }),
      },
    })
    const ask = { servers: ['caf\u00E9'], level: 'exec', reason: 'check' }
    await bot.tools.call(SSH_REQUEST_ACCESS, ask, caller)
    expect(askBotAccess.mock.calls[0]![1]).toMatchObject({
      ...{ name: 'caf\u00E9', alias: 'stage-web-01', endpoint: 'ops@10.0.0.11:22' },
    })
    h.tools.disconnectAll()
    bot.tools.disconnectAll()
  })

  it('names every server a name could mean and touches none', async () => {
    const vault = () => ({ ...VAULT, servers: [NAMED, { ...PROD_SERVER, name: 'caf\u00E9' }] })
    let granted: string[] | null = null
    const h = createHarness({
      deps: {
        vault,
        sessionMode: () => ({
          ...{ mode: 'full_access', tier: 'full', unattended: false, agentName: 'agy' },
        }),
        botGrants: () =>
          granted && {
            ...{ botName: 'Ops', canExec: true },
            servers: granted.map((serverId) => ({ serverId, level: 'exec' as const })),
          },
      },
    })
    const read = vi.spyOn(h.tools.pool, 'readFile')
    const run = () => h.tools.call(SSH_EXEC, { servers: ['cafe\u0301'], command: 'uptime' }, caller)
    const calls = [
      await run(),
      await h.tools.call(SSH_READ_FILE, { server: 'caf\u00E9', path: '/etc/hosts' }, caller),
      await h.tools.call(SSH_REQUEST_ACCESS, { servers: ['caf\u00E9'], reason: 'x' }, caller),
    ]
    granted = []
    calls.push(
      await h.tools.call(SSH_REQUEST_ACCESS, { servers: ['caf\u00E9'], reason: 'x' }, caller),
    )
    for (const result of calls) {
      expect(result.isError).toBe(true)
      for (const part of ['ambiguous', 'stage-web-01', 'std-1', 'prod-web-01', 'prod-1']) {
        expect(text(result)).toContain(part)
      }
    }
    expect(h.execSpy).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()

    // A Bot hears nothing of a server it has no grant for, so its own one is clear.
    granted = [NAMED.id]
    expect((await run()).isError).toBeUndefined()
    expect(h.execSpy.mock.calls.map(([call]) => call.server.id)).toEqual([NAMED.id])
    h.tools.disconnectAll()
  })

  it('unifies ssh_list_servers fingerprintVerified with ssh_exec trust for non-22 ssh_config servers (#12919)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-ssh-tools-12919-'))
    const userKh = path.join(dir, 'known_hosts')
    const fakePubKey = Buffer.concat([
      Buffer.from([0, 0, 0, 11]),
      Buffer.from('ssh-ed25519', 'ascii'),
      Buffer.from([0, 0, 0, 32]),
      Buffer.alloc(32, 5),
    ]).toString('base64')

    const non22TrustedServer: ManagedSshServer = {
      id: 'cfg-2222',
      alias: 'box-2222',
      host: '10.0.2.10',
      port: 2222,
      username: 'ops',
      groups: ['stage'],
      tier: 'standard',
      note: '',
      signIn: 'ssh_config',
      source: 'ssh_config',
      updatedAt: 1,
    }
    const staleReadyUntrustedServer: ManagedSshServer = {
      id: 'cfg-stale',
      alias: 'box-stale',
      host: '10.0.2.20',
      port: 2222,
      username: 'ops',
      groups: ['stage'],
      tier: 'standard',
      note: '',
      signIn: 'ssh_config',
      source: 'ssh_config',
      hostKey: { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:stale', verifiedAt: 1 },
      lastCheck: { status: 'ready', checkedAt: 1 },
      updatedAt: 1,
    }

    try {
      await writeFile(userKh, `10.0.2.10 ssh-ed25519 ${fakePubKey}\n`)
      const vault: SshVaultSnapshot = {
        enabled: true,
        servers: [non22TrustedServer, staleReadyUntrustedServer],
        credentials: [],
        plainTextSecrets: false,
      }
      const tools = new SshTools({
        hostName: () => 'Test Host',
        vault: () => vault,
        secrets: () => ({ byId: {}, plainText: false }),
        sessionMode: () => ({
          mode: 'full_access',
          tier: 'full',
          unattended: false,
          agentName: 'agy',
        }),
        askAccess: () => null,
        settleAccess: () => {},
        askExec: () => null,
        recordExecDirect: () => 'direct-1',
        updateExec: () => {},
        askRollout: () => Promise.resolve({ decision: 'stop' }),
        recordAlert: () => {},
        audit: () => {},
        systemTransport: {
          dataPath: dir,
          home: dir,
          platform: 'linux',
          resolve: async (alias: string) => ({
            stdout: [
              `host ${alias}`,
              'user ops',
              `hostname ${alias === 'box-2222' ? '10.0.2.10' : '10.0.2.20'}`,
              'port 2222',
              ...(alias === 'box-stale' ? ['hostkeyalias missing-alias'] : []),
              `userknownhostsfile ${userKh}`,
            ].join('\n'),
          }),
        },
      })
      const execSpy = vi.spyOn(tools.pool, 'exec').mockResolvedValue({
        exitCode: 0,
        stdout: 'ok\n',
        stderr: '',
        truncated: false,
        timedOut: false,
        durationMs: 5,
      })

      try {
        const listed = await tools.call(SSH_LIST_SERVERS, {}, caller)
        expect(listed.isError).toBeUndefined()
        const listedServers = (
          listed.structuredContent as {
            servers: { alias: string; fingerprintVerified: boolean }[]
          }
        ).servers
        expect(listedServers).toEqual([
          expect.objectContaining({ alias: 'box-2222', fingerprintVerified: true }),
          expect.objectContaining({ alias: 'box-stale', fingerprintVerified: false }),
        ])
        expect(text(listed)).toContain(
          'box-2222 (tier=standard, groups=stage, fingerprint=verified',
        )
        expect(text(listed)).toContain(
          'box-stale (tier=standard, groups=stage, fingerprint=unverified',
        )

        // box-2222 (trusted via bare-hostname fallback) executes without an unverified error.
        const execOk = await tools.call(
          SSH_EXEC,
          { servers: ['box-2222'], command: 'uptime' },
          caller,
        )
        expect(execOk.isError).toBeUndefined()
        expect(execSpy).toHaveBeenCalledTimes(1)

        // box-stale (stale ready/hostKey but not trusted in known_hosts) is refused identically.
        const execDenied = await tools.call(
          SSH_EXEC,
          { servers: ['box-stale'], command: 'uptime' },
          caller,
        )
        expect(execDenied.isError).toBe(true)
        expect(text(execDenied)).toContain('unverified')
        expect(execSpy).toHaveBeenCalledTimes(1)
      } finally {
        tools.disconnectAll()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
