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
      args: ['-e', 'setInterval(() => {}, 1000)', '--'],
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

  it.skipIf(process.platform === 'win32')(
    'WslKeepalive isolates per-child PID and stop state across overlapping setManagedRun() and stop()/ensure() restarts',
    async () => {
      interface ChildConn {
        pid: number
        socket: net.Socket
        sigtermReceived: Promise<void>
      }
      const readyQueue: ChildConn[] = []
      const sockets = new Set<net.Socket>()
      const waitingResolvers: Array<(conn: ChildConn) => void> = []
      const server = net.createServer((socket) => {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
        let buf = ''
        let resolveSigterm!: () => void
        const sigtermReceived = new Promise<void>((resolve) => {
          resolveSigterm = resolve
        })
        socket.setEncoding('utf8')
        socket.on('data', (chunk) => {
          buf += chunk
          let idx: number
          while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx).trim()
            buf = buf.slice(idx + 1)
            if (line.startsWith('ready:')) {
              const pid = Number(line.slice('ready:'.length))
              const conn: ChildConn = { pid, socket, sigtermReceived }
              const next = waitingResolvers.shift()
              if (next) next(conn)
              else readyQueue.push(conn)
            } else if (line.startsWith('sigterm:')) {
              resolveSigterm()
            }
          }
        })
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
      cleanups.push(async () => {
        for (const s of sockets) {
          if (!s.destroyed) s.end('exit\n')
        }
        await new Promise<void>((resolve) => server.close(() => resolve()))
      })
      const port = (server.address() as net.AddressInfo).port
      const nextConnection = (): Promise<ChildConn> => {
        const queued = readyQueue.shift()
        if (queued) return Promise.resolve(queued)
        return new Promise((resolve) => waitingResolvers.push(resolve))
      }

      // Fake wsl.exe that traps SIGTERM and stays alive until the test releases it via TCP,
      // deterministically reproducing delayed async termination (like Windows taskkill.exe).
      const controlledScript = `
        const net = require('node:net');
        let sock = null;
        process.on('SIGTERM', () => {
          if (sock && !sock.destroyed) sock.write('sigterm:' + process.pid + '\\n');
        });
        sock = net.createConnection({ host: '127.0.0.1', port: ${port} }, () => {
          sock.write('ready:' + process.pid + '\\n');
        });
        let buf = '';
        sock.setEncoding('utf8');
        sock.on('data', (chunk) => {
          buf += chunk;
          if (buf.includes('crash\\n')) process.exit(1);
          if (buf.includes('exit\\n')) process.exit(0);
        });
        sock.on('close', () => process.exit(0));
        sock.on('error', () => process.exit(0));
        setInterval(() => {}, 1000);
      `
      const program: WslProgram = {
        command: process.execPath,
        args: ['-e', controlledScript, '--'],
      }
      const activePids = new Set<number>()
      const pidEvents: Array<{ pid: number; alive: boolean }> = []
      const exits: Array<{ code: number | null; tripped: boolean }> = []
      let nowMs = 1_000

      const keepalive = new WslKeepalive({
        program,
        distro: 'Ubuntu',
        managedRun: false,
        onPid: (pid, alive) => {
          pidEvents.push({ pid, alive })
          if (alive) activePids.add(pid)
          else activePids.delete(pid)
        },
        onUnexpectedExit: (code, tripped) => exits.push({ code, tripped }),
        now: () => nowMs,
        platform: 'linux',
      })
      cleanups.push(() => keepalive.stop())

      // 1. Start initial keepalive child.
      const firstReady = nextConnection()
      keepalive.ensure()
      const first = await firstReady
      await vi.waitFor(() => expect(activePids.has(first.pid)).toBe(true))

      // 2. Switch mode via setManagedRun(true): stop() + ensure() overlap while old child is still alive.
      const secondReady = nextConnection()
      keepalive.setManagedRun(true)
      await first.sigtermReceived
      const second = await secondReady
      await vi.waitFor(() => expect(activePids.has(second.pid)).toBe(true))
      expect(second.pid).not.toBe(first.pid)

      // Release old child AFTER new child has spawned and registered its PID.
      first.socket.write('exit\n')
      await vi.waitFor(() => expect(activePids.has(first.pid)).toBe(false))

      expect([...activePids]).toEqual([second.pid])
      expect(pidEvents).not.toContainEqual({ pid: second.pid, alive: false })
      expect(exits).toEqual([])
      expect(keepalive.active).toBe(true)

      // 3. Repeat overlapping stop() + ensure() WSL_CIRCUIT_MAX_EXITS times; must never trip circuit.
      let current = second
      for (let i = 0; i < WSL_CIRCUIT_MAX_EXITS; i++) {
        nowMs += 500
        const prev = current
        const nextReady = nextConnection()
        keepalive.stop()
        keepalive.ensure()
        await prev.sigtermReceived
        current = await nextReady
        await vi.waitFor(() => expect(activePids.has(current.pid)).toBe(true))
        prev.socket.write('exit\n')
        await vi.waitFor(() => expect(activePids.has(prev.pid)).toBe(false))
      }

      expect([...activePids]).toEqual([current.pid])
      expect(pidEvents).not.toContainEqual({ pid: current.pid, alive: false })
      expect(exits).toEqual([])
      expect(keepalive.active).toBe(true)

      // 4. Genuine unexpected exits must still fire onUnexpectedExit and trip the circuit breaker.
      for (let i = 0; i < WSL_CIRCUIT_MAX_EXITS; i++) {
        nowMs += 1_000
        const crashing = current
        crashing.socket.write('crash\n')
        await vi.waitFor(() => expect(exits.length).toBe(i + 1))
        expect(activePids.has(crashing.pid)).toBe(false)
        if (i + 1 < WSL_CIRCUIT_MAX_EXITS) {
          const respawned = nextConnection()
          keepalive.ensure()
          current = await respawned
          await vi.waitFor(() => expect(activePids.has(current.pid)).toBe(true))
        }
      }

      expect(exits).toEqual([
        { code: 1, tripped: false },
        { code: 1, tripped: false },
        { code: 1, tripped: true },
      ])
      expect(activePids.size).toBe(0)
      expect(keepalive.active).toBe(false)
    },
  )

  it('WslKeepalive handles synchronous stop() + ensure() before initial spawn without corrupting active PID', async () => {
    const activePids = new Set<number>()
    const onUnexpectedExit = vi.fn()
    const sleeper: WslProgram = {
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)', '--'],
    }
    const keepalive = new WslKeepalive({
      program: sleeper,
      distro: 'Ubuntu',
      managedRun: false,
      onPid: (pid, alive) => {
        if (alive) activePids.add(pid)
        else activePids.delete(pid)
      },
      onUnexpectedExit,
      platform: 'linux',
    })
    cleanups.push(() => keepalive.stop())

    keepalive.ensure()
    keepalive.stop()
    keepalive.ensure()

    await vi.waitFor(() => expect(activePids.size).toBe(1))
    await new Promise((r) => setTimeout(r, 100))
    expect(activePids.size).toBe(1)
    expect(keepalive.active).toBe(true)
    expect(onUnexpectedExit).not.toHaveBeenCalled()

    keepalive.stop()
    await vi.waitFor(() => expect(activePids.size).toBe(0))
    expect(onUnexpectedExit).not.toHaveBeenCalled()
  })

  it('WslKeepalive ignores child stderr so heavy managedRun stderr output never blocks', async () => {
    let completed = false
    const server = net.createServer((socket) => {
      socket.setEncoding('utf8')
      socket.on('data', (chunk) => {
        if (chunk.includes('done')) completed = true
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const port = (server.address() as net.AddressInfo).port

    // Write 512 KiB directly to fd 2 (far above the ~64-80 KiB pipe + stream buffer), then signal
    // readiness over loopback and stay alive like a supervised `kettu run` daemon.
    const noisyScript = `
      const fs = require('node:fs');
      const net = require('node:net');
      const chunk = Buffer.alloc(16 * 1024, 0x65);
      for (let i = 0; i < 32; i++) {
        let offset = 0;
        while (offset < chunk.length) {
          offset += fs.writeSync(2, chunk, offset, chunk.length - offset);
        }
      }
      const sock = net.createConnection({ host: '127.0.0.1', port: ${port} }, () => {
        sock.end('done\\n');
      });
      sock.on('error', () => {});
      setInterval(() => {}, 1000);
    `
    const onUnexpectedExit = vi.fn()
    const keepalive = new WslKeepalive({
      program: { command: process.execPath, args: ['-e', noisyScript, '--'] },
      distro: 'Ubuntu',
      managedRun: true,
      onUnexpectedExit,
      platform: 'linux',
    })
    cleanups.push(() => keepalive.stop())

    keepalive.ensure()
    await vi.waitFor(() => expect(completed).toBe(true), { timeout: 5_000 })
    expect(keepalive.active).toBe(true)
    expect(onUnexpectedExit).not.toHaveBeenCalled()
  })

  it('WslKeepalive stopAndWait() awaits child exit before resolving without firing onUnexpectedExit', async () => {
    const activePids = new Set<number>()
    const onUnexpectedExit = vi.fn()
    const sleeper: WslProgram = {
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)', '--'],
    }
    const keepalive = new WslKeepalive({
      program: sleeper,
      distro: 'Ubuntu',
      managedRun: true,
      onPid: (pid, alive) => {
        if (alive) activePids.add(pid)
        else activePids.delete(pid)
      },
      onUnexpectedExit,
      platform: 'linux',
    })
    cleanups.push(() => keepalive.stop())

    keepalive.ensure()
    await vi.waitFor(() => expect(activePids.size).toBe(1))
    await keepalive.stopAndWait(3_000)

    expect(keepalive.active).toBe(false)
    expect(keepalive.hasLiveChildren).toBe(false)
    expect(activePids.size).toBe(0)
    expect(onUnexpectedExit).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === 'win32')(
    'WslKeepalive stopAndWait() waits for delayed exit, awaits prior stop(), and falls back on timeout',
    async () => {
      interface ChildConn {
        pid: number
        socket: net.Socket
        sigtermReceived: Promise<void>
      }
      const readyQueue: ChildConn[] = []
      const sockets = new Set<net.Socket>()
      const waitingResolvers: Array<(conn: ChildConn) => void> = []
      const server = net.createServer((socket) => {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
        let buf = ''
        let resolveSigterm!: () => void
        const sigtermReceived = new Promise<void>((resolve) => {
          resolveSigterm = resolve
        })
        socket.setEncoding('utf8')
        socket.on('data', (chunk) => {
          buf += chunk
          let idx: number
          while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx).trim()
            buf = buf.slice(idx + 1)
            if (line.startsWith('ready:')) {
              const pid = Number(line.slice('ready:'.length))
              const conn: ChildConn = { pid, socket, sigtermReceived }
              const next = waitingResolvers.shift()
              if (next) next(conn)
              else readyQueue.push(conn)
            } else if (line.startsWith('sigterm:')) {
              resolveSigterm()
            }
          }
        })
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
      cleanups.push(async () => {
        for (const s of sockets) {
          if (!s.destroyed) s.end('exit\n')
        }
        await new Promise<void>((resolve) => server.close(() => resolve()))
      })
      const port = (server.address() as net.AddressInfo).port
      const nextConnection = (): Promise<ChildConn> => {
        const queued = readyQueue.shift()
        if (queued) return Promise.resolve(queued)
        return new Promise((resolve) => waitingResolvers.push(resolve))
      }

      const controlledScript = `
        const net = require('node:net');
        let sock = null;
        process.on('SIGTERM', () => {
          if (sock && !sock.destroyed) sock.write('sigterm:' + process.pid + '\\n');
        });
        sock = net.createConnection({ host: '127.0.0.1', port: ${port} }, () => {
          sock.write('ready:' + process.pid + '\\n');
        });
        let buf = '';
        sock.setEncoding('utf8');
        sock.on('data', (chunk) => {
          buf += chunk;
          if (buf.includes('exit\\n')) process.exit(0);
        });
        sock.on('close', () => process.exit(0));
        sock.on('error', () => process.exit(0));
        setInterval(() => {}, 1000);
      `
      const activePids = new Set<number>()
      const onUnexpectedExit = vi.fn()
      const keepalive = new WslKeepalive({
        program: { command: process.execPath, args: ['-e', controlledScript, '--'] },
        distro: 'Ubuntu',
        managedRun: true,
        onPid: (pid, alive) => {
          if (alive) activePids.add(pid)
          else activePids.delete(pid)
        },
        onUnexpectedExit,
        platform: 'linux',
      })
      cleanups.push(() => keepalive.stop())

      // 1. Delayed exit: stopAndWait() must stay pending until the child actually exits.
      const firstReady = nextConnection()
      keepalive.ensure()
      const first = await firstReady
      await vi.waitFor(() => expect(activePids.has(first.pid)).toBe(true))

      let settled = false
      const stopPromise = keepalive.stopAndWait(5_000).then(() => {
        settled = true
      })
      await first.sigtermReceived
      await new Promise((r) => setTimeout(r, 80))
      expect(settled).toBe(false)
      expect(activePids.has(first.pid)).toBe(true)

      first.socket.write('exit\n')
      await stopPromise
      expect(settled).toBe(true)
      expect(activePids.has(first.pid)).toBe(false)
      expect(keepalive.hasLiveChildren).toBe(false)

      // 2. Synchronous stop() followed by stopAndWait() still waits for the already-stopping child.
      const secondReady = nextConnection()
      keepalive.ensure()
      const second = await secondReady
      await vi.waitFor(() => expect(activePids.has(second.pid)).toBe(true))

      keepalive.stop()
      await second.sigtermReceived
      let secondSettled = false
      const waitAfterStop = keepalive.stopAndWait(5_000).then(() => {
        secondSettled = true
      })
      await new Promise((r) => setTimeout(r, 60))
      expect(secondSettled).toBe(false)
      second.socket.write('exit\n')
      await waitAfterStop
      expect(secondSettled).toBe(true)
      expect(activePids.size).toBe(0)

      // 3. Timeout fallback: a child that ignores termination must not hang stopAndWait() forever.
      const thirdReady = nextConnection()
      keepalive.ensure()
      const third = await thirdReady
      await vi.waitFor(() => expect(activePids.has(third.pid)).toBe(true))

      const startedAt = Date.now()
      await keepalive.stopAndWait(120)
      const elapsed = Date.now() - startedAt
      expect(elapsed).toBeGreaterThanOrEqual(90)
      expect(elapsed).toBeLessThan(2_000)
      expect(keepalive.active).toBe(false)
      // Child was still alive when timeout fired; clean it up now and confirm exit bookkeeping.
      expect(keepalive.hasLiveChildren).toBe(true)
      third.socket.write('exit\n')
      await vi.waitFor(() => expect(keepalive.hasLiveChildren).toBe(false))
      expect(activePids.size).toBe(0)
      expect(onUnexpectedExit).not.toHaveBeenCalled()
    },
  )
})
