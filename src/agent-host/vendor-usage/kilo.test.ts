import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
})
