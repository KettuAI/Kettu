import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildCopilotConnectParams,
  copilotRpcArgs,
  parseCopilotAuth,
  parseCopilotQuota,
  readCopilotQuota,
  readCopilotStatus,
  sanitizeCopilotStderr,
} from './copilot'
import { StdioRpcError } from './stdio-rpc'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-copilot-test-'))
  tempDirs.push(dir)
  return dir
}

/** 写入一个基于 Content-Length JSON-RPC 的模拟 Copilot CLI 脚本，便于验证真实 stdio 通信。 */
function writeMockCopilotCli(dir: string, handlerSource: string): string {
  const scriptPath = path.join(dir, 'mock-copilot.mjs')
  const script = `
import { writeFileSync } from 'node:fs'

const argsPath = process.env.MOCK_ARGS_PATH
if (argsPath) {
  writeFileSync(argsPath, JSON.stringify(process.argv.slice(2)))
}
const requestsPath = process.env.MOCK_REQUESTS_PATH
const recordedRequests = []
function recordRequest(req) {
  recordedRequests.push({ method: req.method, params: req.params })
  if (requestsPath) {
    writeFileSync(requestsPath, JSON.stringify(recordedRequests))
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
    recordRequest(req)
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

describe('copilotRpcArgs', () => {
  it('移除 --acp 并按序补齐 --headless --no-auto-update --stdio 且不重复', () => {
    expect(copilotRpcArgs(['/path/npm-loader.js', '--acp'])).toEqual([
      '/path/npm-loader.js',
      '--headless',
      '--no-auto-update',
      '--stdio',
    ])
    expect(copilotRpcArgs(['--stdio', '--headless'])).toEqual([
      '--stdio',
      '--headless',
      '--no-auto-update',
    ])
  })
})

describe('buildCopilotConnectParams', () => {
  it('生成符合新版 Copilot CLI 协议的 editorName / editorVersion 参数', () => {
    expect(buildCopilotConnectParams('0.1.55')).toEqual({
      clientInfo: { editorName: 'Kettu', editorVersion: '0.1.55' },
      supportedTaskKinds: ['agent'],
    })
  })

  it('未传入版本号时省略 editorVersion，不注入假版本号或旧版 name 字段', () => {
    const params = buildCopilotConnectParams()
    expect(params).toEqual({
      clientInfo: { editorName: 'Kettu' },
      supportedTaskKinds: ['agent'],
    })
    expect(params.clientInfo).not.toHaveProperty('name')
    expect(params.clientInfo).not.toHaveProperty('version')
  })
})

describe('parseCopilotAuth', () => {
  it('解析订阅套餐与用户名并剥离凭据字段', () => {
    const parsed = parseCopilotAuth({
      authInfo: {
        type: 'user',
        host: 'https://github.com',
        login: 'octocat',
        token: 'gho_secret_must_never_leak',
        copilotUser: {
          login: 'octocat',
          copilot_plan: 'individual',
        },
      },
    })
    expect(parsed).toEqual({
      account: { kind: 'account', label: 'Copilot Pro · @octocat', email: null },
      signedOut: false,
      copilotUser: { login: 'octocat', copilot_plan: 'individual' },
    })
    expect(JSON.stringify(parsed)).not.toContain('gho_secret_must_never_leak')
  })

  it('无 copilotUser 套餐名时按登录来源映射为 external 登录方式', () => {
    expect(
      parseCopilotAuth({
        authInfo: { type: 'gh-cli', host: 'https://github.com', login: 'devuser', token: 'gho_x' },
      })?.account,
    ).toEqual({ kind: 'external', label: 'GitHub CLI · @devuser', email: null })

    expect(
      parseCopilotAuth({
        authInfo: {
          type: 'env',
          host: 'https://github.com',
          envVar: 'COPILOT_GITHUB_TOKEN',
          token: 'ghp_x',
        },
      })?.account,
    ).toEqual({ kind: 'external', label: 'COPILOT_GITHUB_TOKEN', email: null })

    expect(
      parseCopilotAuth({
        authInfo: { type: 'user', host: 'https://github.com', login: 'alice@example.com' },
      })?.account,
    ).toEqual({ kind: 'external', label: 'GitHub', email: 'alice@example.com' })
  })

  it('识别 BYOM api-key、各档位套餐以及未登录态', () => {
    expect(
      parseCopilotAuth({
        authInfo: { type: 'api-key', apiKey: 'sk-secret', host: 'https://api.example.com' },
      })?.account,
    ).toEqual({ kind: 'api_key', label: 'API key', email: null })

    expect(
      parseCopilotAuth({
        authInfo: {
          type: 'user',
          login: 'boss',
          copilotUser: { access_type_sku: 'copilot_for_business_seat_quota' },
        },
      })?.account,
    ).toEqual({ kind: 'account', label: 'Copilot Business · @boss', email: null })

    expect(parseCopilotAuth({ authInfo: null, authErrors: ['Not signed in'] })).toEqual({
      account: null,
      signedOut: true,
      copilotUser: null,
    })
    expect(parseCopilotAuth({})).toEqual({
      account: null,
      signedOut: true,
      copilotUser: null,
    })
  })
})

describe('parseCopilotQuota', () => {
  it('解析 Copilot SDK account.getQuota 的 camelCase 快照与重置时间', () => {
    const resetIso = '2026-12-31T00:00:00Z'
    const result = parseCopilotQuota(
      {
        quotaSnapshots: {
          premium_interactions: {
            isUnlimitedEntitlement: false,
            entitlementRequests: 300,
            usedRequests: 45,
            usageAllowedWithExhaustedQuota: true,
            remainingPercentage: 85,
            overage: 0,
            overageAllowedWithExhaustedQuota: true,
            resetDate: resetIso,
          },
        },
      },
      1000,
    )
    expect(result).toEqual({
      limits: [
        {
          window: 'monthly',
          label: 'Monthly',
          usedPercent: 15,
          resetsAt: Date.parse(resetIso),
          state: 'ok',
          observedAt: 1000,
          amount: { used: 45, total: 300, unit: 'requests' },
        },
      ],
      balances: [],
    })
  })

  it('将无限额度快照规整为空 limits 而非报错', () => {
    expect(
      parseCopilotQuota(
        {
          quotaSnapshots: {
            premium_interactions: {
              isUnlimitedEntitlement: true,
              entitlementRequests: -1,
              usedRequests: 12,
              usageAllowedWithExhaustedQuota: true,
              remainingPercentage: 100,
              overage: 0,
              overageAllowedWithExhaustedQuota: false,
            },
          },
        },
        1000,
      ),
    ).toEqual({ limits: [], balances: [] })
  })
})

describe('readCopilotStatus', () => {
  it('使用新版 connect clientInfo schema 与 --headless --no-auto-update --stdio 在单次连接内同时读取账号与 camelCase 配额', async () => {
    const dir = makeTempDir()
    const argsPath = path.join(dir, 'args.json')
    const requestsPath = path.join(dir, 'requests.json')
    const cli = writeMockCopilotCli(
      dir,
      `(req, send) => {
        if (req.method === 'connect') {
          const allowed = new Set(['editorName', 'editorVersion', 'extensionName', 'extensionVersion'])
          const info = req.params?.clientInfo
          if (info && typeof info === 'object') {
            for (const key of Object.keys(info)) {
              if (!allowed.has(key)) {
                send({
                  jsonrpc: '2.0',
                  id: req.id,
                  error: {
                    code: -32602,
                    message: \`Invalid connect request: unknown field '\${key}', expected one of 'editorName', 'editorVersion', 'extensionName', 'extensionVersion'\`,
                  },
                })
                return
              }
            }
          }
          send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 3 } })
        } else if (req.method === 'account.getCurrentAuth') {
          send({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              authInfo: {
                type: 'user',
                host: 'https://github.com',
                login: 'octocat',
                copilotUser: { login: 'octocat', copilot_plan: 'pro_plus' },
              },
            },
          })
        } else if (req.method === 'account.getQuota') {
          send({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              quotaSnapshots: {
                premium_interactions: {
                  isUnlimitedEntitlement: false,
                  entitlementRequests: 1500,
                  usedRequests: 300,
                  remainingPercentage: 80,
                  resetDate: '2027-01-01T00:00:00Z',
                },
              },
            },
          })
        }
      }`,
    )

    const status = await readCopilotStatus(
      process.execPath,
      [cli, '--acp'],
      { ...process.env, MOCK_ARGS_PATH: argsPath, MOCK_REQUESTS_PATH: requestsPath },
      5000,
      { appVersion: '0.1.55' },
    )

    expect(JSON.parse(readFileSync(argsPath, 'utf8'))).toEqual([
      '--headless',
      '--no-auto-update',
      '--stdio',
    ])
    expect(JSON.parse(readFileSync(requestsPath, 'utf8'))).toEqual([
      {
        method: 'connect',
        params: {
          clientInfo: { editorName: 'Kettu', editorVersion: '0.1.55' },
          supportedTaskKinds: ['agent'],
        },
      },
      { method: 'account.getCurrentAuth', params: {} },
      { method: 'account.getQuota', params: {} },
    ])
    expect(status.signedOut).toBe(false)
    expect(status.quotaError).toBeNull()
    expect(status.account).toEqual({
      kind: 'account',
      label: 'Copilot Pro+ · @octocat',
      email: null,
    })
    expect(status.usage?.limits[0]).toMatchObject({
      window: 'monthly',
      usedPercent: 20,
      resetsAt: Date.parse('2027-01-01T00:00:00Z'),
      amount: { used: 300, total: 1500, unit: 'requests' },
    })
  })

  it('旧版 CLI 拒绝 editorName 仅接受旧版 clientInfo.name/version 时自动回退并成功读取', async () => {
    const dir = makeTempDir()
    const requestsPath = path.join(dir, 'requests.json')
    const cli = writeMockCopilotCli(
      dir,
      `(req, send) => {
        if (req.method === 'connect') {
          const info = req.params?.clientInfo
          if (info && 'editorName' in info) {
            send({
              jsonrpc: '2.0',
              id: req.id,
              error: {
                code: -32602,
                message: "Invalid connect request: unknown field 'editorName', expected one of 'name', 'version'",
              },
            })
            return
          }
          if (info && info.name === 'Kettu') {
            send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 3 } })
            return
          }
          send({ jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Invalid params' } })
        } else if (req.method === 'account.getCurrentAuth') {
          send({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              authInfo: {
                type: 'user',
                host: 'https://github.com',
                login: 'octocat',
                copilotUser: { login: 'octocat', copilot_plan: 'individual' },
              },
            },
          })
        } else if (req.method === 'account.getQuota') {
          send({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              quotaSnapshots: {
                premium_interactions: {
                  isUnlimitedEntitlement: false,
                  entitlementRequests: 300,
                  usedRequests: 30,
                  remainingPercentage: 90,
                },
              },
            },
          })
        }
      }`,
    )

    const status = await readCopilotStatus(
      process.execPath,
      [cli],
      { ...process.env, MOCK_REQUESTS_PATH: requestsPath },
      100,
      { appVersion: '0.1.55' },
    )

    expect(JSON.parse(readFileSync(requestsPath, 'utf8'))).toEqual([
      {
        method: 'connect',
        params: {
          clientInfo: { editorName: 'Kettu', editorVersion: '0.1.55' },
          supportedTaskKinds: ['agent'],
        },
      },
      {
        method: 'connect',
        params: {
          clientInfo: { name: 'Kettu', version: '0.1.55' },
          supportedTaskKinds: ['agent'],
        },
      },
      { method: 'account.getCurrentAuth', params: {} },
      { method: 'account.getQuota', params: {} },
    ])
    expect(status.account).toEqual({
      kind: 'account',
      label: 'Copilot Pro · @octocat',
      email: null,
    })
    expect(status.usage?.limits[0].amount).toEqual({ used: 30, total: 300, unit: 'requests' })
  })

  it('connect 拒绝所有带字段 schema 但接受空对象时回退到空参 connect', async () => {
    const dir = makeTempDir()
    const requestsPath = path.join(dir, 'requests.json')
    const cli = writeMockCopilotCli(
      dir,
      `(req, send) => {
        if (req.method === 'connect') {
          if (req.params && Object.keys(req.params).length > 0) {
            send({
              jsonrpc: '2.0',
              id: req.id,
              error: { code: -32602, message: "Invalid connect request: unknown field 'supportedTaskKinds'" },
            })
            return
          }
          send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 3 } })
        } else if (req.method === 'account.getCurrentAuth') {
          send({ jsonrpc: '2.0', id: req.id, result: { authInfo: { type: 'user', login: 'octocat' } } })
        } else if (req.method === 'account.getQuota') {
          send({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              quotaSnapshots: {
                premium_interactions: { entitlementRequests: 300, usedRequests: 15, remainingPercentage: 95 },
              },
            },
          })
        }
      }`,
    )

    const status = await readCopilotStatus(
      process.execPath,
      [cli],
      { ...process.env, MOCK_REQUESTS_PATH: requestsPath },
      100,
    )

    expect(
      (JSON.parse(readFileSync(requestsPath, 'utf8')) as Array<{ method: string }>).map(
        (item) => item.method,
      ),
    ).toEqual(['connect', 'connect', 'connect', 'account.getCurrentAuth', 'account.getQuota'])
    expect(status.usage?.limits[0].amount).toEqual({ used: 15, total: 300, unit: 'requests' })
  })

  it('connect 全部参数变体均校验失败时最终回退 ping 并继续读取配额', async () => {
    const dir = makeTempDir()
    const requestsPath = path.join(dir, 'requests.json')
    const cli = writeMockCopilotCli(
      dir,
      `(req, send) => {
        if (req.method === 'connect') {
          send({
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32602, message: 'Invalid params' },
          })
        } else if (req.method === 'ping') {
          send({ jsonrpc: '2.0', id: req.id, result: { message: 'pong', protocolVersion: 2 } })
        } else if (req.method === 'account.getCurrentAuth') {
          send({ jsonrpc: '2.0', id: req.id, result: { authInfo: { type: 'user', login: 'octocat' } } })
        } else if (req.method === 'account.getQuota') {
          send({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              quotaSnapshots: {
                premium_interactions: { entitlementRequests: 300, usedRequests: 90, remainingPercentage: 70 },
              },
            },
          })
        }
      }`,
    )

    const status = await readCopilotStatus(
      process.execPath,
      [cli],
      { ...process.env, MOCK_REQUESTS_PATH: requestsPath },
      42,
    )

    expect(
      (JSON.parse(readFileSync(requestsPath, 'utf8')) as Array<{ method: string }>).map(
        (item) => item.method,
      ),
    ).toEqual([
      'connect',
      'connect',
      'connect',
      'ping',
      'account.getCurrentAuth',
      'account.getQuota',
    ])
    expect(status.account).toEqual({ kind: 'external', label: 'GitHub · @octocat', email: null })
    expect(status.usage?.limits[0].amount).toEqual({ used: 90, total: 300, unit: 'requests' })
  })

  it('connect 返回 Method not found 时直接回退 ping（不重复尝试其他 connect 参数）并继续读取账号和配额', async () => {
    const dir = makeTempDir()
    const requestsPath = path.join(dir, 'requests.json')
    const cli = writeMockCopilotCli(
      dir,
      `(req, send) => {
        if (req.method === 'connect') {
          send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Unhandled method connect' } })
        } else if (req.method === 'ping') {
          send({ jsonrpc: '2.0', id: req.id, result: { message: 'pong', protocolVersion: 2 } })
        } else if (req.method === 'account.getCurrentAuth') {
          send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } })
        } else if (req.method === 'account.getQuota') {
          send({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              quota_snapshots: {
                premium_interactions: { entitlement: 300, quota_remaining: 240 },
              },
            },
          })
        }
      }`,
    )

    const usage = await readCopilotQuota(
      process.execPath,
      [cli],
      { ...process.env, MOCK_REQUESTS_PATH: requestsPath },
      42,
    )
    expect(
      (JSON.parse(readFileSync(requestsPath, 'utf8')) as Array<{ method: string }>).map(
        (item) => item.method,
      ),
    ).toEqual(['connect', 'ping', 'account.getCurrentAuth', 'account.getQuota'])
    expect(usage?.limits[0].amount).toEqual({ used: 60, total: 300, unit: 'requests' })
  })

  it('connect 返回认证或服务端内部错误时不回退也不吞错，直接抛出 StdioRpcError', async () => {
    const dir = makeTempDir()
    const requestsPath = path.join(dir, 'requests.json')
    const cli = writeMockCopilotCli(
      dir,
      `(req, send) => {
        if (req.method === 'connect') {
          process.stderr.write('unauthorized handshake\\n')
          send({
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32001, message: 'Invalid connection token' },
          })
        }
      }`,
    )

    let caught: unknown = null
    try {
      await readCopilotStatus(
        process.execPath,
        [cli],
        { ...process.env, MOCK_REQUESTS_PATH: requestsPath },
        100,
      )
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(StdioRpcError)
    expect((caught as StdioRpcError).code).toBe(-32001)
    expect((caught as StdioRpcError).message).toBe('Invalid connection token')
    expect((caught as StdioRpcError).stderr).toContain('unauthorized handshake')
    expect(
      (JSON.parse(readFileSync(requestsPath, 'utf8')) as Array<{ method: string }>).map(
        (item) => item.method,
      ),
    ).toEqual(['connect'])
  })

  it('配额查询失败时保留已读取的账号信息并透传 quotaError', async () => {
    const dir = makeTempDir()
    const cli = writeMockCopilotCli(
      dir,
      `(req, send) => {
        if (req.method === 'connect') {
          send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 3 } })
        } else if (req.method === 'account.getCurrentAuth') {
          send({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              authInfo: { type: 'user', host: 'https://github.com', login: 'octocat' },
            },
          })
        } else if (req.method === 'account.getQuota') {
          send({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'quota endpoint 503' } })
        }
      }`,
    )

    const status = await readCopilotStatus(process.execPath, [cli], process.env, 100)
    expect(status.account).toEqual({ kind: 'external', label: 'GitHub · @octocat', email: null })
    expect(status.usage).toBeNull()
    expect(status.quotaError).toBe('quota endpoint 503')
    expect(status.signedOut).toBe(false)
  })

  it('超时时在 StdioRpcError 中保留 stderr 诊断信息', async () => {
    const dir = makeTempDir()
    const cli = path.join(dir, 'hanging-copilot.mjs')
    writeFileSync(
      cli,
      `process.stderr.write('missing headless flag\\n'); setInterval(() => {}, 10000);`,
      'utf8',
    )

    let caught: unknown = null
    try {
      await readCopilotStatus(process.execPath, [cli], process.env, 100, 150)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(StdioRpcError)
    expect((caught as StdioRpcError).stderr).toContain('missing headless flag')
  })

  it('sanitizeCopilotStderr 会脱敏凭据并压成单行截断', () => {
    const raw = 'auth failed\nBearer secret_tok gho_abc123456 github_pat_xyz987\n' + 'x'.repeat(400)
    const clean = sanitizeCopilotStderr(raw)
    expect(clean).not.toContain('secret_tok')
    expect(clean).not.toContain('gho_abc123456')
    expect(clean).not.toContain('github_pat_xyz987')
    expect(clean).not.toContain('\n')
    expect(clean.length).toBeLessThanOrEqual(301)
  })
})
