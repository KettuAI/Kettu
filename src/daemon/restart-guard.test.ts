import { describe, expect, it, vi } from 'vitest'
import { HELP, parseCommand } from './args'
import { ControlError, type DaemonBusyWorkReport, type DaemonStatus } from './control'
import {
  confirmDaemonRestart,
  formatRestartWarning,
  type RestartGuardTerminal,
} from './restart-guard'

const RUNNING_SERVICE: DaemonStatus = {
  version: '0.1.59',
  pid: 1000,
  startedAt: 1,
  stopping: false,
  dataPath: '/tmp/kettu',
  service: true,
  key: { storage: 'file', path: '/tmp/kettu/key', private: true },
  hosts: {
    agent: { state: 'ready', pid: 1001, restarts: 0 },
    terminal: { state: 'ready', pid: 1002, restarts: 0 },
    remote: { state: 'ready', pid: 1003, restarts: 0 },
  },
  connectedDevices: 1,
  direct: null,
}

function makeTerminal(options: { interactive?: boolean; answer?: string | null } = {}) {
  const out: string[] = []
  const err: string[] = []
  const ask = vi.fn(async () => options.answer ?? 'n')
  const terminal: RestartGuardTerminal = {
    write: (text) => out.push(text),
    error: (message) => err.push(message),
    interactive: options.interactive ?? true,
    ask,
  }
  return {
    terminal,
    out: () => out.join(''),
    err: () => err.join('\n'),
    ask,
  }
}

describe('kettu restart / update CLI 参数解析', () => {
  it('支持 restart 与 update 的 --force、-y、--yes 及 --debug 组合', () => {
    expect(parseCommand(['restart'])).toEqual({ kind: 'restart', debug: false, force: false })
    expect(parseCommand(['restart', '--force'])).toEqual({
      kind: 'restart',
      debug: false,
      force: true,
    })
    expect(parseCommand(['restart', '-y', '--debug'])).toEqual({
      kind: 'restart',
      debug: true,
      force: true,
    })
    expect(parseCommand(['update'])).toEqual({ kind: 'update', force: false })
    expect(parseCommand(['update', '--force'])).toEqual({ kind: 'update', force: true })
    expect(parseCommand(['update', '--yes'])).toEqual({ kind: 'update', force: true })
    expect(parseCommand(['status', '--force'])).toEqual({
      kind: 'usage',
      message: "'--force' is only for kettu restart and kettu update",
    })
    expect(HELP).toContain('KillMode=mixed')
    expect(HELP).toContain('--force')
  })
})

