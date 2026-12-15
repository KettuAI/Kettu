import { describe, expect, it } from 'vitest'
import {
  detectServiceCgroupProcesses,
  isAdbForkServerCommand,
  parseServiceCgroup,
  type CgroupFs,
} from './cgroup-processes'

interface FakeProc {
  pid: number
  ppid: number
  pgrp?: number
  comm: string
  argv: string[]
  state?: string
}

function makeFakeFs(
  procs: FakeProc[],
  cgroupLine = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/kettu.service',
): CgroupFs {
  const files = new Map<string, string>()
  const serviceDir =
    '/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice/kettu.service'
  files.set(`${serviceDir}/cgroup.procs`, `${procs.map((p) => p.pid).join('\n')}\n`)
  for (const proc of procs) {
    const state = proc.state ?? 'S'
    const pgrp = proc.pgrp ?? proc.pid
    files.set(`/proc/${proc.pid}/cgroup`, `${cgroupLine}\n`)
    files.set(
      `/proc/${proc.pid}/stat`,
      `${proc.pid} (${proc.comm}) ${state} ${proc.ppid} ${pgrp} ${pgrp} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100\n`,
    )
    files.set(`/proc/${proc.pid}/cmdline`, proc.argv.length > 0 ? `${proc.argv.join('\0')}\0` : '')
  }

  return {
    async readFile(filePath: string): Promise<string> {
      const value = files.get(filePath)
      if (value === undefined)
        throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' })
      return value
    },
    async readdir(dirPath: string): Promise<string[]> {
      if (dirPath === '/proc') return procs.map((p) => String(p.pid))
      return []
    },
    async readdirTypes(): Promise<{ name: string; isDirectory: boolean }[]> {
      return []
    },
  }
}

describe('isAdbForkServerCommand', () => {
  it('matches detached adb fork-server daemons across invocation styles', () => {
    expect(
      isAdbForkServerCommand({
        argv: ['adb', '-L', 'tcp:5037', 'fork-server', 'server', '--reply-fd', '4'],
      }),
    ).toBe(true)
    expect(
      isAdbForkServerCommand({
        argv: [
          '/home/user/Android/Sdk/platform-tools/adb',
          '-L',
          'tcp:5037',
          'fork-server',
          'server',
          '--reply-fd',
          '5',
        ],
      }),
    ).toBe(true)
    expect(
      isAdbForkServerCommand({
        argv: ['adb', '-P', '5038', 'fork-server', 'server'],
      }),
    ).toBe(true)
    expect(
      isAdbForkServerCommand({
        argv: ['adb', '-Ltcp:5037', 'fork-server', 'server'],
      }),
    ).toBe(true)
    expect(
      isAdbForkServerCommand({
        argv: ['adb', 'fork-server', 'server'],
      }),
    ).toBe(true)
  })

  it('does not match foreground or user-launched adb commands or unrelated binaries', () => {
    expect(isAdbForkServerCommand({ argv: ['adb', 'logcat'] })).toBe(false)
    expect(isAdbForkServerCommand({ argv: ['adb', 'shell', 'fork-server', 'server'] })).toBe(false)
    expect(isAdbForkServerCommand({ argv: ['adb', 'nodaemon', 'server'] })).toBe(false)
    expect(
      isAdbForkServerCommand({ argv: ['python3', '-L', 'tcp:5037', 'fork-server', 'server'] }),
    ).toBe(false)
    expect(isAdbForkServerCommand({ argv: [] })).toBe(false)
  })
})

describe('detectServiceCgroupProcesses', () => {
  it('excludes reparented adb fork-server left inside kettu.service cgroup', async () => {
    const fs = makeFakeFs([
      {
        pid: 1000,
        ppid: 1,
        comm: 'node',
        argv: ['/opt/kettu/node/bin/node', '/opt/kettu/daemon/main.cjs', 'run'],
      },
      {
        pid: 1010,
        ppid: 1000,
        comm: 'node',
        argv: ['/opt/kettu/node/bin/node', '/opt/kettu/daemon/device-host.cjs'],
      },
      {
        pid: 3497023,
        ppid: 1,
        comm: 'adb',
        argv: ['adb', '-L', 'tcp:5037', 'fork-server', 'server', '--reply-fd', '4'],
      },
      {
        pid: 3497024,
        ppid: 3497023,
        comm: 'adb-helper',
        argv: ['/home/user/Android/Sdk/platform-tools/adb-mdns'],
      },
    ])

    const result = await detectServiceCgroupProcesses({
      platform: 'linux',
      daemonPid: 1000,
      service: true,
      terminalHostPid: null,
      fs,
    })

    expect(result).toEqual({ inServiceCgroup: true, processes: [] })
  })

  it('still reports real user background processes and interactive adb commands', async () => {
    const fs = makeFakeFs([
      {
        pid: 1000,
        ppid: 1,
        comm: 'node',
        argv: ['/opt/kettu/node/bin/node', '/opt/kettu/daemon/main.cjs', 'run'],
      },
      {
        pid: 2001,
        ppid: 1,
        comm: 'adb',
        argv: [
          '/home/user/Android/Sdk/platform-tools/adb',
          '-L',
          'tcp:5037',
          'fork-server',
          'server',
          '--reply-fd',
          '4',
        ],
      },
      {
        pid: 2002,
        ppid: 1,
        comm: 'adb',
        argv: ['adb', 'logcat'],
      },
      {
        pid: 2003,
        ppid: 1,
        comm: 'python3',
        argv: ['python3', 'server.py'],
      },
    ])

    const result = await detectServiceCgroupProcesses({
      platform: 'linux',
      daemonPid: 1000,
      service: true,
      terminalHostPid: null,
      fs,
    })

    expect(result.inServiceCgroup).toBe(true)
    expect(result.processes.map((p) => p.pid)).toEqual([2002, 2003])
  })

  it('ignores non-service cgroups such as Docker root cgroup', () => {
    expect(parseServiceCgroup('0::/\n')).toBeNull()
    expect(
      parseServiceCgroup(
        '0::/user.slice/user-1000.slice/user@1000.service/app.slice/kettu.service\n',
      ),
    ).toEqual({
      version: 'v2',
      processPath: '/user.slice/user-1000.slice/user@1000.service/app.slice/kettu.service',
      servicePath: '/user.slice/user-1000.slice/user@1000.service/app.slice/kettu.service',
    })
  })
})
