import { spawn, type ChildProcess } from 'node:child_process'
import type { Platform } from '@shared/platform'
import { t } from '../i18n'
import { vendorSpawnSpec, type VendorSpawnFn } from './common'

/** 单次短连接 stderr 诊断缓存上限（字节），避免子进程刷屏占用内存。 */
const MAX_STDERR_BYTES = 4 * 1024

export interface StdioRpcErrorInfo {
  code?: number
  message?: string
}

export interface StdioRpcFallback {
  method: string
  params?: unknown
  /** 返回 true 时启用该回退项；默认在服务端不支持该方法时触发。 */
  when?: (error: StdioRpcErrorInfo) => boolean
}

export interface StdioRpcCall {
  method: string
  params?: unknown
  /** 服务端不支持该方法（-32601 / Method not found）时回退调用的兼容方法。 */
  fallbackOnMethodNotFound?: { method: string; params?: unknown }
  /** 按顺序尝试的兼容回退链；仅在对应 `when` 条件命中时依次尝试，避免静默吞掉致命错误。 */
  fallbacks?: StdioRpcFallback[]
  /** 设为 true 时，服务端返回 JSON-RPC 错误不会中断整批调用，结果槽位会记录失败信息。 */
  optional?: boolean
}

export type StdioRpcStepResult =
  { ok: true; result: unknown } | { ok: false; error: { code?: number; message: string } }

export interface StdioRpcBatchResult {
  results: StdioRpcStepResult[]
  stderr: string
}

export class StdioRpcError extends Error {
  readonly code?: number
  readonly stderr: string

  constructor(message: string, options?: { code?: number; stderr?: string }) {
    super(message)
    this.name = 'StdioRpcError'
    this.code = options?.code
    this.stderr = options?.stderr ?? ''
  }
}

const AUTH_ERROR_PATTERN =
  /\b(?:unauthenticated|unauthorized|not authenticated|invalid (?:connection )?token|auth(?:entication)? failed|forbidden)\b/i
const INVALID_PARAMS_PATTERN =
  /\binvalid params?\b|\bunknown field\b|\bunexpected (?:field|property|parameter)\b|\bmissing field\b|\bexpected one of\b|\badditional properties\b|\bunrecognized key\b/i

/** 判断 JSON-RPC 错误是否表示服务端未实现对应方法。 */
export function isMethodNotFoundError(error: StdioRpcErrorInfo): boolean {
  if (error.code === -32601) return true
  const message = error.message ?? ''
  return /\bmethod not found\b|unhandled method/i.test(message)
}

/** 判断 JSON-RPC 错误是否表示参数结构或字段校验不兼容（排除认证类致命错误）。 */
export function isInvalidParamsError(error: StdioRpcErrorInfo): boolean {
  const message = error.message ?? ''
  if (AUTH_ERROR_PATTERN.test(message)) return false
  if (error.code === -32602) return true
  return INVALID_PARAMS_PATTERN.test(message)
}

export interface StdioRpcRuntime {
  platform?: Platform
  spawn?: VendorSpawnFn
}

