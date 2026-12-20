// Unit and connection-level regression tests for crow-cli's default `crow-mcp` diagnostics and PATH.

import type { ChildProcess } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { agent, methods, RequestError } from '@agentclientprotocol/sdk/unstable'
import {
  agent as v2Agent,
  methods as v2Methods,
  RequestError as V2RequestError,
} from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { afterEach, describe, expect, it } from 'vitest'
import { CROW_CLI } from '../agents/crow-cli'
import type { LaunchSpec } from '../catalog'
import { AgentRequestError, type AgentConnection, type ConnectionHooks } from '../connection'
import type { HostedContext, HostedSpawnOptions } from '../driver'
import { setLocale } from '../i18n'
import { AcpConnection, inProcessTransport, processTransport } from './connection'
import {
  createAcpStderrTracker,
  detectCrowMcpFailure,
  ensureBinaryDirOnPath,
  formatCrowMcpFailure,
} from './crow-mcp'
import { ACP_PROVIDERS_DRIVER } from './driver'
import { AcpV2Connection } from './v2/connection'

const connections: AgentConnection[] = []

afterEach(() => {
  for (const connection of connections.splice(0)) connection.close()
  setLocale('en')
})

function hooks(): ConnectionHooks {
  return {
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: () => {},
  }
}

async function catchAgentError(run: () => Promise<unknown>): Promise<AgentRequestError> {
  try {
    await run()
  } catch (error) {
    expect(error).toBeInstanceOf(AgentRequestError)
    return error as AgentRequestError
  }
  throw new Error('Expected AgentRequestError to be thrown')
}

describe('ensureBinaryDirOnPath', () => {
  it('prepends the binary directory on POSIX when missing from PATH', () => {
    const out = ensureBinaryDirOnPath(
      { PATH: '/usr/local/bin:/usr/bin', HOME: '/Users/dev' },
      '/Users/dev/Library/Application Support/Kettu/adapters/crow-cli/0.1.49/crow-cli',
      'darwin',
    )
    expect(out.PATH).toBe(
      '/Users/dev/Library/Application Support/Kettu/adapters/crow-cli/0.1.49:/usr/local/bin:/usr/bin',
    )
    expect(out.HOME).toBe('/Users/dev')
  })

  it('keeps PATH unchanged when the binary directory is already present (even with trailing slash)', () => {
    const env = { PATH: '/opt/homebrew/bin:/usr/local/bin/:/usr/bin' }
    const out = ensureBinaryDirOnPath(env, '/usr/local/bin/crow-cli', 'darwin')
    expect(out).toBe(env)
  })

  it('does not add relative directories for bare command names', () => {
    const env = { PATH: '/usr/bin' }
    expect(ensureBinaryDirOnPath(env, 'crow-cli', 'darwin')).toBe(env)
    expect(ensureBinaryDirOnPath(env, './crow-cli', 'linux')).toBe(env)
  })

  it('preserves Windows Path variable casing and compares case-insensitively', () => {
    const added = ensureBinaryDirOnPath(
      { Path: 'C:\\Windows\\System32' },
      'C:\\Users\\Dev\\AppData\\Local\\Kettu\\crow-cli\\crow-cli.exe',
      'win32',
    )
    expect(added.Path).toBe('C:\\Users\\Dev\\AppData\\Local\\Kettu\\crow-cli;C:\\Windows\\System32')
    expect(added.PATH).toBeUndefined()

    const already = { Path: 'C:\\Tools\\Crow\\;C:\\Windows\\System32' }
    expect(ensureBinaryDirOnPath(already, 'c:\\tools\\crow\\crow-cli.exe', 'win32')).toBe(already)
  })
})

