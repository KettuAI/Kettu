import { describe, expect, it } from 'vitest'
import {
  collectUnixBusyTerminals,
  listLinuxProcesses,
  parseDarwinProcesses,
  parseLinuxProcCmdline,
  parseLinuxProcStat,
  type LinuxProcFs,
  type LiveUnixTerminal,
  type UnixProcess,
} from './unix-busy'

function makeProc(overrides: Partial<UnixProcess> & { pid: number; ppid: number }): UnixProcess {
  return {
    pgrp: overrides.pid,
    tpgid: null,
    state: 'S',
    comm: overrides.argv?.[0] ?? 'proc',
    argv: ['proc'],
    ...overrides,
  }
}

describe('unix-busy 解析与终端后台子进程检测', () => {
  it('正确解析含空格与括号的 Linux /proc/<pid>/stat 与 cmdline', () => {
    const stat = parseLinuxProcStat(
      '4200 (my (worker) 1) S 1000 4200 1000 34816 4200 4194304 100 0 0 0',
      4200,
    )
    expect(stat).toEqual({
      pid: 4200,
      ppid: 1000,
      pgrp: 4200,
      tpgid: 4200,
      state: 'S',
      comm: 'my (worker) 1',
    })
    expect(parseLinuxProcStat('bad line')).toBeNull()
    expect(parseLinuxProcStat('4200 (bash) S 1 2 3', 9999)).toBeNull()
    expect(parseLinuxProcCmdline('/usr/bin/sleep\x007777\x00', 'sleep')).toEqual([
      '/usr/bin/sleep',
      '7777',
    ])
    expect(parseLinuxProcCmdline('', 'sleep')).toEqual(['sleep'])
  })

  it('从模拟 /proc 读取 Linux 进程表并跳过僵尸进程与瞬态消失进程', async () => {
    const files: Record<string, string> = {
      '/proc/100/stat': '100 (bash) S 50 100 100 34816 100 0 0 0 0',
      '/proc/100/cmdline': '/bin/bash\0',
      '/proc/200/stat': '200 (sleep) S 100 200 100 34816 100 0 0 0 0',
      '/proc/200/cmdline': 'sleep\x007777\x00',
      '/proc/201/stat': '201 (defunct) Z 100 201 100 0 -1 0 0 0 0',
    }
    const fs: LinuxProcFs = {
      readdir: async () => ['100', '200', '201', '202', 'self', 'cpuinfo'],
      readFile: async (file) => {
        if (!(file in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return files[file]!
      },
    }
    const list = await listLinuxProcesses(fs)
    expect(list).toHaveLength(2)
    expect(list?.map((row) => row.pid)).toEqual([100, 200])
    expect(list?.[1]?.argv).toEqual(['sleep', '7777'])
  })

  it('解析 macOS ps 输出并过滤僵尸进程', () => {
    const output = [
      '  100    50   100   100 S    -zsh',
      '  200   100   200   100 S    sleep 7777',
      '  201   100   201   100 Z    defunct',
    ].join('\n')
    const rows = parseDarwinProcesses(output)
    expect(rows).toHaveLength(2)
    expect(rows[1]).toMatchObject({
      pid: 200,
      ppid: 100,
      pgrp: 200,
      tpgid: 100,
      argv: ['sleep', '7777'],
    })
  })

  it('检出已回到提示符但仍有后台子进程的终端，且对多层子树仅汇总顶层根进程', () => {
    const terminals: LiveUnixTerminal[] = [
      { id: 't1', projectPath: '/repo/app', title: 'bash', busy: false, shellPid: 1000 },
      { id: 't2', projectPath: '/repo/idle', title: 'zsh', busy: false, shellPid: 2000 },
    ]
    const processes: UnixProcess[] = [
      makeProc({ pid: 1000, ppid: 500, pgrp: 1000, tpgid: 1000, comm: 'bash', argv: ['bash'] }),
      makeProc({
        pid: 1010,
        ppid: 1000,
        pgrp: 1010,
        tpgid: 1000,
        comm: 'sh',
        argv: ['sh', '-c', 'sleep 7777'],
      }),
      makeProc({
        pid: 1011,
        ppid: 1010,
        pgrp: 1010,
        tpgid: 1000,
        comm: 'sleep',
        argv: ['sleep', '7777'],
      }),
      makeProc({
        pid: 1020,
        ppid: 1000,
        pgrp: 1020,
        tpgid: 1000,
        comm: 'python3',
        argv: ['python3', '-m', 'http.server', '8000'],
      }),
      makeProc({ pid: 2000, ppid: 500, pgrp: 2000, tpgid: 2000, comm: 'zsh', argv: ['zsh'] }),
    ]

    const busy = collectUnixBusyTerminals(terminals, processes)
    expect(busy).toEqual([
      {
        id: 't1:bg:1010',
        projectPath: '/repo/app',
        title: 'sh -c sleep 7777',
        pid: 1010,
        background: true,
      },
      {
        id: 't1:bg:1020',
        projectPath: '/repo/app',
        title: 'python3 -m http.server 8000',
        pid: 1020,
        background: true,
      },
    ])
  })

  it('同时存在前台命令与后台作业时不重复汇报前台进程组，且不遗漏后台作业', () => {
    const terminals: LiveUnixTerminal[] = [
      { id: 't1', projectPath: '/repo/app', title: 'vim notes.md', busy: true, shellPid: 1000 },
    ]
    const processes: UnixProcess[] = [
      makeProc({ pid: 1000, ppid: 500, pgrp: 1000, tpgid: 1050, comm: 'bash', argv: ['bash'] }),
      makeProc({
        pid: 1050,
        ppid: 1000,
        pgrp: 1050,
        tpgid: 1050,
        comm: 'vim',
        argv: ['vim', 'notes.md'],
      }),
      makeProc({
        pid: 1060,
        ppid: 1000,
        pgrp: 1060,
        tpgid: 1050,
        comm: 'sleep',
        argv: ['sleep', '7777'],
      }),
    ]

    expect(collectUnixBusyTerminals(terminals, processes)).toEqual([
      { id: 't1', projectPath: '/repo/app', title: 'vim notes.md' },
      {
        id: 't1:bg:1060',
        projectPath: '/repo/app',
        title: 'sleep 7777',
        pid: 1060,
        background: true,
      },
    ])
  })

  it('通过 excludePids 排除在内置终端中执行 kettu restart 的调用方自身，但保留同终端的后台任务', () => {
    const terminals: LiveUnixTerminal[] = [
      { id: 't1', projectPath: '/repo/app', title: 'kettu restart', busy: true, shellPid: 1000 },
    ]
    const processes: UnixProcess[] = [
      makeProc({ pid: 1000, ppid: 500, pgrp: 1000, tpgid: 1100, comm: 'bash', argv: ['bash'] }),
      makeProc({
        pid: 1100,
        ppid: 1000,
        pgrp: 1100,
        tpgid: 1100,
        comm: 'sh',
        argv: ['/bin/sh', '-c', 'kettu restart'],
      }),
      makeProc({
        pid: 1101,
        ppid: 1100,
        pgrp: 1100,
        tpgid: 1100,
        comm: 'node',
        argv: ['node', '/home/me/.local/share/kettu/versions/0.1.59/daemon/main.cjs', 'restart'],
      }),
      makeProc({
        pid: 1200,
        ppid: 1000,
        pgrp: 1200,
        tpgid: 1100,
        comm: 'sleep',
        argv: ['sleep', '7777'],
      }),
    ]

    expect(collectUnixBusyTerminals(terminals, processes, [1101])).toEqual([
      {
        id: 't1:bg:1200',
        projectPath: '/repo/app',
        title: 'sleep 7777',
        pid: 1200,
        background: true,
      },
    ])
  })

  it('进程表不可读（null）时平滑回退至前台 busy 状态', () => {
    const terminals: LiveUnixTerminal[] = [
      { id: 't1', projectPath: '/repo/a', title: 'npm test', busy: true, shellPid: 1000 },
      { id: 't2', projectPath: '/repo/b', title: 'bash', busy: false, shellPid: 2000 },
    ]
    expect(collectUnixBusyTerminals(terminals, null)).toEqual([
      { id: 't1', projectPath: '/repo/a', title: 'npm test' },
    ])
  })
})