/** 在同一个短生命周期 Content-Length JSON-RPC 子进程上顺序执行多条请求并收集 stderr 诊断。 */
export async function requestBatchOverStdio(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  calls: StdioRpcCall[],
  timeoutMs = 20_000,
  runtime: StdioRpcRuntime = {},
): Promise<StdioRpcBatchResult> {
  const {
    file,
    args: spawnArgs,
    windowsVerbatimArguments,
  } = vendorSpawnSpec(command, args, runtime.platform)
  let child: ChildProcess
  try {
    child = (runtime.spawn ?? spawn)(file, spawnArgs, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments,
    })
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error))
  }
  const { stdin, stdout, stderr } = child
  if (!stdin || !stdout || !stderr) {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill()
      } catch {
        // Process already exited or failed to start.
      }
    }
    throw new StdioRpcError(t('usageRead.rpc.failed'))
  }
  // 忽略子进程提前退出后向 stdin 写入产生的 EPIPE，统一由 exit/error 路径处理。
  stdin.on('error', () => {})

  let buffer = Buffer.alloc(0)
  let stderrChunks: Buffer[] = []
  let stderrBytes = 0
  const readStderr = (): string => Buffer.concat(stderrChunks).toString('utf8').trim()

  stderr.on('data', (chunk: Buffer) => {
    if (stderrBytes >= MAX_STDERR_BYTES) return
    const slice =
      stderrBytes + chunk.byteLength > MAX_STDERR_BYTES
        ? chunk.subarray(0, MAX_STDERR_BYTES - stderrBytes)
        : chunk
    stderrChunks.push(slice)
    stderrBytes += slice.byteLength
  })

  const results: StdioRpcStepResult[] = []
  let next = 0
  let requestId = 0
  let currentCall: StdioRpcCall | null = null
  let activeFallbacks: StdioRpcFallback[] = []
  let fallbackIndex = 0
  let done = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const batch = new Promise<StdioRpcBatchResult>((resolve, reject) => {
    const fail = (error: Error): void => {
      if (done) return
      done = true
      reject(error)
    }

    const writeRequest = (method: string, params: unknown): void => {
      requestId += 1
      const body = Buffer.from(
        JSON.stringify({
          jsonrpc: '2.0',
          id: requestId,
          method,
          params: params ?? {},
        }),
      )
      stdin.write(`Content-Length: ${body.byteLength}\r\n\r\n`)
      stdin.write(body)
    }

    const sendNext = (): void => {
      if (next >= calls.length) {
        done = true
        resolve({ results, stderr: readStderr() })
        return
      }
      currentCall = calls[next++]!
      activeFallbacks = [
        ...(currentCall.fallbacks ?? []),
        ...(currentCall.fallbackOnMethodNotFound
          ? [{ ...currentCall.fallbackOnMethodNotFound, when: isMethodNotFoundError }]
          : []),
      ]
      fallbackIndex = 0
      writeRequest(currentCall.method, currentCall.params)
    }

    const parse = (): void => {
      while (true) {
        const boundary = buffer.indexOf('\r\n\r\n')
        if (boundary < 0) return
        const header = buffer.subarray(0, boundary).toString('ascii')
        const length = Number(/content-length:\s*(\d+)/i.exec(header)?.[1])
        if (!Number.isFinite(length) || length < 0)
          return fail(new StdioRpcError(t('usageRead.rpc.badFrame'), { stderr: readStderr() }))
        if (buffer.length < boundary + 4 + length) return
        const message = JSON.parse(
          buffer.subarray(boundary + 4, boundary + 4 + length).toString('utf8'),
        ) as {
          id?: number
          result?: unknown
          error?: { code?: number; message?: string }
        }
        buffer = buffer.subarray(boundary + 4 + length)
        if (message.id !== requestId) continue
        if (message.error) {
          let matchedFallback: StdioRpcFallback | null = null
          for (let i = fallbackIndex; i < activeFallbacks.length; i += 1) {
            const candidate = activeFallbacks[i]!
            const shouldFallback = candidate.when ?? isMethodNotFoundError
            if (shouldFallback(message.error)) {
              fallbackIndex = i + 1
              matchedFallback = candidate
              break
            }
          }
          if (matchedFallback) {
            writeRequest(matchedFallback.method, matchedFallback.params)
            continue
          }
          const messageText = message.error.message ?? t('usageRead.rpc.failed')
          if (currentCall?.optional) {
            results.push({
              ok: false,
              error: { code: message.error.code, message: messageText },
            })
            sendNext()
            continue
          }
          return fail(
            new StdioRpcError(messageText, { code: message.error.code, stderr: readStderr() }),
          )
        }
        results.push({ ok: true, result: message.result })
        sendNext()
      }
    }

    stdout.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      try {
        parse()
      } catch (error) {
        fail(
          error instanceof Error
            ? error
            : new StdioRpcError(String(error), { stderr: readStderr() }),
        )
      }
    })
    child.once('error', (error) => fail(error))
    child.once('exit', (code) => {
      if (!done)
        fail(
          new StdioRpcError(t('usageRead.rpc.exited', { code: String(code) }), {
            stderr: readStderr(),
          }),
        )
    })
    timer = setTimeout(
      () => fail(new StdioRpcError(t('usageRead.rpc.timedOut'), { stderr: readStderr() })),
      timeoutMs,
    )
    sendNext()
  })

  try {
    return await batch
  } finally {
    if (timer) clearTimeout(timer)
    stdin.end()
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill()
      } catch {
        // Process already exited or failed to start.
      }
    }
    stderrChunks = []
  }
}

/** 运行一组短生命周期 Content-Length JSON-RPC 请求并返回最后一条请求的响应结果。 */
export async function requestOverStdio(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  calls: StdioRpcCall[],
  timeoutMs = 20_000,
  runtime: StdioRpcRuntime = {},
): Promise<unknown> {
  const { results } = await requestBatchOverStdio(command, args, env, calls, timeoutMs, runtime)
  const last = results[results.length - 1]
  if (!last) return undefined
  if (!last.ok) throw new StdioRpcError(last.error.message, { code: last.error.code })
  return last.result
}
