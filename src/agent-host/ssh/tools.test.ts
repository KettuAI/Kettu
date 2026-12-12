import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ManagedSshServer, SshVaultSnapshot } from '@shared/ssh-vault'
import {
  SSH_EXEC,
  SSH_REQUEST_ACCESS,
  SSH_TOOLS,
  SshTools,
  type SshAccessAnswer,
  type SshExecAnswer,
} from './tools'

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
  servers: [PROD_SERVER],
  credentials: [],
  plainTextSecrets: false,
}

function createHarness(options: { waitMs?: number } = {}) {
  let execResolve: ((answer: SshExecAnswer) => void) | null = null
  let accessResolve: ((answer: SshAccessAnswer) => void) | null = null
  const execAsks: string[] = []
  const accessAsks: string[] = []
  const execUpdates: { entryId: string; changes: Record<string, unknown> }[] = []
  const accessSettlements: { entryId: string; outcome: Record<string, unknown> }[] = []
  const told: { sessionId: string; text: string }[] = []

  const tools = new SshTools({
    hostName: () => 'Test Host',
    vault: () => VAULT,
    secrets: () => ({ byId: {}, plainText: false }),
    sessionMode: () => ({ mode: 'auto', unattended: false, agentName: 'agy' }),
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
    askExec: () => {
      const entryId = `exec-${execAsks.length + 1}`
      execAsks.push(entryId)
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
    audit: () => {},
    tell: (sessionId, text) => {
      told.push({ sessionId, text })
    },
    waitMs: options.waitMs ?? 50,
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
    accessAsks,
    execUpdates,
    accessSettlements,
    told,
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

    // Retrying the same args during the woken turn returns the cached outcome without a duplicate card.
    const repeat = await h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'systemctl restart nginx' },
      caller,
    )
    expect(repeat.structuredContent).toMatchObject({ status: 'done', succeeded: 1 })
    expect(h.execAsks).toHaveLength(1)

    // Ending the woken turn clears the told job so a subsequent call opens a fresh card.
    h.tools.abortTurn('s-late')
    const next = h.tools.call(
      SSH_EXEC,
      { servers: ['prod-web-01'], command: 'systemctl restart nginx' },
      caller,
    )
    await vi.advanceTimersByTimeAsync(50)
    await next
    expect(h.execAsks).toHaveLength(2)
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

    // 1. Late user denial notifies the session.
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
    h.tools.disconnectAll()
  })
})
