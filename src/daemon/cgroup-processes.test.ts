import { describe, expect, it } from 'vitest'
import {
  detectServiceCgroupProcesses,
  mergeBusyTerminals,
  parseServiceCgroup,
  type CgroupFs,
} from './cgroup-processes'

function makeMockFs(files: Record<string, string>, dirs: Record<string, string[]> = {}): CgroupFs {
  return {
    readFile: async (filePath) => {
      if (!(filePath in files))
        throw Object.assign(new Error(`ENOENT ${filePath}`), { code: 'ENOENT' })
      return files[filePath]!
    },
    readdir: async (dirPath) => {
      if (!(dirPath in dirs))
        throw Object.assign(new Error(`ENOENT ${dirPath}`), { code: 'ENOENT' })
      return dirs[dirPath]!
    },
    readdirTypes: async (dirPath) =>
      (dirs[dirPath] ?? []).map((name) => ({ name, isDirectory: `${dirPath}/${name}` in dirs })),
  }
}

function statLine(
  pid: number,
  comm: string,
  ppid: number,
  options: { state?: string; pgrp?: number; tpgid?: number } = {},
): string {
  const state = options.state ?? 'S'
  const pgrp = options.pgrp ?? pid
  const tpgid = options.tpgid ?? -1
  return `${pid} (${comm}) ${state} ${ppid} ${pgrp} ${pgrp} 0 ${tpgid} 0 0 0 0`
}

