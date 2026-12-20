import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import type { Platform } from '@shared/platform'
import { t } from '../i18n'
import { processControl } from '../process-tree'
import {
  balance,
  number,
  object,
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
          {
            window: 'monthly',
            label: 'Kilo Pass',
            usedPercent: total + bonus > 0 ? Math.min(100, (used / (total + bonus)) * 100) : null,
            resetsAt:
              typeof pass?.nextBillingAt === 'string' ? Date.parse(pass.nextBillingAt) : null,
            state: used >= total + bonus ? ('reached' as const) : ('ok' as const),
            observedAt: Date.now(),
            amount: { used, total: total + bonus, unit: 'USD' },
          },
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
class ProfileRefused extends Error {}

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
}

export async function readKiloProfile(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  options: ReadKiloProfileOptions = {},
): Promise<VendorUsage | null> {
  const port = await freePort()
  const {
    file,
    args: spawnArgs,
    shell,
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
      ...(shell ? { shell: true } : {}),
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
        const response = await fetch(`http://127.0.0.1:${port}/kilo/profile`, {
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(Math.min(1000, remaining))]),
        })
        if (!response.ok) {
          throw new ProfileRefused(t('usageRead.kilo.refused', { status: response.status }))
        }
        return parseKiloProfile(await response.json())
      } catch (error) {
        if (error instanceof ProfileRefused) throw error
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
      if (shell && process.platform === 'win32' && !options.spawn) {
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
