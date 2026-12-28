import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, mkdirSync, openSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cleanStaleMounts,
  kettuMounts,
  parseStartTime,
  relaunchArguments,
  relaunchEnv,
  RELAUNCH_SCRIPT,
  verifyCrashHandler,
} from './appimage'

const UID = process.getuid?.() || 1000
const CURRENT = '/tmp/.mount_Kettu-CurRnt'
const OLD = '/tmp/.mount_Kettu-Old001'
const OLDER = '/tmp/.mount_Kettu-Old002'
const ENV = { APPIMAGE: '/home/me/Kettu-x86_64.AppImage', APPDIR: CURRENT }

function mountLine(id: number, dir: string, changes: { [key: string]: string } = {}): string {
  const { type = 'fuse.Kettu-x86_64.AppImage', source = 'Kettu-x86_64.AppImage' } = changes
  const { uid = String(UID) } = changes
  return `${id} 29 0:${id} / ${dir} ro,nosuid,nodev,relatime shared:9 - ${type} ${source} ro,user_id=${uid},group_id=1000`
}

function statLine(pid: number, started: number): string {
  return `${pid} (an (odd) name) S 1 ${'0 '.repeat(17)}${started} 0 0`
}

describe.skipIf(process.platform === 'win32')('AppImage mounts', () => {
  let proc: string

  interface FakeProcess {
    exe: string
    fds?: string[]
    cwd?: string
    commandLine?: string
  }

  async function addProcess(pid: number, fake: FakeProcess): Promise<void> {
    const dir = join(proc, String(pid))
    await mkdir(join(dir, 'fd'), { recursive: true })
    await symlink(fake.exe, join(dir, 'exe'))
    await symlink(fake.cwd ?? '/', join(dir, 'cwd'))
    await symlink('/', join(dir, 'root'))
    await writeFile(join(dir, 'cmdline'), fake.commandLine ?? fake.exe)
    await writeFile(join(dir, 'stat'), statLine(pid, pid * 10))
    for (const [index, path] of (fake.fds ?? []).entries()) {
      await symlink(path, join(dir, 'fd', String(index + 3)))
    }
  }

  async function setMounts(...lines: string[]): Promise<void> {
    await writeFile(join(proc, 'self', 'mountinfo'), `${lines.join('\n')}\n`)
  }

  /** Runs the cleanup against the made-up /proc, where ending and unmounting take effect. */
  async function clean(
    lines: string[],
    options: { env?: NodeJS.ProcessEnv; uid?: number; onWait?: () => Promise<void> } = {},
  ): Promise<{ unmounted: string[]; killed: number[] }> {
    const unmounted: string[] = []
    const killed: number[] = []
    let mounts = lines
    await setMounts(...mounts)
    await cleanStaleMounts({
      env: options.env ?? ENV,
      execPath: `${CURRENT}/kettu`,
      uid: options.uid ?? UID,
      proc,
      log: { info: vi.fn(), warn: vi.fn() },
      kill: (pid) => void killed.push(pid),
      wait: async () => {
        for (const pid of killed)
          await rm(join(proc, String(pid)), { recursive: true, force: true })
        await options.onWait?.()
      },
      unmount: async (dir) => {
        unmounted.push(dir)
        mounts = mounts.filter((line) => !line.includes(` ${dir} `))
        await setMounts(...mounts)
        return true
      },
    })
    return { unmounted, killed }
  }

  beforeEach(async () => {
    proc = await mkdtemp(join(tmpdir(), 'kettu-proc-'))
    await mkdir(join(proc, 'self'))
    await addProcess(100, { exe: `${CURRENT}/kettu`, fds: [CURRENT] })
  })

  afterEach(async () => {
    await rm(proc, { recursive: true, force: true })
  })

  it('takes only mounts whose name, type, source, owner and folder are all right', () => {
    const table = [
      mountLine(1, OLD),
      mountLine(2, '/tmp/.mount_Kettu-Plain1', { type: 'fuse' }),
      mountLine(3, '/tmp/.mount_Cursor123456'),
      mountLine(4, '/tmp/.mount_Kettu-toolong'),
      mountLine(5, '/tmp/.mount_Kettu-Ext401', { type: 'ext4' }),
      mountLine(6, '/tmp/.mount_Kettu-Other1', { source: 'Other.AppImage' }),
      mountLine(7, '/tmp/.mount_Kettu-User01', { uid: String(UID + 1) }),
      mountLine(8, '/srv/.mount_Kettu-Else01'),
      'garbage',
    ].join('\n')
    expect(kettuMounts(table, UID, ['/tmp']).map(({ id }) => id)).toEqual(['1', '2'])
    expect(kettuMounts(table, UID, ['/srv']).map(({ id }) => id)).toEqual(['8'])
  })

  it('unmounts a mount nothing uses, and one only its crash handler uses', async () => {
    await addProcess(200, { exe: `${OLDER}/chrome_crashpad_handler`, fds: [`${OLDER}/icudtl.dat`] })
    const result = await clean([mountLine(1, CURRENT), mountLine(2, OLD), mountLine(3, OLDER)])
    expect(result).toEqual({ unmounted: [OLD, OLDER], killed: [200] })
  })

  it.each<[string, FakeProcess]>([
    ['its app still runs', { exe: `${OLD}/kettu` }],
    ['a newer version inherited a file', { exe: `${CURRENT}/kettu`, fds: [`${OLD}/app.asar`] }],
    ['a process works in it', { exe: '/usr/bin/bash', cwd: OLD }],
    ['a command line names it', { exe: '/usr/bin/node', commandLine: `node\0${OLD}/x.js` }],
  ])('leaves a mount and its crash handler alone when %s', async (_, user) => {
    await addProcess(200, { exe: `${OLD}/chrome_crashpad_handler` })
    await addProcess(201, user)
    expect(await clean([mountLine(2, OLD)])).toEqual({ unmounted: [], killed: [] })
  })

  it('leaves a mount that comes into use or is another one at the second look', async () => {
    let looked = false
    const started = await clean([mountLine(2, OLD)], {
      onWait: async () => {
        if (!looked) await addProcess(201, { exe: `${OLD}/kettu` })
        looked = true
      },
    })
    expect(started.unmounted).toEqual([])
    await rm(join(proc, '201'), { recursive: true })
    const replaced = await clean([mountLine(2, OLD)], {
      onWait: () => setMounts(mountLine(3, OLD)),
    })
    expect(replaced.unmounted).toEqual([])
  })

  it('does nothing as root or outside an AppImage', async () => {
    expect((await clean([mountLine(2, OLD)], { env: {} })).unmounted).toEqual([])
    expect((await clean([mountLine(2, OLD, { uid: '0' })], { uid: 0 })).unmounted).toEqual([])
  })

  it('verifies /proc/<pid> start time, state, uid, and exe before signaling a crash handler (#12464)', async () => {
    await addProcess(200, { exe: `${OLD}/chrome_crashpad_handler` })

    expect(await verifyCrashHandler(proc, UID, OLD, { pid: 200, startTime: '2000' })).toBe(true)
    expect(await verifyCrashHandler(proc, UID, OLD, { pid: 200, startTime: '9999' })).toBe(false)
    expect(await verifyCrashHandler(proc, UID, OLD, { pid: 200, startTime: null })).toBe(false)
    expect(await verifyCrashHandler(proc, UID + 1, OLD, { pid: 200, startTime: '2000' })).toBe(
      false,
    )
    expect(await verifyCrashHandler(proc, UID, OLDER, { pid: 200, startTime: '2000' })).toBe(false)

    // Zombie state must not be signaled.
    await writeFile(join(proc, '200', 'stat'), `200 (handler) Z 1 ${'0 '.repeat(17)}2000 0 0`)
    expect(await verifyCrashHandler(proc, UID, OLD, { pid: 200, startTime: '2000' })).toBe(false)
  })

  it('skips SIGTERM when a handler PID is reused or lacks /proc/<pid>/stat (#12464)', async () => {
    // Handler 200 is legitimate; while ending 200, PID 201 exits and is reused by an unrelated
    // user process with a newer start time, and PID 202 is reused with a newer start time even
    // while pointing to the handler binary.
    await addProcess(200, { exe: `${OLD}/chrome_crashpad_handler` })
    await addProcess(201, { exe: `${OLD}/chrome_crashpad_handler` })
    await addProcess(202, { exe: `${OLD}/chrome_crashpad_handler` })
    const killed: number[] = []
    let mounts = [mountLine(1, CURRENT), mountLine(2, OLD)]
    await setMounts(...mounts)
    const replacePidSync = (pid: number, exe: string, started: number): void => {
      const dir = join(proc, String(pid))
      rmSync(dir, { recursive: true, force: true })
      mkdirSync(join(dir, 'fd'), { recursive: true })
      symlinkSync(exe, join(dir, 'exe'))
      symlinkSync('/', join(dir, 'cwd'))
      symlinkSync('/', join(dir, 'root'))
      writeFileSync(join(dir, 'cmdline'), exe)
      writeFileSync(join(dir, 'stat'), statLine(pid, started))
    }
    await cleanStaleMounts({
      env: ENV,
      execPath: `${CURRENT}/kettu`,
      uid: UID,
      proc,
      log: { info: vi.fn(), warn: vi.fn() },
      kill: (pid) => {
        killed.push(pid)
        if (killed.length === 1) {
          const [reusedOther, reusedSameExe] = [200, 201, 202].filter((id) => id !== pid)
          replacePidSync(reusedOther!, '/usr/bin/vim', 99999)
          replacePidSync(reusedSameExe!, `${OLD}/chrome_crashpad_handler`, 99998)
        }
      },
      wait: async () => {
        for (const pid of killed) {
          await rm(join(proc, String(pid)), { recursive: true, force: true })
        }
      },
      unmount: async (dir) => {
        mounts = mounts.filter((line) => !line.includes(` ${dir} `))
        await setMounts(...mounts)
        return true
      },
    })
    // Only the first verified handler is signaled; both reused PIDs (unrelated binary and same
    // handler binary with a newer start time) are skipped.
    expect(killed).toHaveLength(1)

    // A handler whose /proc/<pid>/stat cannot be read must never be killed.
    await addProcess(300, { exe: `${OLDER}/chrome_crashpad_handler` })
    await rm(join(proc, '300', 'stat'))
    const result = await clean([mountLine(1, CURRENT), mountLine(3, OLDER)])
    expect(result).toEqual({ unmounted: [], killed: [] })
  })

  it('names the main process and only its own crash handlers for a restart', async () => {
    await addProcess(200, { exe: `${CURRENT}/chrome_crashpad_handler` })
    await addProcess(201, { exe: `${OLD}/chrome_crashpad_handler` })
    const options = { execPath: `${CURRENT}/kettu`, pid: 100, uid: UID, proc }
    expect(await relaunchArguments({ ...options, env: ENV })).toEqual([
      CURRENT,
      '100:1000',
      '200:2000',
    ])
    // A deb started from another app's AppImage inherits that one's variables.
    const inherited = { ...options, execPath: '/opt/Kettu/kettu', env: ENV }
    expect(await relaunchArguments(inherited)).toBeNull()
    expect(await relaunchArguments({ ...options, env: {} })).toBeNull()
  })
})