describe('Linux kettu.service cgroup 后台进程检测', () => {
  it('正确解析 cgroup v2 与 v1 的 kettu.service 路径，并拒绝容器根路径或普通登录 scope', () => {
    expect(
      parseServiceCgroup(
        '0::/user.slice/user-1000.slice/user@1000.service/app.slice/kettu.service\n',
      ),
    ).toEqual({
      version: 'v2',
      processPath: '/user.slice/user-1000.slice/user@1000.service/app.slice/kettu.service',
      servicePath: '/user.slice/user-1000.slice/user@1000.service/app.slice/kettu.service',
    })

    expect(
      parseServiceCgroup(
        '1:name=systemd:/user.slice/user-1000.slice/user@1000.service/kettu.service\n2:cpu:/\n',
      ),
    ).toEqual({
      version: 'v1',
      processPath: '/user.slice/user-1000.slice/user@1000.service/kettu.service',
      servicePath: '/user.slice/user-1000.slice/user@1000.service/kettu.service',
    })

    // Docker 容器与非服务 session scope 必须返回 null，防止误扫无关进程。
    expect(parseServiceCgroup('0::/\n')).toBeNull()
    expect(parseServiceCgroup('0::/user.slice/user-1000.slice/session-3.scope\n')).toBeNull()
  })

  it('在非 Linux 或非 service 模式下安全返回空结果', async () => {
    await expect(
      detectServiceCgroupProcesses({
        platform: 'darwin',
        daemonPid: 100,
        service: true,
        terminalHostPid: 200,
      }),
    ).resolves.toEqual({ inServiceCgroup: false, processes: [] })

    await expect(
      detectServiceCgroupProcesses({
        platform: 'linux',
        daemonPid: 100,
        service: false,
        terminalHostPid: 200,
      }),
    ).resolves.toEqual({ inServiceCgroup: false, processes: [] })
  })

  it('精准检出 setsid/nohup 及关闭终端后残留于 kettu.service cgroup 内的后台进程，且排除 Kettu 内部宿主树', async () => {
    const cgPath = '/user.slice/user-1000.slice/user@1000.service/app.slice/kettu.service'
    const files: Record<string, string> = {
      '/proc/100/cgroup': `0::${cgPath}\n`,
      [`/sys/fs/cgroup${cgPath}/cgroup.procs`]: [
        '100', // daemon
        '110', // agent-host
        '111', // claude mcp server under agent-host
        '120', // remote-host
        '130', // terminal-host
        '131', // idle shell under terminal-host
        '200', // setsid nohup sleep 7777 (reparented to systemd --user pid 50)
        '210', // detached wrapper sh -c "python3 server.py" (reparented to pid 50)
        '211', // child of 210, should fold into root 210
        '220', // zombie process, must ignore
      ].join('\n'),
      '/proc/100/stat': statLine(100, 'node', 50),
      '/proc/100/cmdline': 'node\0/opt/kettu/daemon/main.cjs\0run\0',
      '/proc/110/stat': statLine(110, 'node', 100),
      '/proc/110/cmdline': 'node\0/opt/kettu/daemon/agent-host.cjs\0',
      '/proc/111/stat': statLine(111, 'node', 110),
      '/proc/111/cmdline': 'node\0/opt/mcp/server.js\0',
      '/proc/120/stat': statLine(120, 'node', 100),
      '/proc/120/cmdline': 'node\0/opt/kettu/daemon/remote-host.cjs\0',
      '/proc/130/stat': statLine(130, 'node', 100),
      '/proc/130/cmdline': 'node\0/opt/kettu/daemon/terminal-host.cjs\0',
      '/proc/131/stat': statLine(131, 'bash', 130),
      '/proc/131/cmdline': '/bin/bash\0',
      '/proc/200/stat': statLine(200, 'sleep', 50),
      '/proc/200/cmdline': 'sleep\x007777\x00',
      '/proc/210/stat': statLine(210, 'sh', 50),
      '/proc/210/cmdline': '/bin/sh\0-c\0python3 server.py\0',
      '/proc/211/stat': statLine(211, 'python3', 210),
      '/proc/211/cmdline': 'python3\0server.py\0',
      '/proc/220/stat': statLine(220, 'old', 50, { state: 'Z' }),
      '/proc/220/cmdline': '',
    }

    const result = await detectServiceCgroupProcesses({
      platform: 'linux',
      daemonPid: 100,
      service: true,
      terminalHostPid: 130,
      terminalHostCovered: true,
      fs: makeMockFs(files),
    })

    expect(result).toEqual({
      inServiceCgroup: true,
      processes: [
        { id: 'cgroup:200', projectPath: '', title: 'sleep 7777', pid: 200, background: true },
        {
          id: 'cgroup:210',
          projectPath: '',
          title: 'sh -c python3 server.py',
          pid: 210,
          background: true,
        },
      ],
    })
  })

  it('当 /sys/fs/cgroup 不可读且 terminal-host 未覆盖时，回退扫描 /proc 并排除空 shell 与调用方 CLI 自身', async () => {
    const cgPath = '/user.slice/user-1000.slice/user@1000.service/kettu.service'
    const files: Record<string, string> = {
      '/proc/100/cgroup': `0::${cgPath}\n`,
      '/proc/100/stat': statLine(100, 'node', 50),
      '/proc/100/cmdline': 'node\0/home/me/daemon/main.cjs\0run\0',
      '/proc/130/cgroup': `0::${cgPath}\n`,
      '/proc/130/stat': statLine(130, 'node', 100),
      '/proc/130/cmdline': 'node\0/home/me/daemon/terminal-host.cjs\0',
      '/proc/131/cgroup': `0::${cgPath}\n`,
      '/proc/131/stat': statLine(131, 'bash', 130, { pgrp: 131, tpgid: 140 }),
      '/proc/131/cmdline': '/bin/bash\0',
      '/proc/140/cgroup': `0::${cgPath}\n`,
      '/proc/140/stat': statLine(140, 'node', 131, { pgrp: 140, tpgid: 140 }),
      '/proc/140/cmdline': 'node\0/home/me/daemon/main.cjs\0restart\0',
      '/proc/150/cgroup': `0::${cgPath}\n`,
      '/proc/150/stat': statLine(150, 'sleep', 131, { pgrp: 150, tpgid: 140 }),
      '/proc/150/cmdline': 'sleep\x009999\x00',
      '/proc/999/cgroup': '0::/user.slice/user-1000.slice/session-1.scope\n',
      '/proc/999/stat': statLine(999, 'sshd', 1),
      '/proc/999/cmdline': 'sshd\0',
    }
    const dirs: Record<string, string[]> = {
      '/proc': ['100', '130', '131', '140', '150', '999', 'self'],
    }

    const result = await detectServiceCgroupProcesses({
      platform: 'linux',
      daemonPid: 100,
      service: true,
      terminalHostPid: 130,
      terminalHostCovered: false,
      excludePids: [140],
      fs: makeMockFs(files, dirs),
    })

    expect(result).toEqual({
      inServiceCgroup: true,
      processes: [
        { id: 'cgroup:150', projectPath: '', title: 'sleep 9999', pid: 150, background: true },
      ],
    })
  })

  it('mergeBusyTerminals 按 pid 与 id 去重合并终端与 cgroup 结果', () => {
    const merged = mergeBusyTerminals(
      [
        { id: 't1', projectPath: '/repo', title: 'npm test' },
        { id: 't2:bg:200', projectPath: '/repo', title: 'sleep 7777', pid: 200, background: true },
      ],
      [
        { id: 'cgroup:200', projectPath: '', title: 'sleep 7777', pid: 200, background: true },
        { id: 'cgroup:300', projectPath: '', title: 'redis-server', pid: 300, background: true },
      ],
    )
    expect(merged).toEqual([
      { id: 't1', projectPath: '/repo', title: 'npm test' },
      { id: 't2:bg:200', projectPath: '/repo', title: 'sleep 7777', pid: 200, background: true },
      { id: 'cgroup:300', projectPath: '', title: 'redis-server', pid: 300, background: true },
    ])
  })
})
