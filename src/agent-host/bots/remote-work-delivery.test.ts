// A Bot's work session that another computer started: only that computer reaches its delivery,
// the change it reports is kept for that computer to read, and the user's answers it sends back
// shape what the session hears next.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile, SESSIONS_VERSION } from '../storage'
import type { BotDeliveryReport } from './delivery'

const HOME = 'home-device'
const WORK = 'remote-work-1'

const report: BotDeliveryReport = {
  summary: 'Fixed the retry',
  checks: [{ name: 'Tests', ok: true }],
  checksMs: 1000,
  rule: null,
  steps: [],
}

describe('Bot work another computer started', () => {
  let dir: string
  let sessions: SessionManager

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kettu-remote-delivery-'))
    await mkdir(path.join(dir, 'state'), { recursive: true })
    const record = (id: string, extra: Record<string, unknown>) => ({
      id,
      agentId: 'codex',
      acpSessionId: '',
      projectPath: '/srv/api',
      title: 'Fix the API',
      createdAt: 1,
      updatedAt: 1,
      lastViewedAt: 1,
      parentId: null,
      description: null,
      branch: 'kettu/fix-api',
      ...extra,
    })
    await writeFile(
      path.join(dir, 'state', 'sessions.json'),
      JSON.stringify({
        version: SESSIONS_VERSION,
        sessions: [
          record(WORK, {
            origin: 'bot_work',
            bot: { botId: 'bot-1', role: 'work', requestId: 'req-1', homeHostId: HOME },
            botContext: 'Call report_delivery when the checks pass.',
            worktree: {
              path: '/srv/api-worktrees/fix-api',
              branch: 'kettu/fix-api',
              base: 'dev',
              baseOid: 'a'.repeat(40),
            },
          }),
          record('user-1', { origin: 'user' }),
        ],
      }),
    )
    sessions = new SessionManager({
      platform: 'linux',
      agents: {
        has: () => true,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({ capabilities: {}, limits: [] }),
        name: () => 'Codex',
      } as unknown as AgentManager,
      projects: { list: () => [], resolveDirectory: async (f: string) => f } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(dir, () => {}),
      returned: returnedFile(dir, () => {}),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () => ({ startModes: {} }) as never,
    })
    await sessions.load()
  })

  afterEach(async () => {
    sessions.shutdown()
    await sessions.flush()
    await rm(dir, { recursive: true, force: true })
  })

  it('lets only the computer that sent the work reach its delivery', async () => {
    await expect(
      sessions.botWorkDelivery(WORK, { op: 'read' }, 'other-device'),
    ).rejects.toMatchObject({ code: 'forbidden' })
    await expect(sessions.botWorkDelivery(WORK, { op: 'read' }, null)).rejects.toMatchObject({
      code: 'forbidden',
    })
    await expect(sessions.botWorkDelivery('user-1', { op: 'read' }, HOME)).rejects.toMatchObject({
      code: 'forbidden',
    })
    expect(await sessions.botWorkDelivery(WORK, { op: 'read' }, HOME)).toEqual({ delivery: null })
    expect(sessions.isRemoteBotWork('user-1')).toBe(false)
  })

  it('keeps the reported change for the home to read, and answers with what the user chose', async () => {
    expect(sessions.isRemoteBotWork(WORK)).toBe(true)
    expect(await sessions.reportRemoteBotDelivery(WORK, report)).toMatch(/do not push/)
    const read = await sessions.botWorkDelivery(WORK, { op: 'read' }, HOME)
    expect(read).toMatchObject({ delivery: { summary: 'Fixed the retry', rule: null } })
    const at = 'delivery' in read ? read.delivery!.reportedAt : 0
    expect(sessions.summary(WORK).botDeliveryAt).toBe(at)

    expect(
      await sessions.reportRemoteBotDelivery(WORK, {
        ...report,
        checks: [{ name: 'Tests', ok: false }],
      }),
    ).toMatch(/not delivered/)

    const delivery = 'delivery' in read ? read.delivery! : null
    await sessions.botWorkDelivery(
      WORK,
      { op: 'sync', delivery: { ...delivery!, choice: 'discard' } },
      HOME,
    )
    expect(await sessions.reportRemoteBotDelivery(WORK, report)).toMatch(/discarded/)
    await expect(sessions.reportRemoteBotDelivery('user-1', report)).rejects.toMatchObject({
      code: 'forbidden',
    })
  })
})
