import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import type { Platform } from '@shared/platform'
import { t } from '../i18n'
import { loopbackFetch } from '../network'
import { processControl } from '../process-tree'
import {
  amountLimit,
  balance,
  number,
  object,
  time,
  vendorSpawnSpec,
  type VendorSpawnFn,
  type VendorUsage,
} from './common'

export function parseKiloProfile(value: unknown): VendorUsage | null {
  const body = object(value)
  const profile = object(body?.profile) ?? body
  if (!profile) return null
  const balanceInfo = object(body?.balance)
  const credits = number(balanceInfo?.balance ?? profile.credits ?? profile.credit_balance)
  const pass = object(body?.kiloPass ?? profile.kilo_pass ?? profile.kiloPass)
  if (credits === null && !pass) return null
  const balances = credits === null ? [] : [balance('Prepaid balance', credits, 'USD')]
  const total = number(pass?.currentPeriodBaseCreditsUsd)
  const bonus = number(pass?.currentPeriodBonusCreditsUsd) ?? 0
  const used = number(pass?.currentPeriodUsageUsd)
  const limits =
    total !== null && used !== null
      ? [
          amountLimit(
            'monthly',
            'Kilo Pass',
            used,
            total + bonus,
            'USD',
            Date.now(),
            time(pass?.nextBillingAt),
          ),
        ]
      : []
  return { limits, balances }
}

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error(t('usageRead.kilo.noPort'))
  const { port } = address
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  )
  return port
}

/** A final answer, unlike a failed connection while the server is still starting. */
export class KiloProfileRefused extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export interface ReadKiloProfileOptions {
  platform?: Platform
  spawn?: VendorSpawnFn
  /** Picks the port the server is told to listen on; tests pass one already listening. */
  pickPort?: () => Promise<number>
}

export async function readKiloProfile(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  options: ReadKiloProfileOptions = {},
): Promise<VendorUsage | null> {
  const port = await (options.pickPort ?? freePort)()
  const {
    file,
    args: spawnArgs,
    windowsVerbatimArguments,
  } = vendorSpawnSpec(
    command,
    [
      ...args.filter((arg) => arg !== 'acp'),
      'serve',
      '--hostname',
      '127.0.0.1',
      '--port',
      String(port),
    ],
    options.platform,
  )
  let server: ChildProcess
  try {
    server = (options.spawn ?? spawn)(file, spawnArgs, {
      env,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments,
    })
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error))
  }
  let spawnError: Error | null = null
  let exited = false
  const stop = new AbortController()
  const onError = (error: Error): void => {
    if (!spawnError) spawnError = error
    stop.abort()
  }
  const onExit = (): void => {
    exited = true
    stop.abort()
  }
  // Attach synchronously after spawn so ENOENT/EACCES never emits an unhandled error event.
  server.on('error', onError)
  server.once('exit', onExit)

  const checkServer = (): void => {
    if (spawnError) throw spawnError
    if (exited || server.exitCode !== null || server.signalCode !== null) {
      throw new Error(t('usageRead.kilo.exited'))
    }
  }

  try {
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      checkServer()
      try {
        const remaining = Math.max(1, deadline - Date.now())
        const response = await loopbackFetch(`http://127.0.0.1:${port}/kilo/profile`, {
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(Math.min(1000, remaining))]),
        })
        if (!response.ok) {
          throw new KiloProfileRefused(
            t('usageRead.kilo.refused', { status: response.status }),
            response.status,
          )
        }
        let body: unknown
        try {
          body = await response.json()
        } catch {
          return null
        }
        return parseKiloProfile(body)
      } catch (error) {
        if (error instanceof KiloProfileRefused) throw error
        checkServer()
        await sleep(Math.min(200, deadline - Date.now()), stop.signal)
      }
    }
    checkServer()
    throw new Error(t('usageRead.kilo.timedOut'))
  } finally {
    stop.abort()
    server.off('exit', onExit)
    if (server.pid !== undefined && server.exitCode === null && server.signalCode === null) {
      if (windowsVerbatimArguments && process.platform === 'win32' && !options.spawn) {
        // On Windows, killing cmd.exe alone leaves the child `kilo serve` process running.
        void processControl('win32')
          .taskkill([server.pid])
          .catch(() => {
            try {
              server.kill()
            } catch {
              // Process already exited or failed to start.
            }
          })
      } else {
        try {
          server.kill()
        } catch {
          // Process already exited or failed to start.
        }
      }
    }
  }
}