describe('detectCrowMcpFailure & formatCrowMcpFailure', () => {
  it('detects ModuleNotFoundError for crow_cli.mcp.execute in stderr with opaque Client failed to connect', () => {
    const kind = detectCrowMcpFailure({
      errorMessage: 'Client failed to connect',
      stderr: [
        'Traceback (most recent call last):',
        '  File "crow_cli/cli.py", line 42, in main',
        "ModuleNotFoundError: No module named 'crow_cli.mcp.execute'",
      ].join('\n'),
    })
    expect(kind).toBe('missing-module')

    const en = formatCrowMcpFailure(kind!, { agentName: 'crow-cli', platform: 'darwin' })
    expect(en).toContain('crow-mcp')
    expect(en).toContain('crow_cli.mcp.execute')
    expect(en).toContain('mcpServers: {}')
    expect(en).toContain('config.yaml')

    setLocale('zh-CN')
    const zh = formatCrowMcpFailure(kind!, { agentName: 'crow-cli', platform: 'darwin' })
    expect(zh).toContain('crow-mcp')
    expect(zh).toContain('crow_cli.mcp.execute')
    expect(zh).toContain('mcpServers: {}')
    expect(zh).toContain('config.yaml')
  })

  it('detects crow_cli.mcp.execute when connectionClosed is true', () => {
    expect(
      detectCrowMcpFailure({
        errorMessage: 'The agent connection closed',
        connectionClosed: true,
        stderr: "ModuleNotFoundError: No module named 'crow_cli.mcp.execute'\n",
      }),
    ).toBe('missing-module')
  })

  it('detects [Errno 2] missing crow-cli in either RPC payload or stderr', () => {
    expect(
      detectCrowMcpFailure({
        errorMessage: 'Internal error',
        errorData: { details: "[Errno 2] No such file or directory: 'crow-cli'" },
      }),
    ).toBe('binary-not-on-path')

    expect(
      detectCrowMcpFailure({
        errorMessage: 'Client failed to connect',
        stderr: "FileNotFoundError: [Errno 2] No such file or directory: 'crow-cli'\n",
      }),
    ).toBe('binary-not-on-path')

    const msg = formatCrowMcpFailure('binary-not-on-path', {
      agentName: 'crow-cli',
      platform: 'darwin',
    })
    expect(msg).toContain('crow-mcp')
    expect(msg).toContain('PATH')
    expect(msg).toContain('config.yaml')
  })

  it('detects explicit crow-mcp connection failures in RPC error or stderr', () => {
    expect(
      detectCrowMcpFailure({
        errorMessage: "Failed to connect to MCP server 'crow-mcp': Connection closed",
      }),
    ).toBe('mcp-connect-failed')

    expect(
      detectCrowMcpFailure({
        errorMessage: 'Connection closed',
        stderr: "ERROR Failed to start MCP server 'crow-mcp': Client failed to connect\n",
      }),
    ).toBe('mcp-connect-failed')

    const macMsg = formatCrowMcpFailure('mcp-connect-failed', {
      agentName: 'crow-cli',
      platform: 'darwin',
    })
    expect(macMsg).toContain('crow-mcp')
    expect(macMsg).toContain('macOS')
    expect(macMsg).toContain('mcpServers: {}')

    const linuxMsg = formatCrowMcpFailure('mcp-connect-failed', {
      agentName: 'crow-cli',
      platform: 'linux',
    })
    expect(linuxMsg).toContain('crow-mcp')
    expect(linuxMsg).not.toContain('macOS')
  })

  it('does not misclassify unrelated Connection closed or Client failed to connect errors', () => {
    expect(
      detectCrowMcpFailure({
        errorMessage: 'Connection closed',
        connectionClosed: true,
        stderr: '',
      }),
    ).toBeNull()

    expect(
      detectCrowMcpFailure({
        errorMessage: 'Client failed to connect',
        stderr: 'ERROR Failed to connect to MCP server github-mcp: Connection closed\n',
      }),
    ).toBeNull()

    expect(
      detectCrowMcpFailure({
        errorMessage: 'Connection closed',
        connectionClosed: true,
        stderr: "FileNotFoundError: [Errno 2] No such file or directory: 'npx'\n",
      }),
    ).toBeNull()

    expect(
      detectCrowMcpFailure({
        errorMessage: 'Connection closed',
        connectionClosed: true,
        stderr: 'INFO Loading configured MCP server crow-mcp\nSegmentation fault\n',
      }),
    ).toBeNull()

    expect(
      detectCrowMcpFailure({
        errorMessage: 'Invalid API key',
        stderr: "ModuleNotFoundError: No module named 'crow_cli.mcp.execute'\n",
      }),
    ).toBeNull()

    expect(
      detectCrowMcpFailure({
        errorMessage: "Failed to connect to MCP server 'crow-mcp': Connection closed",
        authRequired: true,
      }),
    ).toBeNull()
  })
})

