// Unit tests for StartupRunner timing/progress/bounds and snapshot-scoped post-ready cleanups.

import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { HostToMain } from '@shared/host-control'
import { clearFlagSettings, writeFlagSettings } from '../claude/flag-settings'
import { stopLeftoverGateways } from '../providers/hermes-gateway'
import { createPrivateRun, sweepPrivateRuns } from '../providers/private-run'
import { runPostReadyCleanups, snapshotDirEntries, StartupRunner } from './startup'

const exists = (target: string): Promise<boolean> =>
  access(target).then(
    () => true,
    () => false,
  )

describe('StartupRunner', () => {
  it('emits startup progress, records step durations, and logs a path-free summary', async () => {
    let clock = 1_000
    const sent: HostToMain[] = []
    const logs: Array<{ level: string; message: string }> = []
    const runner = new StartupRunner({
      send: (message) => sent.push(message),
      log: (level, message) => logs.push({ level, message }),
      timings: { stepMs: 500, quickStepMs: 200, slowStepWarnMs: 50 },
      now: () => clock,
    })

    await runner.measure('folder-change', async () => {
      clock += 12
    })
    await runner.measure('stores', async () => {
      await runner.subStep('store.fast', async () => {
        clock += 5
      })
      await runner.subStep('store.sessions', async () => {
        clock += 75
      })
    })
    const summary = runner.logSummary()

    expect(sent).toEqual([
      { type: 'host:startup-progress', step: 'folder-change' },
      { type: 'host:startup-progress', step: 'stores' },
    ])
    expect(runner.records()).toEqual([
      { step: 'folder-change', ms: 12, outcome: 'ok' },
      { step: 'store.sessions', ms: 75, outcome: 'ok' },
      { step: 'stores', ms: 80, outcome: 'ok' },
    ])
    expect(summary).toBe(
      'Startup ready in 92 ms (folder-change=12ms, store.sessions=75ms, stores=80ms)',
    )
    expect(logs).toContainEqual({
      level: 'warn',
      message: 'Startup step "store.sessions" took 75 ms',
    })
    expect(logs).toContainEqual({
      level: 'warn',
      message: 'Startup step "stores" took 80 ms',
    })
  })

  it('bounds slow steps, returns fallback cleanly, and runs late follow-up in background', async () => {
    const sent: HostToMain[] = []
    const logs: Array<{ level: string; message: string }> = []
    const runner = new StartupRunner({
      send: (message) => sent.push(message),
      log: (level, message) => logs.push({ level, message }),
      timings: { stepMs: 40, quickStepMs: 20, slowStepWarnMs: 2_000 },
    })

    let release!: (value: string) => void
    const pending = new Promise<string>((resolve) => {
      release = resolve
    })
    let lateValue: string | null = null

    const result = await runner.bounded('tasks', () => pending, {
      fallback: 'empty',
      onLateSuccess: (value) => {
        lateValue = value
      },
    })

    expect(result.timedOut).toBe(true)
    expect(result.value).toBe('empty')
    expect(sent).toEqual([{ type: 'host:startup-progress', step: 'tasks' }])
    expect(logs.some((entry) => entry.message.includes('timed out after 40 ms'))).toBe(true)

    release('loaded-late')
    await result.settled
    expect(lateValue).toBe('loaded-late')
    expect(logs.some((entry) => entry.message.includes('finished in background'))).toBe(true)
  })

  it('sanitizes unexpected step names so progress and logs never carry paths or spaces', async () => {
    const sent: HostToMain[] = []
    const logs: Array<{ level: string; message: string }> = []
    const runner = new StartupRunner({
      send: (message) => sent.push(message),
      log: (level, message) => logs.push({ level, message }),
    })

    await runner.run('C:\\Users\\alice\\secret cmd', async () => {})
    const summary = runner.logSummary()

    expect(sent).toEqual([{ type: 'host:startup-progress', step: 'step' }])
    expect(summary).not.toContain('alice')
    expect(summary).not.toContain('C:\\')
    expect(logs.every((entry) => !entry.message.includes('alice'))).toBe(true)
  })
})

describe('snapshot-scoped post-ready cleanups', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kettu-startup-cleanups-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it('removes only snapshotted leftover provider runs and Claude flag files while preserving newly created ones', async () => {
    const flagDir = path.join(dir, 'claude-settings')
    const runsFolder = path.join(dir, 'provider-runs')
    await mkdir(flagDir, { recursive: true })
    await writeFile(path.join(flagDir, 'leftover.json'), '{"old":true}')

    const oldRun = path.join(runsFolder, 'run-leftover')
    await mkdir(path.join(oldRun, 'home'), { recursive: true })
    await writeFile(
      path.join(oldRun, 'home', 'gateway.pid'),
      JSON.stringify({
        pid: 999_999,
        kind: 'hermes-gateway',
        hermes_home: path.join(oldRun, 'home'),
      }),
    )

    const leftoverFlagEntries = await snapshotDirEntries(flagDir)
    const leftoverRuns = await snapshotDirEntries(runsFolder)
    expect(leftoverFlagEntries).toEqual(['leftover.json'])
    expect(leftoverRuns).toEqual(['run-leftover'])

    // Simulate a new session writing flag settings and creating a private run right after host:ready.
    const freshFlagFile = await writeFlagSettings(flagDir, { model: 'claude-sonnet-4-5' })
    const freshRun = await createPrivateRun(runsFolder, {
      files: { 'config.json': '{"fresh":true}' },
      env: {},
      args: [],
    })

    const inspectedPids: number[] = []
    const logs: string[] = []
    await runPostReadyCleanups({
      platform: process.platform,
      flagDir,
      leftoverFlagEntries,
      runsFolder,
      leftoverRuns,
      hooks: {
        stopLeftoverGateways: (root, opts) =>
          stopLeftoverGateways(root, {
            ...opts,
            deps: {
              alive: () => true,
              inspect: async (pid) => {
                inspectedPids.push(pid)
                return null
              },
            },
          }),
        sweepPrivateRuns: (root, opts) => sweepPrivateRuns(root, opts),
        clearFlagSettings: (target, only) => clearFlagSettings(target, only),
      },
      log: (_level, message) => logs.push(message),
    })

    expect(inspectedPids).toEqual([999_999])
    expect(await exists(path.join(flagDir, 'leftover.json'))).toBe(false)
    expect(await exists(oldRun)).toBe(false)

    // Newly created files and runs remain completely intact.
    expect(await exists(freshFlagFile)).toBe(true)
    expect(await exists(freshRun.dir)).toBe(true)
    expect(await readFile(path.join(freshRun.dir, 'config.json'), 'utf8')).toBe('{"fresh":true}')

    // Post-ready cleanup logs contain durations and no file paths.
    expect(logs.some((line) => line.includes('claude-flag-settings'))).toBe(true)
    expect(logs.some((line) => line.includes('provider-runs'))).toBe(true)
    expect(logs.every((line) => !line.includes(dir))).toBe(true)

    await freshRun.remove()
  })
})
