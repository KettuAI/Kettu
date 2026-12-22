import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseKiloProfile, readKiloProfile } from './kilo'

const dirs: string[] = []
const servers: Server[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-kilo-test-'))
  dirs.push(dir)
  return dir
}

/** Listens on a port the system picks and keeps it, so nothing else can take it before the read. */
async function listen(handler: RequestListener): Promise<number> {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return (server.address() as AddressInfo).port
}

async function waitForExit(pid: number, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return false
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections()
        }),
    ),
  )
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('parseKiloProfile', () => {
  it('returns null resetsAt for invalid, empty, or non-positive nextBillingAt values', () => {
    for (const nextBillingAt of [
      'invalid',
      '',
      '   ',
      0,
      -1000,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      null,
      undefined,
    ]) {
      const usage = parseKiloProfile({
        kiloPass: {
          currentPeriodBaseCreditsUsd: 50,
          currentPeriodUsageUsd: 10,
          nextBillingAt,
        },
      })

      expect(usage?.limits).toHaveLength(1)
      expect(usage?.limits[0]?.resetsAt).toBeNull()
    }
  })

  it('parses ISO strings and numeric Unix timestamps for nextBillingAt', () => {
    const iso = '2026-12-31T00:00:00.000Z'
    const expectedMs = Date.parse(iso)
    const unixSeconds = Math.floor(expectedMs / 1000)

    for (const nextBillingAt of [iso, unixSeconds, expectedMs, String(expectedMs)]) {
      const usage = parseKiloProfile({
        kiloPass: {
          currentPeriodBaseCreditsUsd: 50,
          currentPeriodUsageUsd: 10,
          nextBillingAt,
        },
      })

      expect(usage?.limits).toHaveLength(1)
      expect(usage?.limits[0]).toMatchObject({
        usedPercent: 20,
        resetsAt: expectedMs,
        state: 'ok',
        amount: { used: 10, total: 50, unit: 'USD' },
      })
    }
  })

  it('reports ok state and null usedPercent when total quota is zero', () => {
    const usage = parseKiloProfile({
      kiloPass: {
        currentPeriodBaseCreditsUsd: 0,
        currentPeriodUsageUsd: 0,
        nextBillingAt: 'invalid',
      },
    })

    expect(usage).toEqual({
      balances: [],
      limits: [
        expect.objectContaining({
          window: 'monthly',
          label: 'Kilo Pass',
          usedPercent: null,
          resetsAt: null,
          state: 'ok',
          amount: { used: 0, total: 0, unit: 'USD' },
        }),
      ],
    })

    const withBonusOffset = parseKiloProfile({
      kiloPass: {
        currentPeriodBaseCreditsUsd: 10,
        currentPeriodBonusCreditsUsd: -10,
        currentPeriodUsageUsd: 5,
      },
    })

    expect(withBonusOffset?.limits[0]).toMatchObject({
      usedPercent: null,
      state: 'ok',
      amount: { used: 5, total: 0, unit: 'USD' },
    })
  })

  it('clamps negative used values to 0 percent with ok state', () => {
    const usage = parseKiloProfile({
      kiloPass: {
        currentPeriodBaseCreditsUsd: 100,
        currentPeriodUsageUsd: -15,
      },
    })

    expect(usage?.limits[0]).toMatchObject({
      usedPercent: 0,
      state: 'ok',
      amount: { used: -15, total: 100, unit: 'USD' },
    })
  })

  it('clamps over-100 percent usage to 100 with reached state and includes bonus credits', () => {
    const overQuota = parseKiloProfile({
      balance: { balance: 12.5 },
      kiloPass: {
        currentPeriodBaseCreditsUsd: 80,
        currentPeriodBonusCreditsUsd: 20,
        currentPeriodUsageUsd: 150,
        nextBillingAt: '2026-12-31T00:00:00.000Z',
      },
    })

    expect(overQuota).toEqual({
      balances: [{ label: 'Prepaid balance', amount: 12.5, currency: 'USD' }],
      limits: [
        expect.objectContaining({
          window: 'monthly',
          label: 'Kilo Pass',
          usedPercent: 100,
          resetsAt: Date.parse('2026-12-31T00:00:00.000Z'),
          state: 'reached',
          amount: { used: 150, total: 100, unit: 'USD' },
        }),
      ],
    })

    const exactQuota = parseKiloProfile({
      profile: {
        kilo_pass: {
          currentPeriodBaseCreditsUsd: 80,
          currentPeriodBonusCreditsUsd: 20,
          currentPeriodUsageUsd: 100,
        },
      },
    })

    expect(exactQuota?.limits[0]).toMatchObject({
      usedPercent: 100,
      state: 'reached',
      amount: { used: 100, total: 100, unit: 'USD' },
    })
  })
})

