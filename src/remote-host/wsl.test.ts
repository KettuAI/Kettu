import net from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  decodeWslBuffer,
  isWslUnsupportedInstallOutput,
  parseWslSetupReport,
  WSL_CIRCUIT_MAX_EXITS,
  WslForward,
  WslKeepalive,
  wslProblem,
  type WslProgram,
} from './wsl'

describe('remote-host/wsl', () => {
  const cleanups: (() => void | Promise<void>)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('decodes UTF-16LE and UTF-8 wsl.exe buffers and classifies known WSL problems', () => {
    const utf16 = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('There is no distribution with the supplied name.\r\n', 'utf16le'),
    ])
    const text = decodeWslBuffer(utf16)
    expect(text).toBe('There is no distribution with the supplied name.\n')
    expect(wslProblem(text)).toBe('not_found')
    expect(wslProblem('Please create a default UNIX user account')).toBe('uninitialized')
    expect(wslProblem('kettu bridge: cannot reach 127.0.0.1:41234 (ECONNREFUSED)')).toBe('refused')
    expect(isWslUnsupportedInstallOutput('kettu install: The Kettu daemon needs glibc')).toBe(true)
  })

  it('parses systemd flag alongside standard setup report fields', () => {
    const stdout = [
      'kettu-wsl systemd 1',
      'kettu-ssh system Linux x86_64',
      'kettu-ssh version 0.1.70',
      'kettu-ssh host {"publicKey":"AAA=","name":"ubuntu","platform":"linux","version":"0.1.70","port":42222,"service":true}',
    ].join('\n')
    const report = parseWslSetupReport(stdout)
    expect(report.systemd).toBe(true)
    expect(report.system).toEqual({ os: 'Linux', arch: 'x86_64' })
    expect(report.version).toBe('0.1.70')
    expect(report.host?.port).toBe(42222)
    expect(report.service).toBe(true)

    const noSystemd = parseWslSetupReport('kettu-wsl systemd 0\nkettu-ssh system Linux x86_64\n')
    expect(noSystemd.systemd).toBe(false)
    expect(noSystemd.version).toBeNull()
  })

  it('WslForward opens a length-prefixed streamTransport and tracks/untracks child PIDs', async () => {
    const server = net.createServer((socket) => {
      socket.on('data', (chunk) => socket.write(chunk))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const port = (server.address() as net.AddressInfo).port

    // Fake wsl.exe using Node that ignores `-d <distro> --cd ~ -- sh -c <cmd>` and bridges stdio to loopback port.
    const fakeScript = `
      const net = require('node:net');
      const cmd = process.argv[process.argv.length - 1];
      const match = /bridge\\s+(\\d+)/.exec(cmd);
      const sock = net.createConnection({ host: '127.0.0.1', port: Number(match[1]) });
      sock.on('connect', () => {
        process.stdin.pipe(sock);
        sock.pipe(process.stdout);
      });
      sock.on('error', (err) => {
        process.stderr.write('kettu bridge: cannot reach 127.0.0.1:' + match[1] + ' (' + err.code + ')\\n');
        process.exit(1);
      });
    `
    const program: WslProgram = { command: process.execPath, args: ['-e', fakeScript, '--'] }
    const pids: Array<{ pid: number; alive: boolean }> = []
    const forward = new WslForward(program, 'Ubuntu', (pid, alive) => pids.push({ pid, alive }))
    const controller = new AbortController()
    const transport = await forward.connect({ host: '127.0.0.1', port }, controller.signal)
    cleanups.push(() => transport.close())

    const received = new Promise<Uint8Array>((resolve) => {
      transport.onMessage((msg) => resolve(msg))
    })
    const payload = new Uint8Array([1, 2, 3, 4, 5])
    transport.send(payload)
    expect(Array.from(await received)).toEqual([1, 2, 3, 4, 5])

    expect(pids.some((p) => p.alive)).toBe(true)
    transport.close()
  })

  it('WslKeepalive holds handle, stops cleanly, and trips circuit breaker after 3 rapid unexpected exits', async () => {
    const pids: Array<{ pid: number; alive: boolean }> = []
    const exits: Array<{ code: number | null; tripped: boolean }> = []
    let nowMs = 1_000

    // Fake wsl.exe that exits immediately with code 1 to simulate external `wsl --terminate`.
    const immediateExit: WslProgram = { command: process.execPath, args: ['-e', 'process.exit(1)'] }
    const keepalive = new WslKeepalive({
      program: immediateExit,
      distro: 'Kali',
      managedRun: false,
      onPid: (pid, alive) => pids.push({ pid, alive }),
      onUnexpectedExit: (code, tripped) => exits.push({ code, tripped }),
      now: () => nowMs,
      platform: 'linux',
    })

    for (let i = 0; i < WSL_CIRCUIT_MAX_EXITS; i++) {
      nowMs += 1_000
      keepalive.ensure()
      await vi.waitFor(() => expect(exits.length).toBe(i + 1))
    }

    expect(exits.map((e) => e.tripped)).toEqual([false, false, true])
    expect(pids.every((p) => p.pid > 0)).toBe(true)
    // Every spawned PID must also be reported exited.
    const aliveCount = pids.filter((p) => p.alive).length
    const deadCount = pids.filter((p) => !p.alive).length
    expect(deadCount).toBe(aliveCount)
  })

  it('WslKeepalive stop() terminates only its own handle and does not fire onUnexpectedExit', async () => {
    const onUnexpectedExit = vi.fn()
    const sleeper: WslProgram = {
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
    }
    const keepalive = new WslKeepalive({
      program: sleeper,
      distro: 'Ubuntu',
      managedRun: false,
      onUnexpectedExit,
      platform: 'linux',
    })
    keepalive.ensure()
    await vi.waitFor(() => expect(keepalive.active).toBe(true))
    keepalive.stop()
    expect(keepalive.active).toBe(false)
    await new Promise((r) => setTimeout(r, 80))
    expect(onUnexpectedExit).not.toHaveBeenCalled()
  })
})
