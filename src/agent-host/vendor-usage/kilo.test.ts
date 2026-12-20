import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readKiloProfile } from './kilo'

const dirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-kilo-test-'))
  dirs.push(dir)
  return dir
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
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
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
    const pidFile = path.join(dir, 'fake-kilo.pid')
    await writeFile(
      serverScript,
      [
        "const fs = require('node:fs')",
        "const http = require('node:http')",
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8')`,
        "const portIdx = process.argv.indexOf('--port')",
        'const port = Number(process.argv[portIdx + 1])',
        "const hasAcp = process.argv.includes('acp')",
        'const server = http.createServer((req, res) => {',
        "  if (req.url === '/kilo/profile' && !hasAcp) {",
        "    res.writeHead(200, { 'content-type': 'application/json' })",
        '    res.end(JSON.stringify({ balance: { balance: 12.5 } }))',
        '    return',
        '  }',
        '  res.writeHead(404)',
        '  res.end()',
        '})',
        "server.listen(port, '127.0.0.1')",
        '',
      ].join('\n'),
      'utf8',
    )

    const usage = await readKiloProfile(process.execPath, [serverScript, 'acp'], process.env)

    expect(usage).toEqual({
      limits: [],
      balances: [{ label: 'Prepaid balance', amount: 12.5, currency: 'USD' }],
    })
    const pid = Number((await readFile(pidFile, 'utf8')).trim())
    expect(Number.isInteger(pid) && pid > 0).toBe(true)
    expect(await waitForExit(pid)).toBe(true)
  })

  it('rejects cleanly when the local server refuses the profile request', async () => {
    const dir = await makeTempDir()
    const serverScript = path.join(dir, 'refuse-kilo.cjs')
    await writeFile(
      serverScript,
      [
        "const http = require('node:http')",
        "const portIdx = process.argv.indexOf('--port')",
        'const port = Number(process.argv[portIdx + 1])',
        'const server = http.createServer((_req, res) => {',
        '  res.writeHead(401)',
        '  res.end()',
        '})',
        "server.listen(port, '127.0.0.1')",
        '',
      ].join('\n'),
      'utf8',
    )

    await expect(
      readKiloProfile(process.execPath, [serverScript, 'acp'], process.env),
    ).rejects.toThrow('Kilo profile read returned 401')
  })

  it.each(['C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\kilo.cmd', 'C:\\Tools\\KILO.BAT'])(
    'spawns Windows shim %s through a quoted cmd shell and stops it afterwards',
    async (shim) => {
      const calls: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = []
      let killed = false
      const servers: Array<ReturnType<typeof createServer>> = []

      try {
        const usage = await readKiloProfile(shim, ['acp'], process.env, {
          platform: 'win32',
          spawn: (command, args, options) => {
            calls.push({ command, args, options })
            const portMatch = /--port\s+(\d+)\b/.exec(command)
            const port = Number(portMatch?.[1])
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
            const httpServer = createServer((req, res) => {
              if (req.url === '/kilo/profile') {
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ balance: { balance: 42 } }))
                return
              }
              res.writeHead(404)
              res.end()
            })
            servers.push(httpServer)
            httpServer.listen(port, '127.0.0.1')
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
            `^${expectedPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} serve --hostname 127\\.0\\.0\\.1 --port \\d+$`,
          ),
        )
        expect(call?.command).not.toContain(' acp ')
      } finally {
        await Promise.all(
          servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
        )
      }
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
