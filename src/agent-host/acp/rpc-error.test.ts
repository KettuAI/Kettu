// Unit and connection-level tests for ACP JSON-RPC error detail extraction and formatting.

import { agent, methods, RequestError } from '@agentclientprotocol/sdk/unstable'
import {
  agent as v2Agent,
  methods as v2Methods,
  RequestError as V2RequestError,
} from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { describe, expect, it } from 'vitest'
import { AgentRequestError, type ConnectionHooks } from '../connection'
import { AcpConnection, inProcessTransport } from './connection'
import {
  extractRpcErrorDetail,
  formatRpcErrorMessage,
  MAX_RPC_DETAIL_CHARS,
  MAX_RPC_MESSAGE_CHARS,
} from './rpc-error'
import { AcpV2Connection } from './v2/connection'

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
  throw new Error('expected request to fail with AgentRequestError')
}

describe('ACP JSON-RPC error formatting', () => {
  it('surfaces error.data.details instead of bare Internal error', () => {
    expect(
      formatRpcErrorMessage({
        message: 'Internal error',
        data: { details: 'MCP remote-docs initialize failed: fetch failed' },
      }),
    ).toBe('MCP remote-docs initialize failed: fetch failed')

    expect(
      formatRpcErrorMessage({
        message: 'Internal error',
      }),
    ).toBe('Internal error')
  })

  it('extracts string, nested object and array error.data structures safely', () => {
    expect(
      formatRpcErrorMessage({
        message: 'Internal error',
        data: 'connect ECONNREFUSED 127.0.0.1:4312',
      }),
    ).toBe('connect ECONNREFUSED 127.0.0.1:4312')

    expect(
      formatRpcErrorMessage({
        message: 'Internal error',
        data: { error: { message: 'upstream 502 Bad Gateway' } },
      }),
    ).toBe('upstream 502 Bad Gateway')

    expect(
      formatRpcErrorMessage({
        message: 'Internal error',
        data: { details: { cause: 'TLS handshake timeout' } },
      }),
    ).toBe('TLS handshake timeout')

    expect(
      formatRpcErrorMessage({
        message: 'Internal error',
        data: { details: ['MCP alpha failed', 'MCP alpha failed', 'MCP beta timed out'] },
      }),
    ).toBe('MCP alpha failed; MCP beta timed out')

    // 忽略仅包含无语义元数据或内部下划线机器码的 data，不拼出噪声。
    expect(
      formatRpcErrorMessage({
        message: 'Internal error',
        data: { code: 500, retryable: true, reason: 'removed_while_starting' },
      }),
    ).toBe('Internal error')

    // 循环引用对象安全终止，不抛栈溢出。
    const circular: Record<string, unknown> = {}
    circular.error = circular
    expect(extractRpcErrorDetail(circular)).toBeNull()
  })

  it('avoids duplicate concatenation for informative messages while appending distinct details', () => {
    expect(
      formatRpcErrorMessage({
        message: 'MCP docs initialize failed',
        data: { details: 'MCP docs initialize failed' },
      }),
    ).toBe('MCP docs initialize failed')

    expect(
      formatRpcErrorMessage({
        message: 'MCP docs initialize failed: fetch failed',
        data: { details: 'fetch failed' },
      }),
    ).toBe('MCP docs initialize failed: fetch failed')

    expect(
      formatRpcErrorMessage({
        message: 'MCP docs initialize failed',
        data: { details: 'MCP docs initialize failed: fetch failed' },
      }),
    ).toBe('MCP docs initialize failed: fetch failed')

    expect(
      formatRpcErrorMessage({
        message: 'Invalid params',
        data: 'mode unsupported',
      }),
    ).toBe('Invalid params: mode unsupported')

    expect(
      formatRpcErrorMessage({
        message: 'Session creation failed',
        data: { details: 'remote MCP endpoint unreachable' },
      }),
    ).toBe('Session creation failed: remote MCP endpoint unreachable')
  })

  it('strips stack traces and truncates overly long details cleanly', () => {
    const withStack = [
      'Error: MCP remote-api initialize failed: fetch failed',
      '    at Client.connect (/opt/agent/dist/mcp.js:142:17)',
      '    at async Session.open (/opt/agent/dist/session.js:88:9)',
    ].join('\n')
    expect(
      formatRpcErrorMessage({
        message: 'Internal error',
        data: { details: withStack },
      }),
    ).toBe('Error: MCP remote-api initialize failed: fetch failed')

    const pythonTraceback = [
      'Traceback (most recent call last):',
      '  File "/app/mcp.py", line 42, in init',
      'ConnectionRefusedError: [Errno 61] Connection refused',
    ].join('\n')
    expect(
      formatRpcErrorMessage({
        message: 'Internal error',
        data: { stderr: pythonTraceback },
      }),
    ).toBe('ConnectionRefusedError: [Errno 61] Connection refused')

    const huge = `MCP failure: ${'x'.repeat(1000)}`
    const truncated = formatRpcErrorMessage({
      message: 'Internal error',
      data: { details: huge },
    })
    expect(truncated.length).toBeLessThanOrEqual(MAX_RPC_DETAIL_CHARS)
    expect(truncated.endsWith('…')).toBe(true)

    const longCombined = formatRpcErrorMessage({
      message: `Session failed ${'a'.repeat(300)}`,
      data: { details: `Detail ${'b'.repeat(350)}` },
    })
    expect(longCombined.length).toBeLessThanOrEqual(MAX_RPC_MESSAGE_CHARS)
    expect(longCombined.endsWith('…')).toBe(true)
  })

  it('preserves error code and raw data while surfacing details in AcpConnection v1', async () => {
    const rawData = {
      details: 'MCP kettu-remote initialize failed: fetch failed',
      server: 'kettu-remote',
    }
    const app = agent({ name: 'rpc-error-v1' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => {
        throw RequestError.internalError(rawData)
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      ...hooks(),
      agentId: 'glm',
      name: 'GLM',
    })
    await connection.initialize('1.0.0')

    const error = await catchAgentError(() =>
      connection.newSession('/tmp/proj', { mcpServers: [] }),
    )
    expect(error.kind).toBe('agent_error')
    expect(error.code).toBe(-32603)
    expect(error.message).toBe('MCP kettu-remote initialize failed: fetch failed')
    expect(error.data).toEqual(rawData)
    connection.close()
  })

  it('preserves error code and raw data while surfacing details in AcpV2Connection', async () => {
    const rawData = { details: 'MCP linear initialize failed: ETIMEDOUT' }
    const app = v2Agent({ name: 'rpc-error-v2' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'rpc-error-v2', version: '1.0.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.new, () => {
        throw V2RequestError.internalError(rawData)
      })

    const connection = AcpV2Connection.connect(inProcessTransport(app), {
      ...hooks(),
      agentId: 'codex',
      name: 'Codex',
    })
    await connection.initialize('1.0.0')

    const error = await catchAgentError(() =>
      connection.newSession('/tmp/proj', { mcpServers: [] }),
    )
    expect(error.kind).toBe('agent_error')
    expect(error.code).toBe(-32603)
    expect(error.message).toBe('MCP linear initialize failed: ETIMEDOUT')
    expect(error.data).toEqual(rawData)
    connection.close()
  })
})
