// Unit and in-process ACP tests for OMP session model-restore recovery (#5785).

import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { agent, methods } from '@agentclientprotocol/sdk/unstable'
import { afterEach, describe, expect, it } from 'vitest'
import { applyPatches, threadFromSnapshot, type ThreadState } from '@shared/thread'
import { AcpConnection, inProcessTransport } from '../acp/connection'
import type { ConnectionHooks, SessionTarget } from '../connection'
import { folderName } from '../pi/session-files'
import { newTurnScope } from '../session-updates'
import {
  appendOmpModelChange,
  findOmpSessionFile,
  ompSessionRoots,
  parseOmpModelRestoreError,
  readOmpSessionBranch,
  replayOmpLocalHistory,
} from './session-restore'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function makeWatch(sessionId = 'omp-test') {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: sessionId,
      agentId: 'omp',
      projectPath: '/workspace',
      acpSessionId: sessionId,
      status: 'starting',
      title: null,
      provider: null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 0,
      updatedAt: 0,
      parentId: null,
      origin: 'user',
      routine: null,
      bot: null,
      subagent: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
  let seq = 0
  const scope = newTurnScope()
  const target: SessionTarget = {
    context: () => ({
      thread,
      hasEntry: (id) => id in thread.byId,
      replaying: true,
      cancelling: false,
      scope,
      now: 1_000,
      nextId: () => `e:${++seq}`,
      sessionIdFor: () => null,
    }),
    apply: (out) => {
      if (out.patches.length > 0) thread = applyPatches(thread, out.patches)
    },
    requestPermission: async () => 'cancelled',
    send: () => {},
    startMode: () => null,
  }
  return {
    target,
    entries: () => thread.order.map((id) => thread.byId[id]!),
  }
}

