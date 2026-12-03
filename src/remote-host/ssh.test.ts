import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { addressArgs, parseSetupReport, setupScript } from './ssh'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('addressArgs', () => {
  it('ends with the target after --, so no address reads as an option', () => {
    expect(addressArgs({ target: 'dev-box' })).toEqual(['--', 'dev-box'])
  })

  it('passes the port and the key file alone, with IdentitiesOnly, before the target', () => {
    expect(
      addressArgs({ target: 'lin@10.0.0.12', sshPort: 2222, identityFile: '/k/my key' }),
    ).toEqual(['-p', '2222', '-i', '/k/my key', '-o', 'IdentitiesOnly=yes', '--', 'lin@10.0.0.12'])
  })
})

describe('parseSetupReport and setupScript service detection', () => {
  const host = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      publicKey: 'AAAA',
      name: 'devbox',
      platform: 'linux',
      version: '0.1.37',
      port: 41234,
      ...extra,
    })

  it('reads service mode from host JSON, falling back to legacy status lines when absent', () => {
    const fromJson = parseSetupReport(
      `kettu-ssh system Linux x86_64\nkettu-ssh version 0.1.44\nkettu-ssh host ${host({ service: false })}\n`,
    )
    expect(fromJson.service).toBe(false)
    expect(fromJson.host?.service).toBe(false)

    const fromLegacyForeground = parseSetupReport(
      `kettu-ssh system Linux x86_64\nkettu-ssh version 0.1.37\nkettu-ssh host ${host()}\nkettu-ssh service 0\n`,
    )
    expect(fromLegacyForeground.service).toBe(false)

    const fromLegacyService = parseSetupReport(
      `kettu-ssh system Linux x86_64\nkettu-ssh version 0.1.37\nkettu-ssh host ${host()}\nkettu-ssh service 1\n`,
    )
    expect(fromLegacyService.service).toBe(true)

    const jsonWins = parseSetupReport(
      `kettu-ssh system Linux x86_64\nkettu-ssh version 0.1.44\nkettu-ssh host ${host({ service: true })}\nkettu-ssh service 0\n`,
    )
    expect(jsonWins.service).toBe(true)

    const unknown = parseSetupReport(
      `kettu-ssh system Linux x86_64\nkettu-ssh version 0.1.37\nkettu-ssh host ${host()}\n`,
    )
    expect(unknown.service).toBeNull()
  })

  it.skipIf(process.platform === 'win32')(
    'detects foreground and service modes on older daemons via kettu status and skips it on newer ones',
    () => {
      const runFake = (kettuBody: string) => {
        const home = mkdtempSync(path.join(tmpdir(), 'kettu-ssh-setup-'))
        dirs.push(home)
        const bin = path.join(home, '.local', 'bin')
        mkdirSync(bin, { recursive: true })
        writeFileSync(path.join(bin, 'kettu'), kettuBody, { mode: 0o755 })
        const run = spawnSync('sh', ['-s'], {
          input: setupScript(null),
          cwd: home,
          env: { HOME: home, PATH: '/usr/bin:/bin' },
          encoding: 'utf8',
        })
        expect(run.status).toBe(0)
        return { home, report: parseSetupReport(run.stdout) }
      }

      const legacyFg = runFake(
        [
          '#!/bin/sh',
          'case $1 in',
          '  --version) echo 0.1.37 ;;',
          `  ssh-setup) printf '%s\\n' '${host()}' ;;`,
          "  status) echo 'Kettu daemon 0.1.37 is running in the foreground (pid 12)' ;;",
          'esac',
          '',
        ].join('\n'),
      )
      expect(legacyFg.report.service).toBe(false)

      const legacySvc = runFake(
        [
          '#!/bin/sh',
          'case $1 in',
          '  --version) echo 0.1.37 ;;',
          `  ssh-setup) printf '%s\\n' '${host()}' ;;`,
          "  status) echo 'Kettu daemon 0.1.37 is running as a service (pid 12)' ;;",
          'esac',
          '',
        ].join('\n'),
      )
      expect(legacySvc.report.service).toBe(true)

      const modernFg = runFake(
        [
          '#!/bin/sh',
          'case $1 in',
          '  --version) echo 0.1.44 ;;',
          `  ssh-setup) printf '%s\\n' '${host({ service: false })}' ;;`,
          '  status) touch "$HOME/status-called" ;;',
          'esac',
          '',
        ].join('\n'),
      )
      expect(modernFg.report.service).toBe(false)
      expect(existsSync(path.join(modernFg.home, 'status-called'))).toBe(false)
    },
  )
})