describe('readKiloProfile', () => {
  it('rejects promptly on ENOENT without an unhandled child error event', async () => {
    const dir = await makeTempDir()
    const missingBinary = path.join(dir, 'definitely-missing-kilo-binary')
    const startedAt = Date.now()

    const error = await readKiloProfile(missingBinary, ['acp'], process.env).catch(
      (caught: unknown) => caught,
    )

    expect(Date.now() - startedAt).toBeLessThan(2_000)
    expect(error).toBeInstanceOf(Error)
    expect((error as NodeJS.ErrnoException).code).toBe('ENOENT')
  })

  it.skipIf(process.platform === 'win32')(
    'rejects promptly on EACCES without an unhandled child error event',
    async () => {
      const dir = await makeTempDir()
      const nonExecutable = path.join(dir, 'non-executable-kilo')
      await writeFile(nonExecutable, '#!/bin/sh\nexit 0\n', 'utf8')
      await chmod(nonExecutable, 0o644)
      const startedAt = Date.now()

      const error = await readKiloProfile(nonExecutable, ['acp'], process.env).catch(
        (caught: unknown) => caught,
      )

      expect(Date.now() - startedAt).toBeLessThan(2_000)
      expect(error).toBeInstanceOf(Error)
      expect((error as NodeJS.ErrnoException).code).toBe('EACCES')
    },
  )

  it('aborts polling immediately when the spawned server exits early', async () => {
    const dir = await makeTempDir()
    const exitScript = path.join(dir, 'exit-immediately.cjs')
    await writeFile(exitScript, 'process.exit(1)\n', 'utf8')
    const startedAt = Date.now()

    const error = await readKiloProfile(process.execPath, [exitScript, 'acp'], process.env).catch(
      (caught: unknown) => caught,
    )

    expect(Date.now() - startedAt).toBeLessThan(2_000)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('Kilo server exited before the profile read')
  })

  it('reads the profile from a local server and stops the child afterwards', async () => {
    const dir = await makeTempDir()
    const serverScript = path.join(dir, 'fake-kilo.cjs')
    const startedFile = path.join(dir, 'fake-kilo.json')
    await writeFile(
      serverScript,
      [
        "const fs = require('node:fs')",
        `const file = ${JSON.stringify(startedFile)}`,
        'const started = { pid: process.pid, args: process.argv.slice(2) }',
        "fs.writeFileSync(file + '.tmp', JSON.stringify(started), 'utf8')",
        "fs.renameSync(file + '.tmp', file)",
        'setInterval(() => {}, 1_000)',
        '',
      ].join('\n'),
      'utf8',
    )
    const port = await listen((req, res) => {
      // Nothing answers until the child runs, as while the real server starts.
      if (!existsSync(startedFile)) {
        req.socket.destroy()
        return
      }
      if (req.url === '/kilo/profile') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ balance: { balance: 12.5 } }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    const usage = await readKiloProfile(process.execPath, [serverScript, 'acp'], process.env, {
      pickPort: async () => port,
    })

    expect(usage).toEqual({
      limits: [],
      balances: [{ label: 'Prepaid balance', amount: 12.5, currency: 'USD' }],
    })
    const { pid, args } = JSON.parse(await readFile(startedFile, 'utf8')) as {
      pid: number
      args: string[]
    }
    expect(args).toEqual(['serve', '--hostname', '127.0.0.1', '--port', String(port)])
    expect(Number.isInteger(pid) && pid > 0).toBe(true)
    expect(await waitForExit(pid)).toBe(true)
  })

  it('rejects cleanly when the local server refuses the profile request', async () => {
    const dir = await makeTempDir()
    const serverScript = path.join(dir, 'refuse-kilo.cjs')
    await writeFile(serverScript, 'setInterval(() => {}, 1_000)\n', 'utf8')
    const port = await listen((_req, res) => {
      res.writeHead(401)
      res.end()
    })

    await expect(
      readKiloProfile(process.execPath, [serverScript, 'acp'], process.env, {
        pickPort: async () => port,
      }),
    ).rejects.toThrow('Kilo profile read returned 401')
  })

  it.each(['C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\kilo.cmd', 'C:\\Tools\\KILO.BAT'])(
    'spawns Windows shim %s through a quoted cmd shell and stops it afterwards',
    async (shim) => {
      const calls: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = []
      let killed = false
      const port = await listen((req, res) => {
        if (req.url === '/kilo/profile') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ balance: { balance: 42 } }))
          return
        }
        res.writeHead(404)
        res.end()
      })

      const usage = await readKiloProfile(shim, ['acp'], process.env, {
        platform: 'win32',
        pickPort: async () => port,
        spawn: (command, args, options) => {
          calls.push({ command, args, options })
          const child = new EventEmitter() as EventEmitter & {
            pid: number
            exitCode: number | null
            signalCode: NodeJS.Signals | null
            kill(): boolean
          }
          child.pid = 4242
          child.exitCode = null
          child.signalCode = null
          child.kill = () => {
            killed = true
            child.exitCode = 0
            return true
          }
          return child as unknown as ChildProcess
        },
      })

      expect(usage).toEqual({
        limits: [],
        balances: [{ label: 'Prepaid balance', amount: 42, currency: 'USD' }],
      })
      expect(killed).toBe(true)
      expect(calls).toHaveLength(1)
      const [call] = calls
      expect(call?.args).toEqual([])
      expect(call?.options.shell).toBe(true)
      expect(call?.options.windowsHide).toBe(true)
      expect(call?.options.stdio).toBe('ignore')
      const expectedPrefix = shim.includes(' ') ? `"${shim}"` : shim
      expect(call?.command).toMatch(
        new RegExp(
          `^${expectedPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} serve --hostname 127\\.0\\.0\\.1 --port ${port}$`,
        ),
      )
      expect(call?.command).not.toContain(' acp ')
    },
  )

  it('does not enable shell for native Windows .exe binaries or .cmd paths on POSIX', async () => {
    const cases: Array<{ platform: 'win32' | 'darwin'; command: string }> = [
      { platform: 'win32', command: 'C:\\Users\\alice\\bin\\kilo.exe' },
      { platform: 'darwin', command: '/usr/local/bin/kilo.cmd' },
    ]
    for (const testCase of cases) {
      const calls: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = []
      const error = await readKiloProfile(testCase.command, ['acp'], process.env, {
        platform: testCase.platform,
        spawn: (command, args, options) => {
          calls.push({ command, args, options })
          const child = new EventEmitter() as EventEmitter & {
            pid: undefined
            exitCode: number | null
            signalCode: NodeJS.Signals | null
            kill(): boolean
          }
          child.pid = undefined
          child.exitCode = 1
          child.signalCode = null
          child.kill = () => true
          queueMicrotask(() => child.emit('exit', 1, null))
          return child as unknown as ChildProcess
        },
      }).catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(Error)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.command).toBe(testCase.command)
      expect(calls[0]?.args.slice(0, 4)).toEqual(['serve', '--hostname', '127.0.0.1', '--port'])
      expect(calls[0]?.options.shell).toBeUndefined()
    }
  })

  it('rejects cleanly when spawn throws EINVAL synchronously', async () => {
    const startedAt = Date.now()
    const error = await readKiloProfile(
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\kilo.cmd',
      ['acp'],
      process.env,
      {
        platform: 'win32',
        spawn: () => {
          throw Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' })
        },
      },
    ).catch((caught: unknown) => caught)

    expect(Date.now() - startedAt).toBeLessThan(2_000)
    expect(error).toBeInstanceOf(Error)
    expect((error as NodeJS.ErrnoException).code).toBe('EINVAL')
    expect((error as Error).message).toBe('spawn EINVAL')
  })
})
