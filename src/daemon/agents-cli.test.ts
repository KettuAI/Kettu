import { execFileSync } from 'node:child_process'
import { chmod, mkdtemp, open, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { CLI_AGENTS_STARTER } from '@shared/cli-agents'
import type { AgentStatus } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { ArtifactService, type ArtifactServiceDeps } from '../agent-host/artifacts/service'
import type { CliSessionEvent } from '../agent-host/cli-agents'
import { writeConnectFile } from '../agent-host/marketplace/mcp-terminal'
import type { ToolSession } from '../agent-host/session-tools/types'
import {
  AGENTS_HELP,
  AGENTS_SUBCOMMAND_HELP,
  PROMPT_FILE_MAX_BYTES,
  parseAgentsCommand,
  parseLoopbackBridgePort,
  readBridgeConnectFile,
  readStreamUtf8,
  resolveCliProjectArg,
  runAgentsCli,
} from './agents-cli'
import { parseCommand } from './args'

const tempDirs: string[] = []
const services: ArtifactService[] = []

afterEach(async () => {
  await Promise.all(services.splice(0).map((s) => s.stop()))
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-agents-cli-'))
  tempDirs.push(dir)
  return dir
}

describe('parseAgentsCommand & progressive disclosure', () => {
  it('routes `kettu agents ...` from top-level parseCommand', () => {
    expect(parseCommand(['agents', 'list', '--json'])).toEqual({
      kind: 'agents',
      args: ['list', '--json'],
    })
  })

  it('shows overview and per-subcommand help for progressive disclosure', () => {
    expect(parseAgentsCommand([])).toEqual({ kind: 'help' })
    expect(parseAgentsCommand(['--help'])).toEqual({ kind: 'help' })
    expect(parseAgentsCommand(['help'])).toEqual({ kind: 'help' })
    expect(parseAgentsCommand(['run', '--help'])).toEqual({ kind: 'help', subcommand: 'run' })
    expect(parseAgentsCommand(['help', 'wait'])).toEqual({ kind: 'help', subcommand: 'wait' })
    expect(AGENTS_HELP).toContain('kettu agents <subcommand>')
    expect(AGENTS_SUBCOMMAND_HELP.wait).toContain('--timeout')
  })

  it('parses all subcommands with options cleanly', () => {
    expect(parseAgentsCommand(['list', '--host', 'remote-1', '--json'])).toEqual({
      kind: 'list',
      host: 'remote-1',
      json: true,
    })
    expect(
      parseAgentsCommand([
        'run',
        '--project',
        '/repo',
        '--agent',
        'codex',
        '--model',
        'gpt-5',
        '--effort',
        'high',
        '--mode',
        'auto',
        '--title',
        'Review',
        '--prompt',
        'Check patch',
        '--host',
        'mac',
        '--json',
      ]),
    ).toEqual({
      kind: 'run',
      project: '/repo',
      agent: 'codex',
      model: 'gpt-5',
      effort: 'high',
      mode: 'auto',
      title: 'Review',
      prompt: 'Check patch',
      host: 'mac',
      json: true,
    })
    expect(parseAgentsCommand(['send', 's-1', '--prompt-file', 'msg.txt', '--now'])).toEqual({
      kind: 'send',
      id: 's-1',
      promptFile: 'msg.txt',
      now: true,
      json: false,
    })
    expect(
      parseAgentsCommand(['wait', 's-1', '--turn', '2', '--timeout', '45.5', '--json']),
    ).toEqual({
      kind: 'wait',
      id: 's-1',
      turn: 2,
      timeoutSec: 45.5,
      json: true,
    })
    expect(parseAgentsCommand(['show', 's-1', '--host', 'h1'])).toEqual({
      kind: 'show',
      id: 's-1',
      host: 'h1',
      json: false,
    })
    expect(parseAgentsCommand(['history', 's-1', '--before', '5', '--limit', '10'])).toEqual({
      kind: 'history',
      id: 's-1',
      before: 5,
      limit: 10,
      json: false,
    })
    expect(
      parseAgentsCommand([
        'sessions',
        '--project',
        '/repo',
        '--query',
        'fix',
        '--archived',
        '--limit',
        '20',
      ]),
    ).toEqual({
      kind: 'sessions',
      project: '/repo',
      query: 'fix',
      archived: true,
      limit: 20,
      json: false,
    })
    expect(parseAgentsCommand(['on', '--json'])).toEqual({
      kind: 'toggle',
      enabled: true,
      json: true,
    })
    expect(parseAgentsCommand(['off'])).toEqual({ kind: 'toggle', enabled: false, json: false })
  })

  it('rejects invalid combinations, missing required flags, and out-of-range numeric options', () => {
    expect(parseAgentsCommand(['run', '--agent', 'codex'])).toMatchObject({ kind: 'usage' })
    expect(parseAgentsCommand(['run', '--project', '/repo'])).toMatchObject({ kind: 'usage' })
    expect(
      parseAgentsCommand([
        'run',
        '--project',
        '/repo',
        '--agent',
        'codex',
        '--prompt',
        'hi',
        '--prompt-file',
        'f.txt',
      ]),
    ).toMatchObject({ kind: 'usage' })
    expect(parseAgentsCommand(['send'])).toMatchObject({ kind: 'usage' })
    expect(parseAgentsCommand(['wait', 's-1', '--turn', '0'])).toMatchObject({ kind: 'usage' })
    expect(parseAgentsCommand(['wait', 's-1', '--timeout', '-5'])).toMatchObject({ kind: 'usage' })
    expect(parseAgentsCommand(['history', 's-1', '--limit', '99'])).toMatchObject({ kind: 'usage' })
    expect(parseAgentsCommand(['show', 's-1', '--timeout', '5'])).toMatchObject({ kind: 'usage' })
    expect(parseAgentsCommand(['bogus'])).toMatchObject({ kind: 'usage' })
  })
})

describe('bridge connect-file validation and project resolution', () => {
  it('allows only loopback http://127.0.0.1:<port> or localhost URLs', () => {
    expect(parseLoopbackBridgePort('http://127.0.0.1:4321')).toBe(4321)
    expect(parseLoopbackBridgePort('http://localhost:4321/')).toBe(4321)
    expect(parseLoopbackBridgePort('https://127.0.0.1:4321')).toBeNull()
    expect(parseLoopbackBridgePort('http://192.168.1.10:4321')).toBeNull()
    expect(parseLoopbackBridgePort('http://user:pass@127.0.0.1:4321')).toBeNull()
    expect(parseLoopbackBridgePort('http://127.0.0.1:4321/evil')).toBeNull()
  })

  it('rejects missing, symlinked, and group/world-readable mcp-bridge.txt files', async () => {
    const dir = await makeTempDir()
    const missing = await readBridgeConnectFile(dir, 'darwin')
    expect(missing).toMatchObject({ ok: false, missing: true })

    const file = path.join(dir, 'mcp-bridge.txt')
    await writeFile(file, 'kettu-mcp-bridge 1\nurl=http://127.0.0.1:4567\nkey=secret-key\n', {
      mode: 0o644,
    })
    await chmod(file, 0o644)
    const wide = await readBridgeConnectFile(dir, 'darwin')
    expect(wide.ok).toBe(false)

    await chmod(file, 0o600)
    const valid = await readBridgeConnectFile(dir, 'darwin')
    expect(valid).toEqual({
      ok: true,
      target: { port: 4567, key: 'secret-key', dataDir: dir },
    })

    const linkDir = await makeTempDir()
    await symlink(file, path.join(linkDir, 'mcp-bridge.txt'))
    const linked = await readBridgeConnectFile(linkDir, 'darwin')
    expect(linked.ok).toBe(false)
  })

  it('resolves local relative paths while preserving registered project names and remote paths', () => {
    expect(resolveCliProjectArg('./sub', { cwd: '/work/root', home: '/Users/dev' })).toBe(
      path.resolve('/work/root', './sub'),
    )
    expect(resolveCliProjectArg('~/proj', { cwd: '/work/root', home: '/Users/dev' })).toBe(
      path.join('/Users/dev', 'proj'),
    )
    expect(resolveCliProjectArg('Kettu', { cwd: '/work/root', home: '/Users/dev' })).toBe('Kettu')
    expect(
      resolveCliProjectArg('./remote-dir', {
        host: 'linux-box',
        cwd: '/work/root',
        home: '/Users/dev',
      }),
    ).toBe('./remote-dir')
  })
})

describe('runAgentsCli end-to-end against loopback ArtifactService', () => {
  async function startMockHost(enabled: boolean) {
    const dataDir = await makeTempDir()
    const key = 'cli-e2e-bridge-key-9876543210'
    const listeners = new Set<(event: CliSessionEvent) => void>()
    const sessions = new Map<
      string,
      {
        info: ToolSession
        reply: string | null
        turns: Array<{
          number: number
          agentId: AgentId
          user: string
          assistant: string
          reply?: string
        }>
      }
    >()

    const service = new ArtifactService({
      appVersion: '0.1.86',
      log: () => {},
      plan: { set: () => true },
      report: { add: () => 'added' },
      terminal: { key: () => key, caller: () => null },
      cliAgents: {
        subscribeSessionEvents: (fn: (event: CliSessionEvent) => void) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      },
      sessions: {
        info: (id: string) => sessions.get(id)?.info ?? null,
        list: () => [...sessions.values()].map((s) => s.info),
        listAll: () => [...sessions.values()].map((s) => s.info),
        lastReply: async (id: string) => sessions.get(id)?.reply ?? null,
        history: async (id: string, before: number | undefined, limit: number) => {
          const turns = sessions.get(id)?.turns ?? []
          const bounded = before === undefined ? turns : turns.filter((t) => t.number < before)
          return { turns: bounded.slice(-limit), total: turns.length }
        },
        rename: () => {},
        work: () => [],
        archiveAfterTurn: () => {},
        archiveNow: async () => {},
        unarchive: async () => {},
        markRead: () => ({ cleared: true, attention: 'none' as const, when: 'now' as const }),
        start: async (callerId: string, params: Record<string, unknown>) => {
          const id = 'sess-e2e-1'
          const now = Date.now()
          sessions.set(id, {
            info: {
              id,
              title: String(params.title ?? 'E2E Task'),
              agentId: (params.agentId as AgentId) ?? 'codex',
              status: 'running',
              updatedAt: now,
              createdAt: now,
              parentId: null,
              startedBy: callerId,
              archived: false,
              projectPath: String(params.projectPath ?? '/repo'),
            },
            reply: null,
            turns: [
              {
                number: 1,
                agentId: (params.agentId as AgentId) ?? 'codex',
                user: String(params.prompt ?? ''),
                assistant: '',
              },
            ],
          })
          return id
        },
        carried: () => ({}),
        agentOptions: () => null,
        readOptions: async () => {},
        choices: async () => ({ model: null, effort: null }),
        held: () => false,
        send: async (id: string, text: string) => {
          const s = sessions.get(id)!
          s.turns.push({
            number: s.turns.length + 1,
            agentId: s.info.agentId,
            user: text,
            assistant: '',
          })
          s.info.status = 'running'
          return { delivered: 'sent' as const }
        },
        stop: async () => ({
          stoppedTurn: false,
          clearedQueue: 0,
          stoppedSubagents: [],
          stoppedSessions: [],
          stoppedTasks: [],
          alreadyIdle: true,
        }),
        started: () => [...sessions.values()].map((s) => s.info),
        limits: () => ({ concurrent: 10, perDay: 100 }),
        name: () => 'Kettu CLI',
        agentName: () => 'Codex',
        agentLabel: () => 'Codex',
        agents: () => [
          {
            id: 'codex',
            name: 'Codex',
            harnessId: 'codex',
            harnessName: 'Codex',
            installed: true,
            ready: true,
            version: '1.0.0',
            path: '/usr/local/bin/codex',
            capabilities: { mcpHttp: true },
            kettuServer: { runs: true },
          } as unknown as AgentStatus,
        ],
        roles: async () => [],
        role: async () => null,
        mode: async () => ({ id: 'auto', name: 'Auto' }),
        starterRank: () => null,
        startMode: () => 'auto',
      },
    } as unknown as ArtifactServiceDeps)

    services.push(service)
    await service.start()
    service.configureCliAgents({ enabled })
    await writeConnectFile(dataDir, `http://127.0.0.1:${service.listeningPort!}`, key)

    return {
      dataDir,
      service,
      sessions,
      emit: (event: CliSessionEvent) => {
        for (const fn of [...listeners]) fn(event)
      },
    }
  }

  it('points to CLI commands when host or agent lookup fails', async () => {
    const { dataDir } = await startMockHost(true)
    const unknown =
      'Unknown host "missing". Available hosts: local. Call list_targets to inspect hosts.'
    const absent =
      'Pi is not installed on this computer. list_agents shows the agents that can start.'
    const remote = 'No agent pi on "Mac". Call list_agents(host: "mac") to see available agents.'
    const run = ['run', '--project', '/repo', '--prompt', 'test', '--agent']
    for (const [args, hint, message] of [
      [['list', '--agent', 'missing'], 'kettu agents list'],
      [[...run, 'missing'], 'kettu agents list'],
      [['list', '--host', 'missing'], 'kettu hosts', unknown],
      [['sessions', '--host', 'missing'], 'kettu hosts', unknown],
      [[...run, 'pi'], 'kettu agents list', absent],
      [[...run, 'pi', '--host', 'Mac'], 'kettu agents list --host', remote],
    ] as const) {
      let stderr = ''
      const code = await runAgentsCli([...args, '--data', dataDir], {
        stderr: (text) => {
          stderr += text
        },
        ...(message && {
          callRpc: async () => ({ ok: false, code: 'not_found', message }) as const,
        }),
      })
      expect(code).toBe(1)
      expect(stderr).toContain(hint)
      expect(stderr).not.toMatch(/list_targets|list_agents/)
    }
  })

  it('drives list, run (--prompt, --prompt-file, stdin), wait (completed & timeout), show, history, and sessions', async () => {
    const h = await startMockHost(true)
    const run = async (args: string[], extra?: { stdinText?: string; stdinIsTTY?: boolean }) => {
      let stdout = ''
      let stderr = ''
      const code = await runAgentsCli([...args, '--data', h.dataDir], {
        stdout: (t) => {
          stdout += t
        },
        stderr: (t) => {
          stderr += t
        },
        stdin: Readable.from(extra?.stdinText !== undefined ? [extra.stdinText] : []),
        stdinIsTTY: extra?.stdinIsTTY ?? extra?.stdinText === undefined,
      })
      return { code, stdout, stderr }
    }

    // Help outputs cleanly with exit 0
    const helpRes = await run(['--help'])
    expect(helpRes.code).toBe(0)
    expect(helpRes.stdout).toContain('kettu agents <subcommand>')

    // List JSON
    const listRes = await run(['list', '--json'])
    expect(listRes.code).toBe(0)
    expect(JSON.parse(listRes.stdout)).toMatchObject({
      agents: [{ id: 'codex', status: 'ready' }],
    })

    // Run via --prompt-file
    const promptDir = await makeTempDir()
    const promptPath = path.join(promptDir, 'prompt.txt')
    await writeFile(promptPath, 'Review from file')
    const runRes = await run([
      'run',
      '--project',
      '/repo',
      '--agent',
      'codex',
      '--prompt-file',
      promptPath,
      '--json',
    ])
    expect(runRes.code).toBe(0)
    const started = JSON.parse(runRes.stdout) as { id: string; turn: number }
    expect(started).toMatchObject({ id: 'sess-e2e-1', turn: 1 })
    expect(h.sessions.get('sess-e2e-1')?.info.startedBy).toBe(CLI_AGENTS_STARTER)

    // Wait times out with exit code 124 and still prints JSON
    const timeoutRes = await run(['wait', 'sess-e2e-1', '--timeout', '0.05', '--json'])
    expect(timeoutRes.code).toBe(124)
    expect(JSON.parse(timeoutRes.stdout)).toMatchObject({ status: 'timeout' })

    // Event-driven wait succeeds when turn completes
    const waitPromise = run(['wait', 'sess-e2e-1', '--turn', '1', '--timeout', '5', '--json'])
    await new Promise((r) => setTimeout(r, 25))
    const sess = h.sessions.get('sess-e2e-1')!
    sess.reply = 'Looks great!'
    sess.turns[0]!.assistant = 'Looks great!'
    sess.turns[0]!.reply = 'Looks great!'
    sess.info.status = 'ready'
    h.emit({ hostId: null, sessionId: 'sess-e2e-1', kind: 'turn_ended' })
    const waited = await waitPromise
    expect(waited.code).toBe(0)
    expect(JSON.parse(waited.stdout)).toMatchObject({
      id: 'sess-e2e-1',
      status: 'completed',
      turn: 1,
      reply: 'Looks great!',
    })

    // Send via piped stdin
    const sendRes = await run(['send', 'sess-e2e-1', '--json'], {
      stdinText: 'Follow-up from stdin',
      stdinIsTTY: false,
    })
    expect(sendRes.code).toBe(0)
    expect(JSON.parse(sendRes.stdout)).toMatchObject({
      id: 'sess-e2e-1',
      delivered: 'sent',
      turn: 2,
    })

    // Empty TTY prompt returns exit code 2
    const emptyPrompt = await run(['send', 'sess-e2e-1'], { stdinIsTTY: true })
    expect(emptyPrompt.code).toBe(2)
    expect(emptyPrompt.stderr).toContain('No prompt provided')

    // Show, history, and sessions
    const showRes = await run(['show', 'sess-e2e-1', '--json'])
    expect(showRes.code).toBe(0)
    expect(JSON.parse(showRes.stdout)).toMatchObject({ id: 'sess-e2e-1', reply: 'Looks great!' })

    const histRes = await run(['history', 'sess-e2e-1', '--json'])
    expect(histRes.code).toBe(0)
    expect(JSON.parse(histRes.stdout)).toMatchObject({ id: 'sess-e2e-1', totalTurns: 2 })

    const listSessRes = await run(['sessions', '--json'])
    expect(listSessRes.code).toBe(0)
    expect(JSON.parse(listSessRes.stdout)).toMatchObject({
      sessions: [{ id: 'sess-e2e-1' }],
    })
  })

  it('returns exit code 3 when Kettu is not running and exit code 1 when CLI agents is disabled', async () => {
    const emptyDir = await makeTempDir()
    let stderr = ''
    const missingCode = await runAgentsCli(['list', '--data', emptyDir], {
      stderr: (t) => {
        stderr += t
      },
    })
    expect(missingCode).toBe(3)
    expect(stderr).toContain('not running')

    const disabledHost = await startMockHost(false)
    let disabledErr = ''
    const disabledCode = await runAgentsCli(['list', '--data', disabledHost.dataDir], {
      stderr: (t) => {
        disabledErr += t
      },
    })
    expect(disabledCode).toBe(1)
    expect(disabledErr).toContain('disabled')

    // Toggle callback works cleanly
    let toggleOut = ''
    const toggled = await runAgentsCli(['on', '--json'], {
      stdout: (t) => {
        toggleOut += t
      },
      toggleDaemonCliAgents: async (enabled) => ({ enabled }),
    })
    expect(toggled).toBe(0)
    expect(JSON.parse(toggleOut)).toEqual({ enabled: true })
  })

  it('rejects oversized and non-regular --prompt-file paths upfront and bounds streaming reads (#12244)', async () => {
    const dir = await makeTempDir()
    const runPromptFile = async (promptFile: string) => {
      let stderr = ''
      const code = await runAgentsCli(
        ['run', '--project', '/repo', '--agent', 'codex', '--prompt-file', promptFile],
        {
          cwd: dir,
          stderr: (text) => {
            stderr += text
          },
        },
      )
      return { code, stderr }
    }

    // Sparse oversized file rejected upfront via stat without reading all bytes.
    const hugePath = path.join(dir, 'huge.txt')
    const fh = await open(hugePath, 'w')
    try {
      await fh.truncate(PROMPT_FILE_MAX_BYTES + 1)
    } finally {
      await fh.close()
    }
    const oversized = await runPromptFile(hugePath)
    expect(oversized.code).toBe(2)
    expect(oversized.stderr).toContain(
      `Prompt file exceeds maximum size (${PROMPT_FILE_MAX_BYTES} bytes).`,
    )

    // Directory rejected upfront as non-regular file.
    const dirRes = await runPromptFile(dir)
    expect(dirRes.code).toBe(2)
    expect(dirRes.stderr).toContain('Prompt file must be a regular file')

    // Character device and FIFO rejected upfront on POSIX without hanging.
    if (process.platform !== 'win32') {
      const zeroRes = await runPromptFile('/dev/zero')
      expect(zeroRes.code).toBe(2)
      expect(zeroRes.stderr).toContain('Prompt file must be a regular file')

      const fifoPath = path.join(dir, 'prompt.fifo')
      execFileSync('mkfifo', [fifoPath])
      const fifoRes = await runPromptFile(fifoPath)
      expect(fifoRes.code).toBe(2)
      expect(fifoRes.stderr).toContain('Prompt file must be a regular file')
    }

    // Streaming read stops immediately once cumulative bytes exceed the cap.
    let emitted = 0
    const stream = Readable.from(
      (async function* () {
        for (let i = 0; i < 100; i += 1) {
          emitted += 1
          yield Buffer.alloc(64, 0x61)
        }
      })(),
    )
    await expect(readStreamUtf8(stream, 128)).rejects.toThrow(
      'Prompt exceeds maximum size (128 bytes).',
    )
    expect(emitted).toBeLessThanOrEqual(4)
  })
})
