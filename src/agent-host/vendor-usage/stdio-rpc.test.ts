import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isInvalidParamsError,
  isMethodNotFoundError,
  requestBatchOverStdio,
  requestOverStdio,
  StdioRpcError,
} from './stdio-rpc'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-stdio-rpc-test-'))
  tempDirs.push(dir)
  return dir
}

/** 写入基于 Content-Length JSON-RPC 的测试子进程，并可选记录收到的请求列表。 */
function writeMockRpcServer(dir: string, handlerSource: string): string {
  const scriptPath = path.join(dir, 'mock-rpc.mjs')
  const script = `
import { writeFileSync } from 'node:fs'

const logPath = process.env.MOCK_RPC_LOG_PATH
const received = []
function record(req) {
  received.push({ method: req.method, params: req.params })
  if (logPath) {
    writeFileSync(logPath, JSON.stringify(received))
  }
}

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8')
  process.stdout.write(\`Content-Length: \${body.byteLength}\\r\\n\\r\\n\`)
  process.stdout.write(body)
}

const handle = (${handlerSource})

let buf = Buffer.alloc(0)
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk])
  while (true) {
    const boundary = buf.indexOf('\\r\\n\\r\\n')
    if (boundary < 0) return
    const header = buf.subarray(0, boundary).toString('ascii')
    const len = Number(/content-length:\\s*(\\d+)/i.exec(header)?.[1])
    if (!Number.isFinite(len) || buf.length < boundary + 4 + len) return
    const raw = buf.subarray(boundary + 4, boundary + 4 + len).toString('utf8')
    buf = buf.subarray(boundary + 4 + len)
    const req = JSON.parse(raw)
    record(req)
    handle(req, send)
  }
})
`
  writeFileSync(scriptPath, script, 'utf8')
  return scriptPath
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('stdio-rpc 错误分类辅助函数', () => {
  it('准确识别 Method not found 错误', () => {
    expect(isMethodNotFoundError({ code: -32601, message: 'Method not found' })).toBe(true)
    expect(isMethodNotFoundError({ code: -32000, message: 'Unhandled method connect' })).toBe(true)
    expect(isMethodNotFoundError({ code: -32602, message: 'Invalid params' })).toBe(false)
  })

  it('准确识别参数校验错误并排除认证与内部错误', () => {
    expect(isInvalidParamsError({ code: -32602, message: 'Invalid params' })).toBe(true)
    expect(
      isInvalidParamsError({
        code: -32600,
        message:
          "Invalid connect request: unknown field 'name', expected one of 'editorName', 'editorVersion', 'extensionName', 'extensionVersion'",
      }),
    ).toBe(true)
    expect(isInvalidParamsError({ message: "missing field 'clientInfo'" })).toBe(true)

    // 认证与服务端内部错误不得误判为参数不兼容
    expect(isInvalidParamsError({ code: -32602, message: 'Invalid connection token' })).toBe(false)
    expect(isInvalidParamsError({ code: -32001, message: 'Unauthorized' })).toBe(false)
    expect(isInvalidParamsError({ code: -32000, message: 'Authentication failed' })).toBe(false)
    expect(isInvalidParamsError({ code: -32603, message: 'Internal error' })).toBe(false)
  })
})

describe('requestBatchOverStdio 回退链机制', () => {
  it('按 when 条件跳过不匹配回退项并依次执行匹配的回退链', async () => {
    const dir = makeTempDir()
    const logPath = path.join(dir, 'log.json')
    const server = writeMockRpcServer(
      dir,
      `(req, send) => {
        if (req.method === 'connect') {
          if (req.params?.mode === 'v2') {
            send({
              jsonrpc: '2.0',
              id: req.id,
              error: { code: -32602, message: "unknown field 'mode'" },
            })
          } else if (req.params?.mode === 'v1') {
            send({
              jsonrpc: '2.0',
              id: req.id,
              error: { code: -32602, message: 'Invalid params' },
            })
          } else {
            send({ jsonrpc: '2.0', id: req.id, result: { ok: true, used: 'empty' } })
          }
        } else if (req.method === 'status') {
          send({ jsonrpc: '2.0', id: req.id, result: { ready: true } })
        }
      }`,
    )

    const { results } = await requestBatchOverStdio(
      process.execPath,
      [server],
      { ...process.env, MOCK_RPC_LOG_PATH: logPath },
      [
        {
          method: 'connect',
          params: { mode: 'v2' },
          fallbacks: [
            { method: 'should_skip', params: {}, when: isMethodNotFoundError },
            { method: 'connect', params: { mode: 'v1' }, when: isInvalidParamsError },
            { method: 'connect', params: {}, when: isInvalidParamsError },
          ],
        },
        { method: 'status', params: {} },
      ],
    )

    expect(results).toEqual([
      { ok: true, result: { ok: true, used: 'empty' } },
      { ok: true, result: { ready: true } },
    ])
    expect(JSON.parse(readFileSync(logPath, 'utf8'))).toEqual([
      { method: 'connect', params: { mode: 'v2' } },
      { method: 'connect', params: { mode: 'v1' } },
      { method: 'connect', params: {} },
      { method: 'status', params: {} },
    ])
  })

  it('向后兼容 fallbackOnMethodNotFound 字段', async () => {
    const dir = makeTempDir()
    const server = writeMockRpcServer(
      dir,
      `(req, send) => {
        if (req.method === 'connect') {
          send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } })
        } else if (req.method === 'ping') {
          send({ jsonrpc: '2.0', id: req.id, result: { pong: true } })
        }
      }`,
    )

    const reply = await requestOverStdio(process.execPath, [server], process.env, [
      {
        method: 'connect',
        params: {},
        fallbackOnMethodNotFound: { method: 'ping', params: {} },
      },
    ])
    expect(reply).toEqual({ pong: true })
  })

  it('遇到未匹配条件的致命错误时不触发回退，直接抛出 StdioRpcError 并保留 code 与 stderr', async () => {
    const dir = makeTempDir()
    const logPath = path.join(dir, 'log.json')
    const server = writeMockRpcServer(
      dir,
      `(req, send) => {
        process.stderr.write('token rejected\\n')
        send({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32001, message: 'Invalid connection token' },
        })
      }`,
    )

    let caught: unknown = null
    try {
      await requestBatchOverStdio(
        process.execPath,
        [server],
        { ...process.env, MOCK_RPC_LOG_PATH: logPath },
        [
          {
            method: 'connect',
            params: { clientInfo: { editorName: 'Kettu' } },
            fallbacks: [
              { method: 'connect', params: {}, when: isInvalidParamsError },
              {
                method: 'ping',
                params: {},
                when: (error) => isMethodNotFoundError(error) || isInvalidParamsError(error),
              },
            ],
          },
        ],
      )
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(StdioRpcError)
    expect((caught as StdioRpcError).message).toBe('Invalid connection token')
    expect((caught as StdioRpcError).code).toBe(-32001)
    expect((caught as StdioRpcError).stderr).toContain('token rejected')
    // 确认没有发起任何多余的回退请求
    expect(JSON.parse(readFileSync(logPath, 'utf8'))).toEqual([
      { method: 'connect', params: { clientInfo: { editorName: 'Kettu' } } },
    ])
  })
})