describe('restarting into a new AppImage', () => {
  it('drops what points into old mounts from the environment', () => {
    const env = relaunchEnv(
      {
        ...ENV,
        OWD: '/home/me',
        ARGV0: 'Kettu',
        HOME: '/home/me',
        PATH: `${CURRENT}:${CURRENT}/usr/sbin:${OLD}:/usr/bin:/bin`,
        LD_LIBRARY_PATH: `${CURRENT}/usr/lib`,
      },
      CURRENT,
    )
    expect(env).toEqual({ APPIMAGE: ENV.APPIMAGE, HOME: '/home/me', PATH: '/usr/bin:/bin' })
  })

  it('reads a start time past an odd process name', () => {
    expect(parseStartTime(statLine(7, 4242))).toBe('4242')
    expect(parseStartTime('')).toBeNull()
  })

  it.runIf(process.platform === 'linux')(
    'starts it without inherited files, after the old processes are gone',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kettu-relaunch-'))
      const held = openSync(join(dir, 'held'), 'w')
      const main = spawn('sleep', ['1'], { stdio: 'ignore' })
      const helper = spawn('sleep', ['60'], { stdio: 'ignore' })
      const bystander = spawn('sleep', ['60'], { stdio: 'ignore' })
      const helperExit = once(helper, 'exit')
      try {
        const identify = async (pid: number): Promise<string> =>
          `${pid}:${parseStartTime(await readFile(`/proc/${pid}/stat`, 'utf8'))}`
        const target = join(dir, 'new app')
        const report = join(dir, 'report')
        await writeFile(
          target,
          `#!/bin/sh
ls -l /proc/$$/fd > '${report}'
check() {
  state=$(sed 's/.*) //; s/ .*//' "/proc/$2/stat" 2>/dev/null)
  case $state in
    '' | [ZX]) ;;
    *) echo "$1-alive" >> '${report}' ;;
  esac
}
check main ${main.pid}
check helper ${helper.pid}
check bystander ${bystander.pid}
`,
        )
        await chmod(target, 0o755)
        const args = [
          target,
          join(dir, 'mount'),
          await identify(main.pid!),
          await identify(helper.pid!),
          // A PID that now belongs to another process.
          `${bystander.pid}:1`,
        ]
        // Blocks, so that Node.js cannot reap the ended processes before the new app looks: they
        // always stay zombies, which have ended although `kill -0` still finds them.
        const script = spawnSync('bash', ['-c', RELAUNCH_SCRIPT, 'kettu-relaunch', ...args], {
          stdio: ['ignore', 'ignore', 'ignore', held, held],
          timeout: 15_000,
        })
        expect(script.status).toBe(0)
        expect(() => process.kill(helper.pid!, 0)).not.toThrow()
        const seen = await readFile(report, 'utf8')
        expect(seen).not.toContain(join(dir, 'held'))
        // The bystander shows that the new app does tell a process that still runs.
        expect(seen.match(/\w+-alive/g)).toEqual(['bystander-alive'])
        expect(await helperExit).toEqual([null, 'SIGTERM'])
        expect(bystander.exitCode ?? bystander.signalCode).toBeNull()
      } finally {
        closeSync(held)
        for (const child of [main, helper, bystander]) child.kill()
        await rm(dir, { recursive: true, force: true })
      }
    },
    20_000,
  )
})