describe('AcpConnection & AcpV2Connection crow-mcp error surfacing', () => {
  it('surfaces actionable crow-mcp error on crow-cli v1 session/new with crow_cli.mcp.execute stderr', async () => {
    const stderrStream = new PassThrough()
    const stderr = createAcpStderrTracker(stderrStream, { platform: 'darwin' })!

    const app = agent({ name: 'crow-cli-v1' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => {
        stderrStream.write(
          "Traceback (most recent call last):\nModuleNotFoundError: No module named 'crow_cli.mcp.execute'\n",
        )
        throw RequestError.internalError({ details: 'Client failed to connect' })
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      ...hooks(),
      agentId: 'crow-cli',
      name: 'crow-cli',
      platform: 'darwin',
      stderr,
      crowMcpStderrSettleMs: 10,
    })
    connections.push(connection)
    await connection.initialize('1.0.0')

    const error = await catchAgentError(() =>
      connection.newSession('/tmp/proj', { mcpServers: [] }),
    )
    expect(error.kind).toBe('agent_error')
    expect(error.message).toContain('crow-mcp')
    expect(error.message).toContain('crow_cli.mcp.execute')
    expect(error.message).toContain('config.yaml')
    stderr.dispose()
  })

  it('surfaces actionable crow-mcp error on crow-cli v1 session/new when stderr arrives slightly after transport close', async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderrStream = new PassThrough()
    const stderr = createAcpStderrTracker(stderrStream, { platform: 'darwin' })!

    let buf = ''
    stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line) as { id?: number | string; method?: string }
        if (msg.method === 'initialize') {
          stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
            })}\n`,
          )
        } else if (msg.method === 'session/new') {
          stdout.end()
          setTimeout(() => {
            stderrStream.write("ModuleNotFoundError: No module named 'crow_cli.mcp.execute'\n")
            stderrStream.end()
          }, 15)
        }
      }
    })

    const connection = AcpConnection.connect(processTransport(stdin, stdout), {
      ...hooks(),
      agentId: 'crow-cli',
      name: 'crow-cli',
      platform: 'darwin',
      stderr,
      crowMcpStderrSettleMs: 150,
    })
    connections.push(connection)
    await connection.initialize('1.0.0')

    const error = await catchAgentError(() =>
      connection.newSession('/tmp/proj', { mcpServers: [] }),
    )
    expect(error.kind).toBe('agent_error')
    expect(error.message).toContain('crow-mcp')
    expect(error.message).toContain('crow_cli.mcp.execute')
    stderr.dispose()
  })

  it('does not leak an earlier crow-mcp stderr error into a later unrelated session/new failure', async () => {
    const stderrStream = new PassThrough()
    const stderr = createAcpStderrTracker(stderrStream, { platform: 'darwin' })!
    let calls = 0

    const app = agent({ name: 'crow-cli-v1-stale' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => {
        calls++
        if (calls === 1) {
          stderrStream.write("ModuleNotFoundError: No module named 'crow_cli.mcp.execute'\n")
          throw RequestError.internalError({ details: 'Client failed to connect' })
        }
        throw RequestError.internalError({ details: 'Connection closed' })
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      ...hooks(),
      agentId: 'crow-cli',
      name: 'crow-cli',
      platform: 'darwin',
      stderr,
      crowMcpStderrSettleMs: 10,
    })
    connections.push(connection)
    await connection.initialize('1.0.0')

    const first = await catchAgentError(() =>
      connection.newSession('/tmp/proj', { mcpServers: [] }),
    )
    expect(first.message).toContain('crow-mcp')

    const second = await catchAgentError(() =>
      connection.newSession('/tmp/proj', { mcpServers: [] }),
    )
    expect(second.message).toBe('Connection closed')
    expect(second.message).not.toContain('crow-mcp')
    stderr.dispose()
  })

  it('never misclassifies unrelated crow-cli or other-agent Connection closed errors', async () => {
    const crowStderrStream = new PassThrough()
    const crowStderr = createAcpStderrTracker(crowStderrStream, { platform: 'darwin' })!

    const crowApp = agent({ name: 'crow-cli-unrelated' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => {
        throw RequestError.internalError({ details: 'Connection closed' })
      })

    const crowConn = AcpConnection.connect(inProcessTransport(crowApp), {
      ...hooks(),
      agentId: 'crow-cli',
      name: 'crow-cli',
      platform: 'darwin',
      stderr: crowStderr,
      crowMcpStderrSettleMs: 10,
    })
    connections.push(crowConn)
    await crowConn.initialize('1.0.0')

    const crowErr = await catchAgentError(() =>
      crowConn.newSession('/tmp/proj', { mcpServers: [] }),
    )
    expect(crowErr.message).toBe('Connection closed')
    expect(crowErr.message).not.toContain('crow-mcp')
    crowStderr.dispose()

    const otherStderrStream = new PassThrough()
    const otherStderr = createAcpStderrTracker(otherStderrStream, { platform: 'darwin' })!
    const otherApp = agent({ name: 'goose-other' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => {
        otherStderrStream.write("ModuleNotFoundError: No module named 'crow_cli.mcp.execute'\n")
        throw RequestError.internalError({ details: 'Connection closed' })
      })

    const otherConn = AcpConnection.connect(inProcessTransport(otherApp), {
      ...hooks(),
      agentId: 'goose',
      name: 'goose',
      platform: 'darwin',
      stderr: otherStderr,
      crowMcpStderrSettleMs: 10,
    })
    connections.push(otherConn)
    await otherConn.initialize('1.0.0')

    const otherErr = await catchAgentError(() =>
      otherConn.newSession('/tmp/proj', { mcpServers: [] }),
    )
    expect(otherErr.message).toBe('Connection closed')
    expect(otherErr.message).not.toContain('crow-mcp')
    otherStderr.dispose()
  })

  it('surfaces actionable crow-mcp error in AcpV2Connection and ignores other agents', async () => {
    const stderrStream = new PassThrough()
    const stderr = createAcpStderrTracker(stderrStream, { platform: 'darwin' })!

    const app = v2Agent({ name: 'crow-cli-v2' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'crow-cli', version: '0.1.49' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.new, () => {
        stderrStream.write("ModuleNotFoundError: No module named 'crow_cli.mcp.execute'\n")
        throw V2RequestError.internalError({ details: 'Client failed to connect' })
      })

    const crowConn = AcpV2Connection.connect(inProcessTransport(app), {
      ...hooks(),
      agentId: 'crow-cli',
      name: 'crow-cli',
      platform: 'darwin',
      stderr,
      crowMcpStderrSettleMs: 10,
    })
    connections.push(crowConn)
    await crowConn.initialize('1.0.0')

    const crowErr = await catchAgentError(() =>
      crowConn.newSession('/tmp/proj', { mcpServers: [] }),
    )
    expect(crowErr.kind).toBe('agent_error')
    expect(crowErr.message).toContain('crow-mcp')
    expect(crowErr.message).toContain('crow_cli.mcp.execute')
    stderr.dispose()

    const otherConn = AcpV2Connection.connect(inProcessTransport(app), {
      ...hooks(),
      agentId: 'codex',
      name: 'Codex',
      platform: 'darwin',
      crowMcpStderrSettleMs: 10,
    })
    connections.push(otherConn)
    await otherConn.initialize('1.0.0')

    const otherErr = await catchAgentError(() =>
      otherConn.newSession('/tmp/proj', { mcpServers: [] }),
    )
    expect(otherErr.message).toBe('Client failed to connect')
    expect(otherErr.message).not.toContain('crow-mcp')
  })
})

describe('ACP_PROVIDERS_DRIVER crow-cli PATH and stderr integration', () => {
  function runCrowDriver(behavior: 'crow-mcp-crash' | 'unrelated-close') {
    const spawned: HostedSpawnOptions[] = []
    const spec: LaunchSpec = {
      command: '/opt/kettu/adapters/crow-cli/0.1.49/crow-cli',
      args: ['acp'],
      env: {},
      shell: false,
      display: { command: 'crow-cli', args: ['acp'], env: {} },
    }
    const context: HostedContext = {
      def: CROW_CLI,
      hooks: hooks(),
      spec,
      env: { PATH: '/usr/bin:/bin', HOME: '/Users/dev' },
      platform: 'darwin',
      spawn: (options) => {
        spawned.push(options)
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        let buffer = ''
        stdin.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf8')
          for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
            const line = buffer.slice(0, nl).trim()
            buffer = buffer.slice(nl + 1)
            if (!line) continue
            const msg = JSON.parse(line) as { id?: number | string; method?: string }
            if (msg.method === 'initialize') {
              stdout.write(
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    protocolVersion: 1,
                    agentInfo: { name: 'crow-cli', version: '0.1.49' },
                    agentCapabilities: {},
                    authMethods: [],
                  },
                })}\n`,
              )
            } else if (msg.method === 'session/new') {
              if (behavior === 'crow-mcp-crash') {
                stderr.write(
                  "Traceback (most recent call last):\nModuleNotFoundError: No module named 'crow_cli.mcp.execute'\n",
                )
                stdout.write(
                  `${JSON.stringify({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: {
                      code: -32603,
                      message: 'Internal error',
                      data: { details: 'Client failed to connect' },
                    },
                  })}\n`,
                )
              } else {
                stdout.end()
                stderr.end()
              }
            }
          }
        })
        return { stdin, stdout, stderr, pid: 4200 } as unknown as ChildProcess
      },
    }
    const connection = ACP_PROVIDERS_DRIVER.connect(context)
    connections.push(connection)
    return { connection, spawned }
  }

  it('prepends crow-cli binary directory to PATH and surfaces crow-mcp stderr diagnostics', async () => {
    const { connection, spawned } = runCrowDriver('crow-mcp-crash')
    await connection.initialize('1.0.0')

    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.env.PATH).toBe('/opt/kettu/adapters/crow-cli/0.1.49:/usr/bin:/bin')

    const error = await catchAgentError(() => connection.newSession('/tmp/proj'))
    expect(error.kind).toBe('agent_error')
    expect(error.message).toContain('crow-mcp')
    expect(error.message).toContain('crow_cli.mcp.execute')
    expect(error.message).toContain('config.yaml')
  })

  it('preserves closed error on unrelated crow-cli session/new stream close', async () => {
    const { connection } = runCrowDriver('unrelated-close')
    await connection.initialize('1.0.0')

    const error = await catchAgentError(() => connection.newSession('/tmp/proj'))
    expect(error.kind).toBe('closed')
    expect(error.message).not.toContain('crow-mcp')
  })

  it('declares macOS-only harness note metadata on CROW_CLI definition', () => {
    expect(CROW_CLI.harnessNote).toEqual({
      platforms: ['darwin'],
      title: 'detect.crowMacosMcpNoteTitle',
      body: 'detect.crowMacosMcpNoteBody',
    })
  })
})
