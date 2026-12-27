import { spawn, type ChildProcess } from 'node:child_process'
import type { Platform } from '@shared/platform'
import { t } from '../i18n'
import { vendorSpawnSpec, type VendorSpawnFn } from './common'

/** Maximum diagnostic stderr bytes retained per short-lived RPC child. */
const MAX_STDERR_BYTES = 4 * 1024
/** Maximum buffered stdout bytes allowed before failing and terminating the child. */
export const MAX_STDIO_RPC_BUFFER_BYTES = 16 * 1024 * 1024
/** Maximum bytes searched for a `\r\n\r\n` frame header boundary before failing. */
export const MAX_STDIO_RPC_HEADER_BYTES = 64 * 1024
/** Maximum allowed `Content-Length` payload bytes in a single JSON-RPC frame. */
export const MAX_STDIO_RPC_CONTENT_LENGTH = 8 * 1024 * 1024
const HEADER_DELIM = Buffer.from('\r\n\r\n', 'ascii')
const EMPTY_BUFFER = Buffer.alloc(0)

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
  maxBufferBytes?: number
  maxHeaderBytes?: number
  maxContentLength?: number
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

  const maxBufferBytes =
    runtime.maxBufferBytes !== undefined && Number.isFinite(runtime.maxBufferBytes)
      ? Math.max(0, Math.floor(runtime.maxBufferBytes))
      : MAX_STDIO_RPC_BUFFER_BYTES
  const maxHeaderBytes =
    runtime.maxHeaderBytes !== undefined && Number.isFinite(runtime.maxHeaderBytes)
      ? Math.max(0, Math.floor(runtime.maxHeaderBytes))
      : MAX_STDIO_RPC_HEADER_BYTES
  const maxContentLength =
    runtime.maxContentLength !== undefined && Number.isFinite(runtime.maxContentLength)
      ? Math.max(0, Math.floor(runtime.maxContentLength))
      : MAX_STDIO_RPC_CONTENT_LENGTH

  let chunks: Buffer[] = []
  let headIndex = 0
  let headOffset = 0
  let bufferedBytes = 0
  let pendingBodyLength: number | null = null
  let headerScanned = 0
  let headerTail: Buffer = EMPTY_BUFFER
  let scanIdx = 0
  let scanOff = 0

  let stderrChunks: Buffer[] = []
  let stderrBytes = 0
  const readStderr = (): string => Buffer.concat(stderrChunks, stderrBytes).toString('utf8').trim()

  const onStderrData = (chunk: Buffer): void => {
    if (stderrBytes >= MAX_STDERR_BYTES) return
    const slice =
      stderrBytes + chunk.byteLength > MAX_STDERR_BYTES
        ? chunk.subarray(0, MAX_STDERR_BYTES - stderrBytes)
        : chunk
    stderrChunks.push(slice)
    stderrBytes += slice.byteLength
  }
  stderr.on('data', onStderrData)

  const compactChunks = (): void => {
    if (headIndex === chunks.length) {
      chunks = []
      headIndex = 0
      headOffset = 0
    } else if (headIndex >= 64) {
      chunks = chunks.slice(headIndex)
      headIndex = 0
    }
  }

  const resetHeaderScan = (): void => {
    headerScanned = 0
    headerTail = EMPTY_BUFFER
    scanIdx = headIndex
    scanOff = headOffset
  }

  const consume = (length: number): Buffer => {
    if (length === 0) return EMPTY_BUFFER
    const first = chunks[headIndex]!
    const avail = first.byteLength - headOffset
    if (avail >= length) {
      const slice = first.subarray(headOffset, headOffset + length)
      headOffset += length
      bufferedBytes -= length
      if (headOffset === first.byteLength) {
        chunks[headIndex] = EMPTY_BUFFER
        headIndex += 1
        headOffset = 0
        compactChunks()
      }
      return slice
    }
    const parts: Buffer[] = []
    let remaining = length
    while (remaining > 0) {
      const cur = chunks[headIndex]!
      const curAvail = cur.byteLength - headOffset
      if (curAvail <= remaining) {
        parts.push(headOffset === 0 ? cur : cur.subarray(headOffset))
        remaining -= curAvail
        chunks[headIndex] = EMPTY_BUFFER
        headIndex += 1
        headOffset = 0
      } else {
        parts.push(cur.subarray(headOffset, headOffset + remaining))
        headOffset += remaining
        remaining = 0
      }
    }
    bufferedBytes -= length
    compactChunks()
    return Buffer.concat(parts, length)
  }

  const discard = (length: number): void => {
    let remaining = length
    while (remaining > 0) {
      const cur = chunks[headIndex]!
      const curAvail = cur.byteLength - headOffset
      if (curAvail <= remaining) {
        remaining -= curAvail
        chunks[headIndex] = EMPTY_BUFFER
        headIndex += 1
        headOffset = 0
      } else {
        headOffset += remaining
        remaining = 0
      }
    }
    bufferedBytes -= length
    compactChunks()
  }

  /**
   * Scans unread chunks incrementally for `\r\n\r\n` within `maxHeaderBytes` bytes.
   * Returns header byte length, `-1` if more bytes are needed, or `-2` if the header window overflowed.
   */
  const findHeaderBoundary = (): number => {
    while (scanIdx < chunks.length) {
      const cur = chunks[scanIdx]!
      const slice = scanOff === 0 ? cur : cur.subarray(scanOff)
      if (slice.byteLength === 0) {
        scanIdx += 1
        scanOff = 0
        continue
      }
      if (headerTail.byteLength > 0) {
        const headLen = Math.min(slice.byteLength, 3)
        const bridge = Buffer.concat(
          [headerTail, slice.subarray(0, headLen)],
          headerTail.byteLength + headLen,
        )
        const hit = bridge.indexOf(HEADER_DELIM)
        if (hit >= 0) {
          const boundary = headerScanned - headerTail.byteLength + hit
          return boundary > maxHeaderBytes ? -2 : boundary
        }
      }
      const remainingBudget = maxHeaderBytes + HEADER_DELIM.byteLength - headerScanned
      if (remainingBudget <= 0) return -2
      const searchSlice =
        slice.byteLength > remainingBudget ? slice.subarray(0, remainingBudget) : slice
      const inSlice = searchSlice.indexOf(HEADER_DELIM)
      if (inSlice >= 0) {
        const boundary = headerScanned + inSlice
        return boundary > maxHeaderBytes ? -2 : boundary
      }
      if (
        slice.byteLength >= remainingBudget &&
        headerScanned + remainingBudget >= maxHeaderBytes + HEADER_DELIM.byteLength
      ) {
        return -2
      }
      headerScanned += slice.byteLength
      if (slice.byteLength >= 3) {
        headerTail = Buffer.from(slice.subarray(slice.byteLength - 3))
      } else {
        const combined = Buffer.concat(
          [headerTail, slice],
          headerTail.byteLength + slice.byteLength,
        )
        headerTail =
          combined.byteLength > 3
            ? Buffer.from(combined.subarray(combined.byteLength - 3))
            : combined
      }
      scanIdx += 1
      scanOff = 0
    }
    return -1
  }

  const results: StdioRpcStepResult[] = []
  let next = 0
  let requestId = 0
  let currentCall: StdioRpcCall | null = null
  let activeFallbacks: StdioRpcFallback[] = []
  let fallbackIndex = 0
  let done = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let onStdoutData: ((chunk: Buffer) => void) | null = null

  const terminateChild = (): void => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (onStdoutData) {
      stdout.off('data', onStdoutData)
      onStdoutData = null
    }
    stderr.off('data', onStderrData)
    chunks = []
    headIndex = 0
    headOffset = 0
    bufferedBytes = 0
    pendingBodyLength = null
    headerScanned = 0
    headerTail = EMPTY_BUFFER
    scanIdx = 0
    scanOff = 0
    if (!stdin.writableEnded) stdin.end()
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill()
      } catch {
        // Process already exited or failed to start.
      }
    }
  }

  const batch = new Promise<StdioRpcBatchResult>((resolve, reject) => {
    const fail = (error: Error): void => {
      if (done) return
      done = true
      terminateChild()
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
        const capturedStderr = readStderr()
        terminateChild()
        resolve({ results, stderr: capturedStderr })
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
      while (!done) {
        if (pendingBodyLength === null) {
          const boundary = findHeaderBoundary()
          if (boundary === -1) return
          if (boundary === -2) {
            return fail(new StdioRpcError(t('usageRead.rpc.badFrame'), { stderr: readStderr() }))
          }
          const header = consume(boundary).toString('ascii')
          discard(HEADER_DELIM.byteLength)
          const rawLength = /content-length:\s*(\d+)/i.exec(header)?.[1]
          const length = rawLength !== undefined ? Number(rawLength) : Number.NaN
          if (
            !Number.isSafeInteger(length) ||
            length < 0 ||
            length > maxContentLength ||
            length > maxBufferBytes
          ) {
            return fail(new StdioRpcError(t('usageRead.rpc.badFrame'), { stderr: readStderr() }))
          }
          pendingBodyLength = length
        }
        if (bufferedBytes < pendingBodyLength) return
        const body = consume(pendingBodyLength)
        pendingBodyLength = null
        resetHeaderScan()
        const message = JSON.parse(body.toString('utf8')) as {
          id?: number
          result?: unknown
          error?: { code?: number; message?: string }
        }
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

    onStdoutData = (chunk: Buffer): void => {
      if (done || chunk.byteLength === 0) return
      if (bufferedBytes + chunk.byteLength > maxBufferBytes) {
        fail(new StdioRpcError(t('usageRead.rpc.badFrame'), { stderr: readStderr() }))
        return
      }
      chunks.push(chunk)
      bufferedBytes += chunk.byteLength
      try {
        parse()
      } catch (error) {
        fail(
          error instanceof Error
            ? error
            : new StdioRpcError(String(error), { stderr: readStderr() }),
        )
      }
    }
    stdout.on('data', onStdoutData)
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
    terminateChild()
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