describe('confirmDaemonRestart 重启前检测与确认护栏', () => {
  const busyReport: DaemonBusyWorkReport = {
    sessions: [],
    terminals: [
      { id: 't1', projectPath: '/workspace/app', title: 'npm run dev' },
      { id: 'cgroup:7777', projectPath: '', title: 'sleep 7777', pid: 7777, background: true },
    ],
    systemdCgroupKill: true,
  }

  it('无活跃任务时零提示直接放行', async () => {
    const t = makeTerminal()
    const proceed = await confirmDaemonRestart({
      action: 'restart',
      force: false,
      running: RUNNING_SERVICE,
      platform: 'linux',
      callerPid: 5555,
      fetchBusyWork: async () => ({ sessions: [], terminals: [], systemdCgroupKill: true }),
      terminal: t.terminal,
    })
    expect(proceed).toBe(true)
    expect(t.out()).toBe('')
    expect(t.ask).not.toHaveBeenCalled()
  })

  it('传入 --force / -y 时直接跳过确认与检测', async () => {
    const fetchBusyWork = vi.fn(async () => busyReport)
    const t = makeTerminal({ interactive: false })
    const proceed = await confirmDaemonRestart({
      action: 'restart',
      force: true,
      running: RUNNING_SERVICE,
      platform: 'linux',
      callerPid: 5555,
      fetchBusyWork,
      terminal: t.terminal,
    })
    expect(proceed).toBe(true)
    expect(fetchBusyWork).not.toHaveBeenCalled()
    expect(t.ask).not.toHaveBeenCalled()
  })

  it('交互模式下展示活跃终端、cgroup 后台进程与 KillMode=mixed 警示并按用户回答决定是否重启', async () => {
    const cancelledTerm = makeTerminal({ interactive: true, answer: 'n' })
    const cancelled = await confirmDaemonRestart({
      action: 'restart',
      force: false,
      running: RUNNING_SERVICE,
      platform: 'linux',
      callerPid: 5555,
      fetchBusyWork: async (excludePids) => {
        expect(excludePids).toEqual([5555])
        return busyReport
      },
      terminal: cancelledTerm.terminal,
    })
    expect(cancelled).toBe(false)
    expect(cancelledTerm.out()).toContain('npm run dev (app)')
    expect(cancelledTerm.out()).toContain('sleep 7777 (PID 7777, background)')
    expect(cancelledTerm.out()).toContain('KillMode=mixed')
    expect(cancelledTerm.out()).toContain('Restart cancelled.')

    const acceptedTerm = makeTerminal({ interactive: true, answer: 'yes' })
    const accepted = await confirmDaemonRestart({
      action: 'update',
      force: false,
      running: RUNNING_SERVICE,
      platform: 'linux',
      callerPid: 5555,
      fetchBusyWork: async () => busyReport,
      terminal: acceptedTerm.terminal,
    })
    expect(accepted).toBe(true)
    expect(acceptedTerm.ask).toHaveBeenCalledWith(
      'Update and restart the daemon and terminate these processes? [y/N] ',
    )
  })

  it('非交互模式下未传 --force/-y 时拒绝重启并给出明确提示', async () => {
    const t = makeTerminal({ interactive: false })
    const proceed = await confirmDaemonRestart({
      action: 'restart',
      force: false,
      running: RUNNING_SERVICE,
      platform: 'linux',
      callerPid: 5555,
      fetchBusyWork: async () => busyReport,
      terminal: t.terminal,
    })
    expect(proceed).toBe(false)
    expect(t.ask).not.toHaveBeenCalled()
    expect(t.err()).toContain('--force or -y')
    expect(t.out()).toContain('sleep 7777')
  })

  it('旧版 daemon 不支持 busy.get 时在 Linux service 模式下自动回退本地 cgroup 扫描', async () => {
    const t = makeTerminal({ interactive: false })
    const fallbackCgroupScan = vi.fn(async () => ({
      sessions: [],
      terminals: [
        { id: 'cgroup:8888', projectPath: '', title: 'sleep 8888', pid: 8888, background: true },
      ],
      systemdCgroupKill: true,
    }))
    const proceed = await confirmDaemonRestart({
      action: 'restart',
      force: false,
      running: RUNNING_SERVICE,
      platform: 'linux',
      callerPid: 5555,
      fetchBusyWork: async () => {
        throw new ControlError('unknown_method', 'Unknown method "busy.get"')
      },
      fallbackCgroupScan,
      terminal: t.terminal,
    })
    expect(proceed).toBe(false)
    expect(fallbackCgroupScan).toHaveBeenCalledWith(RUNNING_SERVICE, [5555])
    expect(t.out()).toContain('sleep 8888 (PID 8888, background)')
  })

  it('formatRestartWarning 对超长列表截断并显示剩余数量', () => {
    const terminals = Array.from({ length: 12 }, (_, index) => ({
      id: `cgroup:${index + 1}`,
      projectPath: '',
      title: `job-${index + 1}`,
      pid: index + 100,
      background: true,
    }))
    const text = formatRestartWarning('restart', {
      sessions: [],
      terminals,
      systemdCgroupKill: false,
    })
    expect(text).toContain('Background terminal / cgroup processes (12):')
    expect(text).toContain('... and 2 more')
    expect(text).not.toContain('KillMode=mixed')
  })
})