describe('OMP session restore helpers (#5785)', () => {
  it('parses Could not restore model errors cleanly', () => {
    expect(
      parseOmpModelRestoreError(new Error('Could not restore model anyrouter(gpt)/gpt-6.1-sol')),
    ).toBe('anyrouter(gpt)/gpt-6.1-sol')
    expect(
      parseOmpModelRestoreError(
        'SessionModelRestoreError: Could not restore model openai/gpt-4.1.',
      ),
    ).toBe('openai/gpt-4.1')
    expect(parseOmpModelRestoreError(new Error('ACP session not found: abc'))).toBeNull()
    expect(parseOmpModelRestoreError(null)).toBeNull()
  })

  it('locates OMP .jsonl files with title slots and handle redirects while rejecting symlink escapes', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-omp-restore-'))
    tempDirs.push(root)
    const home = path.join(root, 'home')
    const agentDir = path.join(home, '.omp', 'agent')
    const sessionsDir = path.join(agentDir, 'sessions')
    const cwd = path.join(root, 'project')
    const cwdDir = path.join(sessionsDir, folderName(cwd))
    await mkdir(cwdDir, { recursive: true })
    await mkdir(cwd, { recursive: true })

    const sessionId = '2418c028-115c-416e-a725-7b0e82aedcf9'
    const sessionFile = path.join(cwdDir, `2026-12-14T08-00-00-000Z_${sessionId}.jsonl`)
    await writeFile(
      sessionFile,
      [
        JSON.stringify({
          type: 'session_title_slot',
          v: 1,
          title: 'Old OMP chat',
          updatedAt: '2026-12-14T08:00:00.000Z',
          pad: '',
        }),
        JSON.stringify({
          type: 'session',
          version: 3,
          id: sessionId,
          cwd,
          timestamp: '2026-12-14T08:00:00.000Z',
        }),
        JSON.stringify({
          type: 'model_change',
          id: 'm1',
          parentId: null,
          timestamp: '2026-12-14T08:00:01.000Z',
          model: 'anyrouter(gpt)/gpt-6.1-sol',
          role: 'default',
        }),
        JSON.stringify({
          type: 'message',
          id: 'u1',
          parentId: 'm1',
          timestamp: '2026-12-14T08:00:02.000Z',
          message: { role: 'user', content: 'Hello from OMP' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: '2026-12-14T08:00:03.000Z',
          message: {
            role: 'assistant',
            provider: 'anyrouter(gpt)',
            model: 'gpt-6.1-sol',
            content: [{ type: 'text', text: 'Historical reply from deleted model.' }],
          },
        }),
      ].join('\n') + '\n',
    )

    // Redirected ACP handle resolves to the moved durable session.
    const movedHandle = 'handle-moved-1'
    await writeFile(
      path.join(agentDir, 'acp-session-handles.json'),
      JSON.stringify({ [movedHandle]: sessionId }),
    )

    // Symlink escaping outside ~/.omp/agent/sessions must be rejected.
    const outsideFile = path.join(root, 'outside.jsonl')
    await writeFile(
      outsideFile,
      `${JSON.stringify({ type: 'session', version: 3, id: 'evil-session', cwd })}\n`,
    )
    await symlink(outsideFile, path.join(cwdDir, '2026-12-14T08-00-00-000Z_evil-session.jsonl'))

    const platform = process.platform as 'darwin' | 'linux' | 'win32'
    const env = {}
    expect(ompSessionRoots(env, home, platform).sessionsDirs[0]).toBe(path.resolve(sessionsDir))

    const located = await findOmpSessionFile({ sessionId, cwd, env, home, platform })
    expect(located?.file).toBe(await realpath(sessionFile))
    expect(located?.sessionId).toBe(sessionId)

    const redirected = await findOmpSessionFile({
      sessionId: movedHandle,
      cwd,
      env,
      home,
      platform,
    })
    expect(redirected?.file).toBe(await realpath(sessionFile))
    expect(redirected?.sessionId).toBe(sessionId)

    const escaped = await findOmpSessionFile({
      sessionId: 'evil-session',
      cwd,
      env,
      home,
      platform,
    })
    expect(escaped).toBeNull()

    // Appending a fallback model_change attaches cleanly to the current leaf.
    const appended = await appendOmpModelChange({
      file: located!.file,
      root: located!.root,
      sessionId,
      model: 'anthropic/claude-sonnet-4',
      platform,
    })
    expect(appended).toBe(true)

    const lines = (await readFile(located!.file, 'utf8')).trim().split('\n')
    const added = JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>
    expect(added).toMatchObject({
      type: 'model_change',
      parentId: 'a1',
      model: 'anthropic/claude-sonnet-4',
      role: 'default',
    })

    // Local branch reading and replay preserve conversation entries.
    const branch = await readOmpSessionBranch({
      file: located!.file,
      root: located!.root,
      sessionId,
      platform,
    })
    expect(branch?.entries.map((entry) => entry.id)).toContain('a1')

    const watch = makeWatch(sessionId)
    const replayed = await replayOmpLocalHistory({
      file: located!.file,
      root: located!.root,
      sessionId,
      cwd,
      platform,
      deliver: (build) => {
        const out = build(watch.target.context())
        if (!out) return false
        watch.target.apply(out)
        return out.patches.length > 0
      },
    })
    expect(replayed).toEqual({ ok: true, emitted: true })
    expect(
      watch
        .entries()
        .some(
          (entry) =>
            entry.kind === 'agent' && entry.markdown === 'Historical reply from deleted model.',
        ),
    ).toBe(true)
  })

  it('replays a long transcript in slices and stops when told', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-omp-long-')))
    tempDirs.push(root)
    const file = path.join(root, 'long.jsonl')
    const lines: unknown[] = [{ type: 'session', version: 3, id: 'long', cwd: root }]
    for (let i = 0; i < 3_000; i++) {
      lines.push({
        type: 'message',
        id: `h${i}`,
        parentId: i === 0 ? null : `h${i - 1}`,
        message: { role: 'user', content: `Prompt ${i}` },
      })
    }
    await writeFile(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`)
    let taken = 0
    const abort = new AbortController()
    const replay = replayOmpLocalHistory({
      file,
      root,
      sessionId: 'long',
      cwd: root,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      signal: abort.signal,
      deliver: () => {
        // The first slice asks to stop as soon as the loop gets a turn.
        if (taken++ === 0) setImmediate(() => abort.abort(new Error('stop')))
        return true
      },
    })
    await expect(replay).rejects.toThrow('stop')
    expect(taken).toBeGreaterThan(0)
    expect(taken).toBeLessThan(3_000)
  })

  it('recovers natively on AcpConnection.loadSession when omp rejects a deleted model and degrades cleanly without models', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-omp-acp-restore-'))
    tempDirs.push(root)
    const home = path.join(root, 'home')
    const sessionsDir = path.join(home, '.omp', 'agent', 'sessions')
    const cwd = path.join(root, 'repo')
    const cwdDir = path.join(sessionsDir, folderName(cwd))
    await mkdir(cwdDir, { recursive: true })
    await mkdir(cwd, { recursive: true })

    const sessionId = '2418c028-115c-416e-a725-7b0e82aedcf9'
    const sessionFile = path.join(cwdDir, `2026-12-14T08-00-00-000Z_${sessionId}.jsonl`)
    await writeFile(
      sessionFile,
      [
        JSON.stringify({ type: 'session', version: 3, id: sessionId, cwd }),
        JSON.stringify({
          type: 'model_change',
          id: 'm1',
          parentId: null,
          model: 'anyrouter(gpt)/gpt-6.1-sol',
          role: 'default',
        }),
        JSON.stringify({
          type: 'message',
          id: 'u1',
          parentId: 'm1',
          message: { role: 'user', content: 'Review the router' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Here is the OMP transcript.' }],
          },
        }),
      ].join('\n') + '\n',
    )

    const closedProbes: string[] = []
    let loadAttempts = 0
    let offerModels = true

    const fakeOmp = agent({ name: 'omp-restore-test' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'omp', title: 'omp', version: '19.4.9' },
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, resume: {} } },
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'probe-session-1',
        configOptions: offerModels
          ? [
              {
                id: 'mode',
                name: 'Mode',
                category: 'mode' as const,
                type: 'select' as const,
                currentValue: 'default',
                options: [{ value: 'default', name: 'Default' }],
              },
              {
                id: 'model',
                name: 'Model',
                category: 'model' as const,
                type: 'select' as const,
                currentValue: 'anthropic/claude-sonnet-4',
                options: [
                  { value: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
                  { value: 'openai/gpt-5', name: 'GPT-5' },
                ],
              },
            ]
          : [
              {
                id: 'mode',
                name: 'Mode',
                category: 'mode' as const,
                type: 'select' as const,
                currentValue: 'default',
                options: [{ value: 'default', name: 'Default' }],
              },
            ],
      }))
      .onRequest(methods.agent.session.close, (ctx) => {
        closedProbes.push(ctx.params.sessionId)
        return {}
      })
      .onRequest(methods.agent.session.load, async (ctx) => {
        loadAttempts++
        if (ctx.params.sessionId === 'missing-file-session') {
          throw new Error('Could not restore model anyrouter(gpt)/gpt-6.1-sol')
        }
        const raw = await readFile(sessionFile, 'utf8')
        const lastModel = raw
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { type?: string; model?: string })
          .filter((entry) => entry.type === 'model_change')
          .at(-1)?.model
        if (!offerModels || lastModel === 'anyrouter(gpt)/gpt-6.1-sol') {
          throw new Error(`Could not restore model ${lastModel}`)
        }
        await ctx.client.notify(methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Replayed natively by omp acp.' },
          },
        })
        return {
          configOptions: [
            {
              id: 'mode',
              name: 'Mode',
              category: 'mode' as const,
              type: 'select' as const,
              currentValue: 'default',
              options: [{ value: 'default', name: 'Default' }],
            },
            {
              id: 'model',
              name: 'Model',
              category: 'model' as const,
              type: 'select' as const,
              currentValue: lastModel!,
              options: [
                { value: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
                { value: 'openai/gpt-5', name: 'GPT-5' },
              ],
            },
          ],
        }
      })

    const hooks: ConnectionHooks = {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    }
    const connection = AcpConnection.connect(inProcessTransport(fakeOmp), {
      ...hooks,
      agentId: 'omp',
      name: 'OMP',
      home,
      env: {},
      platform: process.platform as 'darwin' | 'linux' | 'win32',
    })
    await connection.initialize('0.1.0')

    // 1. Native recovery: probes default model, appends model_change, retries loadSession.
    const nativeWatch = makeWatch(sessionId)
    connection.register(sessionId, nativeWatch.target)
    const recovered = await connection.loadSession(sessionId, cwd)
    expect(loadAttempts).toBe(2)
    expect(closedProbes).toEqual(['probe-session-1'])
    expect(recovered.modelFallback).toEqual({
      missingModel: 'anyrouter(gpt)/gpt-6.1-sol',
      fallbackModel: 'anthropic/claude-sonnet-4',
    })
    expect(recovered.config.find((option) => option.category === 'model')?.value).toBe(
      'anthropic/claude-sonnet-4',
    )
    expect(
      nativeWatch
        .entries()
        .some(
          (entry) => entry.kind === 'agent' && entry.markdown === 'Replayed natively by omp acp.',
        ),
    ).toBe(true)

    // 2. When OMP has zero models configured, loadSession replays the local .jsonl read-only.
    offerModels = false
    const readonlyWatch = makeWatch(sessionId)
    connection.register(sessionId, readonlyWatch.target)
    const detached = await connection.loadSession(sessionId, cwd)
    expect(detached.modelFallback).toEqual({
      missingModel: 'anthropic/claude-sonnet-4',
      fallbackModel: null,
      detached: true,
    })
    expect(
      readonlyWatch
        .entries()
        .some(
          (entry) => entry.kind === 'agent' && entry.markdown === 'Here is the OMP transcript.',
        ),
    ).toBe(true)

    // 3. When no local .jsonl file exists on disk, loadSession still degrades gracefully without throwing.
    offerModels = true
    const missingWatch = makeWatch('missing-file-session')
    connection.register('missing-file-session', missingWatch.target)
    const detachedNoFile = await connection.loadSession('missing-file-session', cwd)
    expect(detachedNoFile.modelFallback).toEqual({
      missingModel: 'anyrouter(gpt)/gpt-6.1-sol',
      fallbackModel: 'anthropic/claude-sonnet-4',
      detached: true,
    })
    expect(detachedNoFile.config.find((option) => option.category === 'model')?.value).toBe(
      'anthropic/claude-sonnet-4',
    )

    // 4. When live attach explicitly disables detached fallback (#6242), loadSession rejects so
    //    SessionManager can renew on an active model with carried history instead of detaching.
    await expect(
      connection.loadSession('missing-file-session', cwd, { allowDetachedModelFallback: false }),
    ).rejects.toThrow('Could not restore model anyrouter(gpt)/gpt-6.1-sol')

    await connection.close()
  })

  it('includes OMP fallback session roots and honors OMP_* directory env overrides (#6242)', () => {
    const platform = process.platform as 'darwin' | 'linux' | 'win32'
    const home = path.resolve('/tmp/kettu-omp-roots-home')
    const defaultRoots = ompSessionRoots({}, home, platform)
    expect(defaultRoots.sessionsDirs[0]).toBe(path.resolve(home, '.omp', 'agent', 'sessions'))
    expect(defaultRoots.sessionsDirs).toContain(path.resolve(home, '.omp', 'sessions'))

    const profileRoots = ompSessionRoots({ OMP_PROFILE: 'work' }, home, platform)
    expect(profileRoots.sessionsDirs).toContain(
      path.resolve(home, '.omp', 'profiles', 'work', 'sessions'),
    )

    const explicitAgentRoots = ompSessionRoots(
      { OMP_AGENT_DIR: path.resolve('/tmp/custom-omp-agent') },
      home,
      platform,
    )
    expect(explicitAgentRoots.sessionsDirs).toEqual([
      path.resolve('/tmp/custom-omp-agent', 'sessions'),
    ])

    const configDirRoots = ompSessionRoots({ OMP_CONFIG_DIR: '.omp-alt' }, home, platform)
    expect(configDirRoots.sessionsDirs).toContain(
      path.resolve(home, '.omp-alt', 'agent', 'sessions'),
    )
    expect(configDirRoots.sessionsDirs).toContain(path.resolve(home, '.omp-alt', 'sessions'))
  })

  it('parses OMP 19.6.1 leading type:"title" headers and recovers resumeSession via model_change (#6530)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-omp-title-header-'))
    tempDirs.push(root)
    const home = path.join(root, 'home')
    const cwd = path.join(root, 'project')
    const sessionsDir = path.join(home, '.omp', 'agent', 'sessions')
    const cwdDir = path.join(sessionsDir, folderName(cwd))
    await mkdir(cwdDir, { recursive: true })
    await mkdir(cwd, { recursive: true })

    const sessionId = 'omp-1961-title-session'
    const sessionFile = path.join(cwdDir, `2026-12-16T10-00-00-000Z_${sessionId}.jsonl`)
    await writeFile(
      sessionFile,
      [
        // OMP 19.6.1 writes `{"type":"title",...}` as the first JSONL record before `{"type":"session",...}`.
        JSON.stringify({
          type: 'title',
          id: 'title-meta-should-be-skipped',
          title: 'OMP 19.6.1 chat',
          updatedAt: '2026-12-16T10:00:00.000Z',
        }),
        JSON.stringify({
          type: 'session',
          version: 3,
          id: sessionId,
          cwd,
          timestamp: '2026-12-16T10:00:00.000Z',
        }),
        JSON.stringify({
          type: 'model_change',
          id: 'm1',
          parentId: null,
          timestamp: '2026-12-16T10:00:01.000Z',
          model: 'deleted-provider/deleted-model',
          role: 'default',
        }),
        JSON.stringify({
          type: 'message',
          id: 'u1',
          parentId: 'm1',
          timestamp: '2026-12-16T10:00:02.000Z',
          message: { role: 'user', content: 'Continue OMP 19.6.1 session' },
        }),
      ].join('\n') + '\n',
    )

    const platform = process.platform as 'darwin' | 'linux' | 'win32'
    const located = await findOmpSessionFile({ sessionId, cwd, env: {}, home, platform })
    expect(located?.file).toBe(await realpath(sessionFile))
    expect(located?.sessionId).toBe(sessionId)

    const branch = await readOmpSessionBranch({
      file: located!.file,
      root: located!.root,
      sessionId: located!.sessionId,
      platform,
    })
    expect(branch?.leafId).toBe('u1')
    expect(branch?.entries.some((entry) => entry.id === 'title-meta-should-be-skipped')).toBe(false)

    // AcpConnection.resumeSession recovers automatically by locating the title-prefixed file,
    // appending a fallback model_change record, and retrying session/resume natively.
    const app = agent()
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
        agentInfo: { name: 'omp', version: '19.6.1' },
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'probe-1961',
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'openai/gpt-5.4',
            options: [
              { value: 'openai/gpt-5.4', name: 'GPT-5.4' },
              { value: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
            ],
          },
        ],
      }))
      .onRequest(methods.agent.session.close, () => ({}))
      .onRequest(methods.agent.session.resume, async (ctx) => {
        if (ctx.params.sessionId !== sessionId) {
          throw new Error('Could not restore model deleted-provider/deleted-model')
        }
        const text = await readFile(sessionFile, 'utf8')
        const records = text
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { type: string; model?: string })
        const lastModel = [...records].reverse().find((r) => r.type === 'model_change')?.model
        if (!lastModel || lastModel === 'deleted-provider/deleted-model') {
          throw new Error(
            `Could not restore model ${lastModel ?? 'deleted-provider/deleted-model'}`,
          )
        }
        return {
          sessionId: ctx.params.sessionId,
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: lastModel,
              options: [
                { value: 'openai/gpt-5.4', name: 'GPT-5.4' },
                { value: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
              ],
            },
          ],
        }
      })

    const hooks: ConnectionHooks = {
      log: () => {},
      traffic: () => {},
      ignored: () => {},
      account: () => {},
    }
    const connection = AcpConnection.connect(inProcessTransport(app), {
      ...hooks,
      agentId: 'omp',
      name: 'OMP',
      env: {},
      home,
      platform,
    })
    await connection.initialize('1.0.0')

    const resumed = await connection.resumeSession(sessionId, cwd, {
      allowDetachedModelFallback: true,
      fallbackModel: 'anthropic/claude-sonnet-4',
    })
    expect(resumed.modelFallback).toEqual({
      missingModel: 'deleted-provider/deleted-model',
      fallbackModel: 'anthropic/claude-sonnet-4',
    })
    expect(resumed.config.find((o) => o.category === 'model')?.value).toBe(
      'anthropic/claude-sonnet-4',
    )

    // Verify model_change was appended with parentId chained to the active leaf `u1`.
    const appendedLines = (await readFile(sessionFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; parentId?: string; model?: string })
    const lastRecord = appendedLines.at(-1)
    expect(lastRecord).toMatchObject({
      type: 'model_change',
      parentId: 'u1',
      model: 'anthropic/claude-sonnet-4',
    })

    // Missing file on resumeSession with allowDetachedModelFallback: true degrades to detached setup.
    const detachedResume = await connection.resumeSession('missing-omp-1961-session', cwd, {
      allowDetachedModelFallback: true,
    })
    expect(detachedResume.modelFallback?.detached).toBe(true)

    await connection.close()
  })
})
