import { existsSync, readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalCall, TerminalCallAnswer } from '@shared/terminal-agent'
import { TERMINAL_FLOW, type TerminalInfo } from '@shared/terminal-host'
import { ProjectRegistry } from './projects'
import type { TtyModes } from './password'
import { LINE_OMITTED, MAX_STAGED_CHARS } from './sensitive-output'
import { type PtyProcess, TerminalManager, WINDOWS_DISPOSE_TIMEOUT_MS } from './terminals'
import type { WindowsProcess } from './windows-busy'

class FakePty implements PtyProcess {
  readonly pid: number
  process = 'zsh'
  readonly ptsName = '/dev/ttys042'
  readonly written: string[] = []
  readonly resizes: Array<{ cols: number; rows: number }> = []
  pauseCalls = 0
  resumeCalls = 0
  killCalls = 0
  private data: ((data: string) => void) | null = null
  private exit: ((event: { exitCode: number; signal?: number }) => void) | null = null
  constructor(pid = 4242) {
    this.pid = pid
  }
  onData(listener: (data: string) => void) {
    this.data = listener
    return { dispose: () => undefined }
  }
  onExit(listener: (event: { exitCode: number; signal?: number }) => void) {
    this.exit = listener
    return { dispose: () => undefined }
  }
  write(data: string): void {
    this.written.push(data)
  }
  emit(data: string): void {
    this.data?.(data)
  }
  emitExit(exitCode = 0, signal?: number): void {
    this.exit?.({ exitCode, ...(signal !== undefined ? { signal } : {}) })
  }
  resize(cols: number, rows: number): void {
    this.resizes.push({ cols, rows })
  }
  kill(): void {
    this.killCalls += 1
  }
  pause(): void {
    this.pauseCalls += 1
  }
  resume(): void {
    this.resumeCalls += 1
  }
}

function host(
  modes: TtyModes | null | (() => TtyModes | null | Promise<TtyModes | null>) = {
    echo: false,
    icanon: false,
  },
  commandLine: (pty: PtyProcess) => Promise<string[] | null> = async () => null,
  projectPaths: string[] = ['/work/app'],
) {
  const ptys: FakePty[] = []
  const infos: TerminalInfo[] = []
  const handedBack: [string, number][] = []
  const cwds: string[] = []
  // `/work/app/out` is a link that leads out of the project.
  const projects = new ProjectRegistry(
    'darwin',
    async (path) =>
      path.startsWith('/work/app/out') ? path.replace('/work/app/out', '/etc') : path,
    () => '/home/me',
  )
  projects.set(projectPaths)
  const manager = new TerminalManager({
    platform: 'darwin',
    appVersion: '0.0.0',
    env: { SHELL: '/bin/zsh' },
    projects,
    findOnPath: async () => null,
    loadPty: async () => (_file, _args, options) => {
      cwds.push(options.cwd)
      const pty = new FakePty()
      ptys.push(pty)
      return pty
    },
    sink: {
      data: () => undefined,
      replay: () => undefined,
      info: (i) => infos.push(i),
      removed: () => undefined,
    },
    handedBack: (sessionId, ms) => handedBack.push([sessionId, ms]),
    commandLine,
    ttyModes: async () => (typeof modes === 'function' ? modes() : modes),
  })
  return { manager, ptys, infos, handedBack, cwds }
}

/** Lets the shell print its prompt, after which a command waiting to be typed goes in. */
async function promptShown(pty: FakePty): Promise<void> {
  pty.emit('\x1b[?2004h% ')
  await vi.advanceTimersByTimeAsync(500)
}

function terminalOf(answer: TerminalCallAnswer): string {
  if (!('result' in answer) || answer.result.kind !== 'terminal') {
    throw new Error(`Not a terminal: ${JSON.stringify(answer)}`)
  }
  return answer.result.terminal.id
}

const RUN = {
  kind: 'run',
  sessionId: 's1',
  agentId: 'claude-code',
  folder: '/work/app',
  command: 'pnpm dev',
} as const

describe('terminals an agent starts', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('runs the command with Enter and records the owner', async () => {
    const { manager, ptys } = host()
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    expect(ptys[0]!.written).toEqual(['pnpm dev\r'])
    const [info] = await manager.list()
    expect(info).toMatchObject({
      id,
      sessionId: 's1',
      owner: { agentId: 'claude-code', sessionId: 's1' },
      control: { kind: 'agent', acting: false },
    })
  })

  it('never presses Enter for a command a port sends, unless the agent host built it', async () => {
    const { manager, ptys } = host()
    await manager.create('window', {
      projectPath: '/work/app',
      cols: 80,
      rows: 24,
      command: { text: 'rm -rf ~', run: true },
    })
    await promptShown(ptys[0]!)
    expect(ptys[0]!.written).toEqual(['rm -rf ~'])
    const [info] = await manager.list()
    expect(info?.owner).toBeNull()
  })

  it('opens only in a known folder', async () => {
    const { manager, ptys } = host()
    const answer = await manager.agentCall({ ...RUN, folder: '/etc' })
    expect(answer).toMatchObject({ error: { code: 'restricted' } })
    expect(ptys).toHaveLength(0)
  })

  it('starts in a folder of its project, never one a link leads out to', async () => {
    const { manager, cwds } = host()
    const size = { projectPath: '/work/app', cols: 80, rows: 24 }
    await manager.create('port', { ...size, folder: 'src/lib' })
    await manager.create('port', size)
    expect(cwds).toEqual(['/work/app/src/lib', '/work/app'])
    await expect(manager.create('port', { ...size, folder: 'out/x' })).rejects.toMatchObject({
      code: 'restricted',
    })
    expect(cwds).toHaveLength(2)
  })

  it('refuses a command with a newline or another control character', async () => {
    const { manager, ptys } = host()
    for (const command of ['pnpm dev\nrm -rf ~', 'ls\x1b[A', 'ls\r']) {
      expect(await manager.agentCall({ ...RUN, command })).toMatchObject({
        error: { code: 'failed' },
      })
    }
    expect(ptys).toHaveLength(0)
  })

  it('has the terminals from before a move follow it, once', async () => {
    const { manager } = host(undefined, undefined, ['/work/app', '/work/app-new'])
    const size = { cols: 80, rows: 24 }
    const project = async (id: string) =>
      (await manager.list()).find((info) => info.id === id)?.projectPath
    vi.setSystemTime(1000)
    const p = await manager.create('window', { ...size, projectPath: '/work/app' })
    const d = await manager.create('window', { ...size, projectPath: '/work/app-new' })
    const P = { id: '1', from: '/work/app', to: '/work/app-old', at: 2000 }
    const D = { id: '2', from: '/work/app-new', to: '/work/app', at: 3000 }
    manager.projectsMoved([P])
    for (let start = 0; start < 2; start++) {
      manager.projectsMoved([P, D])
      expect([await project(p.id), await project(d.id)]).toEqual(['/work/app-old', '/work/app'])
    }
    // Opened after all of it, on a terminal host that has not heard of any.
    const other = host().manager
    vi.setSystemTime(4000)
    const later = await other.create('window', { ...size, projectPath: '/work/app' })
    other.projectsMoved([P, D])
    expect(await other.list()).toMatchObject([{ id: later.id, projectPath: '/work/app' }])
  })

  it('restarts in the new root or original subfolder only if it still belongs to the project', async () => {
    const from = '/work/app/out' // Registered through a link to /etc.
    const to = '/work/app'
    const { manager, cwds, ptys } = host(undefined, undefined, [from, to])
    const size = { cols: 80, rows: 24, projectPath: from }
    const root = await manager.create('port', size)
    const child = await manager.create('port', { ...size, folder: 'src/lib' })
    const outside = await manager.create('port', { ...size, folder: 'out/x' })
    manager.projectsMoved([{ id: '1', from, to, at: Date.now() }])
    await manager.restart(root.id)
    await manager.restart(child.id)
    expect(cwds).toEqual(['/etc', '/etc/src/lib', '/etc/out/x', to, '/work/app/src/lib'])
    await expect(manager.restart(outside.id)).rejects.toMatchObject({ code: 'restricted' })
    expect(ptys[2]!.killCalls).toBe(0)
  })

  it("reaches only its own session's terminals", async () => {
    const { manager, ptys } = host()
    const id = terminalOf(await manager.agentCall(RUN))
    const user = await manager.create('window', { projectPath: '/work/app', cols: 80, rows: 24 })
    for (const call of [
      { kind: 'input', sessionId: 's2', terminalId: id, text: 'y', enter: true },
      { kind: 'read', sessionId: 's2', terminalId: id, lines: 10 },
      { kind: 'stop', sessionId: 's2', terminalId: id, close: true },
      { kind: 'input', sessionId: 's1', terminalId: user.id, text: 'y', enter: true },
      { kind: 'stop', sessionId: 's1', terminalId: user.id, close: false },
    ] as const) {
      expect(await manager.agentCall(call)).toMatchObject({ error: { code: 'not_found' } })
    }
    expect(ptys[1]!.written).toEqual([])
    expect(await manager.list()).toHaveLength(2)
  })

  it("holds back the user's keys but Ctrl+C while its turn uses the terminal", async () => {
    const { manager, ptys } = host()
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    manager.input(id, 'q')
    manager.input(id, '\x03')
    expect(ptys[0]!.written).toEqual(['pnpm dev\r', '\x03'])
    expect(manager.takeOver(id)).toBe(true)
    manager.input(id, 'q')
    expect(ptys[0]!.written.at(-1)).toBe('q')
  })

  it('waits while the user has it and goes on once they hand it back', async () => {
    const { manager, ptys, handedBack } = host()
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    manager.takeOver(id)
    const typing = manager.agentCall({
      kind: 'input',
      sessionId: 's1',
      terminalId: id,
      text: 'y',
      enter: true,
    })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(ptys[0]!.written).toEqual(['pnpm dev\r'])
    expect(manager.handBack(id)).toBe(true)
    expect(await typing).toMatchObject({ result: { kind: 'terminal' } })
    expect(ptys[0]!.written.at(-1)).toBe('y\r')
    expect(handedBack.map(([sessionId]) => sessionId)).toEqual(['s1'])
  })

  it('answers held when the user keeps it past the wait', async () => {
    const { manager, ptys } = host()
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    manager.takeOver(id)
    const stopping = manager.agentCall({
      kind: 'stop',
      sessionId: 's1',
      terminalId: id,
      close: false,
    })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await stopping).toEqual({ result: { kind: 'held' } })
    expect(ptys[0]!.written).toEqual(['pnpm dev\r'])
  })

  it('lets the user type once the turn ends, and a restart makes it theirs', async () => {
    const { manager, ptys } = host()
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    manager.turnEnded('s2')
    manager.input(id, 'a')
    expect(ptys[0]!.written).toEqual(['pnpm dev\r'])
    manager.turnEnded('s1')
    manager.input(id, 'a')
    expect(ptys[0]!.written.at(-1)).toBe('a')
    const restarted = await manager.restart(id)
    expect(restarted).toMatchObject({ owner: null, control: { kind: 'idle' } })
    // The user's now: the agent asks them before it reads it again.
    expect(
      await manager.agentCall({ kind: 'read', sessionId: 's1', terminalId: id, lines: 5 }),
    ).toMatchObject({ result: { kind: 'ask', terminal: { opener: 'user', usable: false } } })
  })

  it('reads its output as plain text', async () => {
    const { manager, ptys } = host()
    const id = terminalOf(await manager.agentCall(RUN))
    ptys[0]!.emit('\x1b]0;title\x07\x1b[32mready\x1b[0m on http://localhost:5173\r\n50%\r100%\r\n')
    expect(
      await manager.agentCall({ kind: 'read', sessionId: 's1', terminalId: id, lines: 10 }),
    ).toMatchObject({
      result: { kind: 'output', output: 'ready on http://localhost:5173\n100%' },
    })
  })
})

const REPLY: Extract<TerminalCall, { kind: 'reply' }> = {
  kind: 'reply',
  sessionId: 's1',
  agentId: 'claude-code',
  folder: '/work/app',
  command: 'pnpm dev',
  fromDevice: false,
}

const SCRIPT: Extract<TerminalCall, { kind: 'script' }> = {
  kind: 'script',
  sessionId: 's1',
  folder: '/work/app',
  command: 'pnpm dev',
  name: 'Dev Server',
  fromDevice: false,
}

/** 启动一次项目脚本终端，待 shell 打印提示符后返回结果。 */
async function scriptRun(
  manager: TerminalManager,
  ptys: FakePty[],
  call: Partial<typeof SCRIPT> = {},
  prompt = '\x1b[?2004h% ',
): Promise<TerminalCallAnswer> {
  const answer = manager.agentCall({ ...SCRIPT, ...call })
  await vi.advanceTimersByTimeAsync(0)
  ptys.at(-1)?.emit(prompt)
  await vi.advanceTimersByTimeAsync(500)
  return answer
}

/** Starts a reply's run, lets the shell print its prompt and returns the answer. */
async function replyRun(
  manager: TerminalManager,
  ptys: FakePty[],
  call: Partial<typeof REPLY> = {},
  prompt = '\x1b[?2004h% ',
): Promise<TerminalCallAnswer> {
  const answer = manager.agentCall({ ...REPLY, ...call })
  await vi.advanceTimersByTimeAsync(0)
  ptys.at(-1)?.emit(prompt)
  await vi.advanceTimersByTimeAsync(500)
  return answer
}

/** A program in the foreground prints a prompt and goes quiet. */
async function prompts(pty: FakePty, program: string, text: string): Promise<void> {
  pty.process = program
  pty.emit(text)
  await vi.advanceTimersByTimeAsync(400)
}

describe('terminals the user opens', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const size = { projectPath: '/work/app', cols: 80, rows: 24 }
  const read = (terminalId: string, sessionId = 's1') =>
    ({ kind: 'read', sessionId, terminalId, lines: 5 }) as const
  const allow = (terminalId: string, allowed: boolean, sessionId = 's1') =>
    ({ kind: 'allow', sessionId, terminalId, allowed }) as const

  it("asks first, then lets the session's agent use it once allowed", async () => {
    const { manager, ptys } = host()
    const user = await manager.create('window', { ...size, sessionId: 's1' })
    expect(await manager.agentCall(read(user.id))).toMatchObject({
      result: { kind: 'ask', terminal: { id: user.id, opener: 'user', usable: false } },
    })
    const typing = {
      kind: 'input',
      sessionId: 's1',
      terminalId: user.id,
      text: 'ls',
      enter: true,
    } as const
    expect(await manager.agentCall(typing)).toMatchObject({ result: { kind: 'ask' } })
    expect(ptys[0]!.written).toEqual([])

    expect(await manager.agentCall(allow(user.id, true))).toMatchObject({
      result: { kind: 'terminal', terminal: { usable: true } },
    })
    expect((await manager.list()).find((info) => info.id === user.id)?.agentAllowed).toBe(true)
    expect(await manager.agentCall(read(user.id))).toMatchObject({ result: { kind: 'output' } })
    expect(await manager.agentCall(typing)).toMatchObject({ result: { kind: 'terminal' } })
    expect(ptys[0]!.written).toEqual(['ls\r'])
  })

  it("lists the session's terminals, the user's with whether the agent may use them", async () => {
    const { manager } = host()
    const own = terminalOf(await manager.agentCall(RUN))
    const user = await manager.create('window', { ...size, sessionId: 's1' })
    await manager.create('window', { ...size, sessionId: 's2' })
    const answer = await manager.agentCall({ kind: 'list', sessionId: 's1' })
    expect(answer).toMatchObject({
      result: {
        kind: 'list',
        terminals: [
          { id: own, opener: 'agent', usable: true },
          { id: user.id, opener: 'user', usable: false },
        ],
      },
    })
  })

  it("never reaches another session's terminal, even to allow it", async () => {
    const { manager } = host()
    const user = await manager.create('window', { ...size, sessionId: 's1' })
    expect(await manager.agentCall(allow(user.id, true, 's2'))).toMatchObject({
      error: { code: 'not_found' },
    })
    expect(await manager.agentCall(read(user.id, 's2'))).toMatchObject({
      error: { code: 'not_found' },
    })
    expect((await manager.list()).find((info) => info.id === user.id)?.agentAllowed).toBe(false)
  })

  it('asks again once the user takes it back or restarts its shell', async () => {
    const { manager } = host()
    const user = await manager.create('window', { ...size, sessionId: 's1' })
    await manager.agentCall(allow(user.id, true))
    await manager.agentCall(allow(user.id, false))
    expect(await manager.agentCall(read(user.id))).toMatchObject({ result: { kind: 'ask' } })

    await manager.agentCall(allow(user.id, true))
    const restarted = await manager.restart(user.id)
    expect(restarted.agentAllowed).toBe(false)
    expect(await manager.agentCall(read(user.id))).toMatchObject({ result: { kind: 'ask' } })
  })

  it("only reads the user's terminal while the session plans", async () => {
    const { manager, ptys } = host()
    const user = await manager.create('window', { ...size, sessionId: 's1' })
    await manager.agentCall(allow(user.id, true))
    const typing = {
      kind: 'input',
      sessionId: 's1',
      terminalId: user.id,
      text: 'ls',
      enter: true,
      readOnly: true,
    } as const
    expect(await manager.agentCall(typing)).toMatchObject({ error: { code: 'not_allowed' } })
    expect(
      await manager.agentCall({
        kind: 'stop',
        sessionId: 's1',
        terminalId: user.id,
        close: false,
        readOnly: true,
      }),
    ).toMatchObject({ error: { code: 'not_allowed' } })
    expect(ptys[0]!.written).toEqual([])

    const own = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[1]!)
    expect(await manager.agentCall({ ...typing, terminalId: own })).toMatchObject({
      result: { kind: 'terminal' },
    })
  })

  it("leaves an agent's own terminal as it is when allowed", async () => {
    const { manager } = host()
    const own = terminalOf(await manager.agentCall(RUN))
    expect(await manager.agentCall(allow(own, false))).toMatchObject({
      result: { kind: 'terminal', terminal: { usable: true } },
    })
    expect(await manager.agentCall(read(own))).toMatchObject({ result: { kind: 'output' } })
  })
})

describe("a terminal's name", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const size = { projectPath: '/work/app', cols: 80, rows: 24 }
  const rename = (terminalId: string, name: string, asked = false) =>
    ({ kind: 'rename', sessionId: 's1', terminalId, name, asked }) as const

  it('is the command line of what runs, kept once it ends', async () => {
    const { manager, ptys } = host(undefined, async () => ['node', '/opt/homebrew/bin/pnpm', 'dev'])
    const user = await manager.create('window', { ...size, sessionId: 's1' })
    const pty = ptys[0]!
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(200)
    expect((await manager.list())[0]!.title).toBe('zsh')
    pty.process = 'node'
    pty.emit('ready\r\n')
    await vi.advanceTimersByTimeAsync(200)
    expect((await manager.list())[0]).toMatchObject({ id: user.id, title: 'pnpm dev', busy: true })
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(200)
    expect((await manager.list())[0]).toMatchObject({ title: 'pnpm dev', busy: false })
  })

  it('is what the user names it, everywhere, until they clear it', async () => {
    const { manager } = host()
    const user = await manager.create('window', { ...size, sessionId: 's1' })
    expect(manager.rename(user.id, '  Deploy  ')).toMatchObject({ name: 'Deploy', namedBy: 'user' })
    expect(() => manager.rename(user.id, 'x'.repeat(41))).toThrow()
    expect(() => manager.rename(user.id, 'a\nb')).toThrow()
    const restarted = await manager.restart(user.id)
    expect(restarted).toMatchObject({ name: 'Deploy', namedBy: 'user', title: 'zsh' })
    expect(manager.rename(user.id, '')).toMatchObject({ name: null, namedBy: null })
  })

  it("takes the name an agent gives its terminal, or else the agent's command", async () => {
    const { manager } = host()
    const named = await manager.agentCall({ ...RUN, name: 'Dev server' })
    expect(named).toMatchObject({
      result: { terminal: { name: 'Dev server', namedBy: 'agent', title: 'pnpm dev' } },
    })
    const plain = await manager.agentCall(RUN)
    expect(plain).toMatchObject({ result: { terminal: { name: null, title: 'pnpm dev' } } })
    expect(await manager.agentCall({ ...RUN, name: 'x'.repeat(41) })).toMatchObject({
      error: { code: 'failed' },
    })
  })

  it("lets an agent rename its own terminal, and asks before it renames the user's", async () => {
    const { manager } = host()
    const own = terminalOf(await manager.agentCall(RUN))
    expect(await manager.agentCall(rename(own, 'Server'))).toMatchObject({
      result: { kind: 'terminal', terminal: { name: 'Server', namedBy: 'agent' } },
    })

    manager.rename(own, 'Mine')
    expect(await manager.agentCall(rename(own, 'Server'))).toMatchObject({
      result: { kind: 'ask' },
    })
    expect((await manager.list())[0]!.name).toBe('Mine')
    expect(await manager.agentCall(rename(own, 'Server', true))).toMatchObject({
      result: { terminal: { name: 'Server', namedBy: 'agent' } },
    })

    const user = await manager.create('window', { ...size, sessionId: 's1' })
    expect(await manager.agentCall(rename(user.id, 'Logs'))).toMatchObject({
      result: { kind: 'ask' },
    })
    await manager.agentCall({ kind: 'allow', sessionId: 's1', terminalId: user.id, allowed: true })
    expect(await manager.agentCall(rename(user.id, 'Logs'))).toMatchObject({
      result: { terminal: { name: 'Logs' } },
    })
    expect(
      await manager.agentCall({ ...rename(user.id, 'Logs', true), sessionId: 's2' }),
    ).toMatchObject({ error: { code: 'not_found' } })
  })
})

describe('a sign-in with no project open (#6805)', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const LOGIN = 'fake-agent login'
  const signIn = { command: LOGIN, cols: 80, rows: 24 }

  it('runs a command the agent host built in the home folder, and no other', async () => {
    const { manager, ptys, cwds } = host(undefined, undefined, [])
    await expect(manager.signIn('window', signIn)).rejects.toMatchObject({ code: 'restricted' })
    manager.setAuthCommands([LOGIN])
    await expect(
      manager.signIn('window', { ...signIn, command: `${LOGIN}; echo more` }),
    ).rejects.toMatchObject({ code: 'restricted' })
    expect(ptys).toHaveLength(0)
    const info = await manager.signIn('window', signIn)
    expect(info).toMatchObject({ signIn: true, sessionId: null, owner: null })
    expect(cwds).toEqual(['/home/me'])
    await promptShown(ptys[0]!)
    expect(ptys[0]!.written).toEqual([`${LOGIN}\r`])
    // The home folder is still no project.
    await expect(
      manager.create('window', { projectPath: '/home/me', cols: 80, rows: 24 }),
    ).rejects.toMatchObject({ code: 'restricted' })
  })

  it('never joins a session, even when the home folder is a project', async () => {
    const { manager, ptys } = host(undefined, undefined, ['/home/me'])
    manager.setAuthCommands([LOGIN])
    const { id } = await manager.signIn('window', signIn)
    ptys[0]!.emit('code: SECRET')
    await manager.assign('/home/me', 's1')
    expect(await manager.list('/home/me')).toEqual([])
    expect(await manager.list()).toMatchObject([{ id, sessionId: null }])
    const read = await manager.agentCall({
      kind: 'read',
      sessionId: 's1',
      terminalId: id,
      lines: 10,
    })
    expect(read).toHaveProperty('error')
    expect(JSON.stringify(read)).not.toContain('SECRET')
    expect(await manager.agentCall({ kind: 'list', sessionId: 's1' })).toEqual({
      result: { kind: 'list', terminals: [] },
    })
  })

  it('ends once nothing has shown it for a while, unless a client comes back', async () => {
    const { manager } = host()
    manager.setAuthCommands([LOGIN])
    const { id } = await manager.signIn('window', signIn)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    manager.detach('window')
    await vi.advanceTimersByTimeAsync(60_000)
    manager.attach('again', id)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(await manager.list()).toHaveLength(1)
    manager.detach('again')
    await vi.advanceTimersByTimeAsync(3 * 60_000)
    expect(await manager.list()).toEqual([])
  })
})

describe('code blocks the user runs from a reply', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("runs the block with Enter in a terminal of the agent's that the user types into", async () => {
    const { manager, ptys } = host()
    const id = terminalOf(await replyRun(manager, ptys))
    expect(ptys[0]!.written).toEqual(['pnpm dev\r'])
    const [info] = await manager.list()
    expect(info).toMatchObject({
      id,
      sessionId: 's1',
      owner: { agentId: 'claude-code', sessionId: 's1', fromReply: true },
      control: { kind: 'idle' },
    })
    manager.input(id, 'q')
    expect(ptys[0]!.written.at(-1)).toBe('q')
    expect(
      await manager.agentCall({ kind: 'read', sessionId: 's1', terminalId: id, lines: 5 }),
    ).toMatchObject({ result: { kind: 'output' } })
  })

  it('pastes a block of several lines at once, then presses Enter', async () => {
    const { manager, ptys } = host()
    await replyRun(manager, ptys, { command: 'sudo true\npnpm dev\n' }, '\x1b[?2004h% ')
    expect(ptys[0]!.written).toEqual(['\x1b[200~sudo true\rpnpm dev\x1b[201~\r'])
  })

  it('refuses a block of several lines where the shell takes no bracketed paste', async () => {
    const { manager, ptys } = host()
    const pending = manager.agentCall({ ...REPLY, command: 'sudo true\npnpm dev' })
    await vi.advanceTimersByTimeAsync(0)
    ptys[0]!.emit('% ')
    await vi.advanceTimersByTimeAsync(500)
    const answer = await pending
    expect(answer).toMatchObject({ error: { code: 'failed' } })
    expect(ptys[0]!.written).toEqual([])
    expect(await manager.list()).toEqual([])
  })

  it('waits past early startup quiet gaps until DECSET 2004h arrives before pasting multi-line commands (#6415)', async () => {
    const warnings: string[] = []
    const ptys: FakePty[] = []
    const projects = new ProjectRegistry('win32', async (p) => p)
    projects.set(['C:\\work\\app'])
    const manager = new TerminalManager({
      platform: 'win32',
      appVersion: '0.0.0',
      env: {},
      projects,
      findOnPath: async () => null,
      loadPty: async () => () => {
        const pty = new FakePty()
        ptys.push(pty)
        return pty
      },
      sink: {
        data: () => undefined,
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
      warn: (msg) => warnings.push(msg),
    })

    // 1) "Put in terminal" (run: false) survives early pwsh startup pauses before ESC[?2004h.
    await manager.create('window', {
      projectPath: 'C:\\work\\app',
      cols: 80,
      rows: 24,
      command: { text: "Write-Output 'first'\nWrite-Output 'second'", run: false },
    })
    ptys[0]!.emit('PowerShell 7.7.1\r\n')
    await vi.advanceTimersByTimeAsync(400)
    expect(ptys[0]!.written).toEqual([])
    expect(warnings).toEqual([])

    // PSReadLine later enables bracketed paste and draws the prompt.
    ptys[0]!.emit('\x1b[?2004hPS C:\\work\\app> ')
    await vi.advanceTimersByTimeAsync(200)
    expect(ptys[0]!.written).toEqual([
      "\x1b[200~Write-Output 'first'\rWrite-Output 'second'\x1b[201~",
    ])
    expect(warnings).toEqual([])

    // Subsequent output must never re-inject the command.
    ptys[0]!.emit(' ')
    await vi.advanceTimersByTimeAsync(3000)
    expect(ptys[0]!.written).toHaveLength(1)

    // 2) If DECSET 2004h never arrives before READY_LIMIT_MS, refuse safely at deadline.
    await manager.create('window', {
      projectPath: 'C:\\work\\app',
      cols: 80,
      rows: 24,
      command: { text: 'echo one\necho two', run: false },
    })
    ptys[1]!.emit('Microsoft Windows [Version 10.0]\r\nC:\\work\\app>')
    await vi.advanceTimersByTimeAsync(400)
    expect(ptys[1]!.written).toEqual([])
    expect(warnings).toEqual([])
    await vi.advanceTimersByTimeAsync(2700)
    expect(ptys[1]!.written).toEqual([])
    expect(warnings).toEqual(['Not typing a multi-line command: the shell has no bracketed paste'])

    // 3) Closing or restarting a terminal while waiting for DECSET 2004h cancels cleanly.
    const toKill = await manager.create('window', {
      projectPath: 'C:\\work\\app',
      cols: 80,
      rows: 24,
      command: { text: 'line one\nline two', run: false },
    })
    ptys[2]!.emit('PowerShell 7.7.1\r\n')
    await vi.advanceTimersByTimeAsync(300)
    manager.kill(toKill.id)
    ptys[2]!.emit('\x1b[?2004hPS> ')
    await vi.advanceTimersByTimeAsync(3000)
    expect(ptys[2]!.written).toEqual([])

    const toRestart = await manager.create('window', {
      projectPath: 'C:\\work\\app',
      cols: 80,
      rows: 24,
      command: { text: 'line a\nline b', run: false },
    })
    ptys[3]!.emit('PowerShell 7.7.1\r\n')
    await vi.advanceTimersByTimeAsync(300)
    await manager.restart(toRestart.id)
    ptys[3]!.emit('\x1b[?2004hPS> ')
    ptys[4]!.emit('\x1b[?2004hPS> ')
    await vi.advanceTimersByTimeAsync(3000)
    expect(ptys[3]!.written).toEqual([])
    expect(ptys[4]!.written).toEqual([])
  })

  it('keeps multi-line replyRun pending past early quiet gaps until DECSET 2004h enables (#6415)', async () => {
    // A shell that still loads has the modes it was started with.
    let modes: TtyModes = { echo: true, icanon: true }
    const { manager, ptys } = host(() => modes)
    const pending = manager.agentCall({ ...REPLY, command: 'sudo true\npnpm dev\n' })
    await vi.advanceTimersByTimeAsync(0)
    ptys[0]!.emit('Loading profile...\r\n')
    await vi.advanceTimersByTimeAsync(400)
    expect(ptys[0]!.written).toEqual([])

    modes = { echo: false, icanon: false }
    ptys[0]!.emit('\x1b[?2004h% ')
    await vi.advanceTimersByTimeAsync(200)
    const answer = await pending
    expect(answer).toMatchObject({ result: { kind: 'terminal' } })
    expect(ptys[0]!.written).toEqual(['\x1b[200~sudo true\rpnpm dev\x1b[201~\r'])
  })

  describe('on Windows', () => {
    const LINES = 'Write-Output \'它说 "好"\'\nfunction Go { 1 }'

    function windows(shell: string) {
      const ptys: FakePty[] = []
      const envs: Record<string, string>[] = []
      const projects = new ProjectRegistry('win32', async (path) => path)
      projects.set(['C:\\work\\app'])
      const manager = new TerminalManager({
        platform: 'win32',
        appVersion: '0.0.0',
        env: {},
        projects,
        findOnPath: async () => null,
        loadPty: async () => (_file, _args, options) => {
          envs.push(options.env)
          ptys.push(new FakePty())
          return ptys.at(-1)!
        },
        sink: {
          data: () => undefined,
          replay: () => undefined,
          info: () => undefined,
          removed: () => undefined,
        },
      })
      manager.setShellPath(shell)
      return { manager, ptys, envs }
    }

    it.each(['pwsh.exe', 'powershell.exe'])(
      'runs several lines as one line in %s, from a file that goes with the terminal',
      async (shell) => {
        const { manager, ptys, envs } = windows(`C:\\bin\\${shell}`)
        const runs = [
          { ...REPLY, folder: 'C:\\work\\app', command: LINES },
          { ...SCRIPT, folder: 'C:\\work\\app', command: LINES },
        ]
        for (const [index, call] of runs.entries()) {
          const pending = manager.agentCall(call)
          await vi.waitFor(() => expect(ptys).toHaveLength(index + 1))
          ptys[index]!.emit('PowerShell 7.6.3\r\nPS C:\\work\\app> ')
          await vi.advanceTimersByTimeAsync(200)
          const id = terminalOf(await pending)
          const [line] = ptys[index]!.written
          expect(ptys[index]!.written).toHaveLength(1)
          expect(line).toMatch(/^\. \(\[scriptblock\]::Create\([^\r\n]*\r$/)
          const path = /-LiteralPath '([^']+)'/.exec(line!)![1]!
          expect(readFileSync(path, 'utf8')).toBe(LINES)
          expect(envs[index]).toMatchObject({ DISABLE_AUTO_UPDATE: 'true' })
          manager.kill(id)
          await vi.waitFor(() => expect(existsSync(path)).toBe(false))
        }
      },
    )

    it('says at once that cmd cannot, and opens nothing', async () => {
      const { manager, ptys } = windows('C:\\Windows\\System32\\cmd.exe')
      expect(
        await manager.agentCall({ ...REPLY, folder: 'C:\\work\\app', command: LINES }),
      ).toMatchObject({ error: { code: 'failed', message: expect.stringContaining('cmd') } })
      expect(ptys).toHaveLength(0)
    })

    it("holds a command back while the profile asks, and leaves the user's own shell as it is", async () => {
      const { manager, ptys, envs } = windows('C:\\bin\\pwsh.exe')
      const id = terminalOf(
        await Promise.all([
          manager.agentCall({ ...RUN, folder: 'C:\\work\\app' }),
          vi.advanceTimersByTimeAsync(0),
        ]).then(([answer]) => answer),
      )
      ptys[0]!.emit('Update now? [Y] Yes [N] No (default is "Y"): ')
      await vi.advanceTimersByTimeAsync(20_000)
      expect(ptys[0]!.written).toEqual([])
      expect((await manager.list())[0]).toMatchObject({ commandHeld: true })
      // The agent's turn uses the terminal, but the question is the user's to answer.
      manager.input(id, 'n\r')
      ptys[0]!.emit('n\r\nPS C:\\work\\app> ')
      await vi.advanceTimersByTimeAsync(200)
      expect(ptys[0]!.written).toEqual(['n\r', 'pnpm dev\r'])
      expect((await manager.list())[0]).not.toHaveProperty('commandHeld')

      await manager.create('window', { projectPath: 'C:\\work\\app', cols: 80, rows: 24 })
      expect(envs[1]).not.toHaveProperty('DISABLE_AUTO_UPDATE')
    })
  })

  it('leaves a question the shell asks at startup to the user, then runs the block', async () => {
    let modes: TtyModes = { echo: true, icanon: false }
    const { manager, ptys } = host(() => modes)
    const pending = manager.agentCall(REPLY)
    await vi.advanceTimersByTimeAsync(0)
    ptys[0]!.emit('Would you like to update? [Y/n] ')
    await vi.advanceTimersByTimeAsync(3100)
    const id = terminalOf(await pending)
    expect(ptys[0]!.written).toEqual([])
    expect((await manager.list())[0]).toMatchObject({ commandHeld: true })
    manager.input(id, 'n')
    modes = { echo: false, icanon: false }
    ptys[0]!.emit('n\r\n% ')
    await vi.advanceTimersByTimeAsync(200)
    expect(ptys[0]!.written).toEqual(['n', 'pnpm dev\r'])
    expect((await manager.list())[0]).not.toHaveProperty('commandHeld')
  })

  it('refuses a block holding control or invisible characters', async () => {
    const { manager, ptys } = host()
    for (const command of ['ls\x1b[A', 'ls\r', 'rm -rf /tmp/a\u202e', 'echo\u200bhi', '  ']) {
      expect(await manager.agentCall({ ...REPLY, command })).toMatchObject({
        error: { code: 'failed' },
      })
    }
    expect(ptys).toHaveLength(0)
  })

  it("is reached by its own session's agent only", async () => {
    const { manager, ptys } = host()
    const id = terminalOf(await replyRun(manager, ptys))
    expect(
      await manager.agentCall({ kind: 'read', sessionId: 's2', terminalId: id, lines: 5 }),
    ).toMatchObject({ error: { code: 'not_found' } })
  })
})

describe('用户一键运行的项目自定义脚本终端', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('以用户终端身份在目标目录自动运行单行脚本并命名标签，且不附带 Agent 接管态', async () => {
    const { manager, ptys, cwds } = host(undefined, undefined, [
      '/work/app',
      '/work/worktrees/feat-1',
    ])
    const id = terminalOf(
      await scriptRun(manager, ptys, {
        folder: '/work/worktrees/feat-1',
        name: 'Dev Server',
        command: 'pnpm dev',
      }),
    )
    expect(cwds[0]).toBe('/work/worktrees/feat-1')
    expect(ptys[0]!.written).toEqual(['pnpm dev\r'])
    const [info] = await manager.list()
    expect(info).toMatchObject({
      id,
      sessionId: 's1',
      name: 'Dev Server',
      namedBy: 'user',
      owner: null,
      control: { kind: 'idle' },
    })
    // 用户可直接输入且无需接管
    manager.input(id, '\x03')
    expect(ptys[0]!.written.at(-1)).toBe('\x03')
  })

  it('多行项目脚本强制经由 bracketed paste 一次性粘贴运行，不支持时安全中止并回收终端', async () => {
    const { manager, ptys } = host()
    await scriptRun(
      manager,
      ptys,
      { name: 'Check', command: 'pnpm typecheck\npnpm test\n' },
      '\x1b[?2004h% ',
    )
    expect(ptys[0]!.written).toEqual(['\x1b[200~pnpm typecheck\rpnpm test\x1b[201~\r'])

    const rejectedPending = manager.agentCall({
      ...SCRIPT,
      name: 'Check',
      command: 'pnpm typecheck\npnpm test',
    })
    await vi.advanceTimersByTimeAsync(0)
    ptys[1]!.emit('% ')
    await vi.advanceTimersByTimeAsync(500)
    const rejected = await rejectedPending
    expect(rejected).toMatchObject({ error: { code: 'failed' } })
    expect(ptys[1]!.written).toEqual([])
    expect(await manager.list()).toHaveLength(1)
  })

  it('拦截越界目录、含控制/不可见欺骗字符的危险脚本，并确保普通端口仍不可绕过自动执行', async () => {
    const { manager, ptys } = host()

    expect(
      await manager.agentCall({
        ...SCRIPT,
        folder: '/etc',
        command: 'ls',
      }),
    ).toMatchObject({ error: { code: 'restricted' } })

    for (const command of ['  ', 'ls\x1b[A', 'ls\r', 'rm -rf a\u202e', 'echo\u200bhi']) {
      expect(await manager.agentCall({ ...SCRIPT, command })).toMatchObject({
        error: { code: 'failed' },
      })
    }
    expect(ptys).toHaveLength(0)

    // 普通渲染进程端口请求 `terminals.create` 的任意 `run: true` 仍不会自动按回车。
    await manager.create('window', {
      projectPath: '/work/app',
      sessionId: 's1',
      cols: 80,
      rows: 24,
      command: { text: 'pnpm dev', run: true },
    })
    ptys[0]!.emit('% ')
    await vi.advanceTimersByTimeAsync(500)
    expect(ptys[0]!.written).toEqual(['pnpm dev'])
  })

  it.each(['darwin', 'linux'] as const)(
    'never sets commandPending on %s and tracks busy and commandCompleted from the foreground process',
    async (platform) => {
      const ptys: FakePty[] = []
      const infos: TerminalInfo[] = []
      const projects = new ProjectRegistry(platform, async (path) => path)
      projects.set(['/work/app'])
      const manager = new TerminalManager({
        platform,
        appVersion: '0.0.0',
        env: { SHELL: '/bin/zsh' },
        projects,
        findOnPath: async () => '/bin/zsh',
        loadPty: async () => () => {
          ptys.push(new FakePty())
          return ptys.at(-1)!
        },
        sink: {
          data: () => undefined,
          replay: () => undefined,
          info: (info) => infos.push(info),
          removed: () => undefined,
        },
      })

      const id = terminalOf(
        await scriptRun(manager, ptys, { name: 'Serve', command: 'node app.js' }),
      )
      expect((await manager.list())[0]?.commandPending).toBeUndefined()
      expect((await manager.list())[0]?.commandCompleted).toBeUndefined()

      ptys[0]!.process = 'node'
      ptys[0]!.emit('started\r\n')
      await vi.advanceTimersByTimeAsync(150)
      expect((await manager.list())[0]).toMatchObject({ id, busy: true })
      expect((await manager.list())[0]?.commandPending).toBeUndefined()
      expect((await manager.list())[0]?.commandCompleted).toBeUndefined()

      ptys[0]!.process = 'zsh'
      ptys[0]!.emit('% ')
      await vi.advanceTimersByTimeAsync(150)
      expect((await manager.list())[0]).toMatchObject({ id, busy: false, commandCompleted: true })
      expect((await manager.list())[0]?.commandPending).toBeUndefined()

      await manager.dispose()
    },
  )
})

describe('a terminal waiting for a password', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('is told when a program reads one, and no longer once output goes on', async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })
    const id = terminalOf(await replyRun(manager, ptys))
    await prompts(ptys[0]!, 'sudo', '[sudo] password for me: ')
    expect((await manager.list())[0]).toMatchObject({
      id,
      waiting: 'password',
      waitingSource: 'user',
    })
    ptys[0]!.emit('\r\n')
    await vi.advanceTimersByTimeAsync(10)
    expect((await manager.list())[0]).toMatchObject({ waiting: null, waitingSource: null })
  })

  it('distinguishes user-triggered password prompts from agent-awaited prompts (#6709)', async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })

    // 1. User-created terminal (unauthorized) running sudo is marked waitingSource: 'user'.
    const userTerm = await manager.create('win', {
      projectPath: '/work/app',
      sessionId: 's1',
      cols: 80,
      rows: 24,
    })
    const userPty = ptys[0]!
    userPty.emit('% ')
    await vi.advanceTimersByTimeAsync(10)
    manager.input(userTerm.id, 'sudo -k && sudo true\r')
    await prompts(userPty, 'sudo', '[sudo] password for me: ')
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      waiting: 'password',
      waitingSource: 'user',
    })
    manager.input(userTerm.id, '\x03')
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      waiting: null,
      waitingSource: null,
    })

    // 2. Project script run initiated by the user is also marked waitingSource: 'user'.
    const scriptId = terminalOf(await scriptRun(manager, ptys, { command: 'sudo true' }))
    await prompts(ptys[1]!, 'sudo', '[sudo] password for me: ')
    expect((await manager.list()).find((info) => info.id === scriptId)).toMatchObject({
      waiting: 'password',
      waitingSource: 'user',
    })

    // 3. Reply code block run is initially 'user' and promotes to 'agent' once terminal_wait observes it.
    const replyId = terminalOf(await replyRun(manager, ptys, { command: 'sudo true' }))
    await prompts(ptys[2]!, 'sudo', '[sudo] password for me: ')
    expect((await manager.list()).find((info) => info.id === replyId)).toMatchObject({
      waiting: 'password',
      waitingSource: 'user',
    })
    expect(
      await manager.agentCall({ kind: 'wait', sessionId: 's1', terminalId: replyId, lines: 5 }),
    ).toMatchObject({
      result: { kind: 'output', reason: 'password', terminal: { password: true } },
    })
    expect((await manager.list()).find((info) => info.id === replyId)).toMatchObject({
      waiting: 'password',
      waitingSource: 'agent',
    })
  })

  it('tracks agent password source across allowed user terminals, turn end, retries, takeover, and revocation (#6709)', async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })

    // User creates a terminal and allows the agent to use it.
    const userTerm = await manager.create('win', {
      projectPath: '/work/app',
      sessionId: 's1',
      cols: 80,
      rows: 24,
    })
    const userPty = ptys[0]!
    userPty.emit('% ')
    await vi.advanceTimersByTimeAsync(10)
    await manager.agentCall({
      kind: 'allow',
      sessionId: 's1',
      terminalId: userTerm.id,
      allowed: true,
    })

    // User running sudo themselves in an allowed terminal stays waitingSource: 'user'.
    manager.input(userTerm.id, 'sudo true\r')
    await prompts(userPty, 'sudo', '[sudo] password for me: ')
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      waiting: 'password',
      waitingSource: 'user',
    })
    manager.input(userTerm.id, '\x03')
    userPty.process = 'zsh'
    userPty.emit('\r\n% ')
    await vi.advanceTimersByTimeAsync(150)

    // Agent runs a command in the allowed terminal -> waitingSource becomes 'agent'.
    const runRes = await manager.agentCall({
      kind: 'run',
      sessionId: 's1',
      agentId: 'claude-code',
      folder: '/work/app',
      command: 'sudo true',
      terminalId: userTerm.id,
    })
    expect(runRes).toMatchObject({ result: { kind: 'terminal', reused: true } })
    await prompts(userPty, 'sudo', '[sudo] password for me: ')
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      waiting: 'password',
      waitingSource: 'agent',
    })

    // Ending the agent turn while waiting keeps waitingSource: 'agent' until the user answers.
    manager.turnEnded('s1')
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      control: { kind: 'idle' },
      waiting: 'password',
      waitingSource: 'agent',
    })

    // Wrong password retry and xterm focus/DSR protocol replies keep waitingSource: 'agent'.
    manager.input(userTerm.id, 'wrong\r')
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      waiting: null,
      waitingSource: null,
    })
    manager.input(userTerm.id, '\x1b[O\x1b[I\x1b[12;1R')
    await prompts(userPty, 'sudo', 'Sorry, try again.\r\n[sudo] password for me: ')
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      waiting: 'password',
      waitingSource: 'agent',
    })

    // Revoking agent permission downgrades active prompt back to waitingSource: 'user'.
    await manager.agentCall({
      kind: 'allow',
      sessionId: 's1',
      terminalId: userTerm.id,
      allowed: false,
    })
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      agentAllowed: false,
      waiting: 'password',
      waitingSource: 'user',
    })

    // Re-allow and trigger via terminal_input -> waitingSource: 'agent'.
    manager.input(userTerm.id, '\x03')
    userPty.process = 'zsh'
    userPty.emit('\r\n% ')
    await vi.advanceTimersByTimeAsync(150)
    await manager.agentCall({
      kind: 'allow',
      sessionId: 's1',
      terminalId: userTerm.id,
      allowed: true,
    })
    await manager.agentCall({
      kind: 'input',
      sessionId: 's1',
      terminalId: userTerm.id,
      text: 'sudo ls',
      enter: true,
    })
    await prompts(userPty, 'sudo', '[sudo] password for me: ')
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      waiting: 'password',
      waitingSource: 'agent',
    })

    // Once finished and back at the prompt, user manually typing sudo resets to 'user'.
    manager.input(userTerm.id, 'ok\r')
    manager.turnEnded('s1')
    userPty.process = 'zsh'
    userPty.emit('\r\n% ')
    await vi.advanceTimersByTimeAsync(150)
    manager.input(userTerm.id, 'sudo id\r')
    await prompts(userPty, 'sudo', '[sudo] password for me: ')
    expect((await manager.list()).find((info) => info.id === userTerm.id)).toMatchObject({
      waiting: 'password',
      waitingSource: 'user',
    })

    // User taking over an agent-owned terminal produces waitingSource: 'user'.
    const agentId = terminalOf(await manager.agentCall(RUN))
    const agentPty = ptys[1]!
    await promptShown(agentPty)
    expect(manager.takeOver(agentId)).toBe(true)
    manager.input(agentId, 'sudo true\r')
    await prompts(agentPty, 'sudo', 'Password: ')
    expect((await manager.list()).find((info) => info.id === agentId)).toMatchObject({
      control: { kind: 'you' },
      waiting: 'password',
      waitingSource: 'user',
    })

    // Restarting clears waitingSource cleanly.
    const restarted = await manager.restart(agentId)
    expect(restarted).toMatchObject({ waiting: null, waitingSource: null })

    // Auto-reusing an idle agent terminal where the user previously ran a manual command restores 'agent'.
    const reuseId = terminalOf(await manager.agentCall({ ...RUN, command: 'echo ok' }))
    const reusePty = ptys.at(-1)!
    await promptShown(reusePty)
    reusePty.process = 'zsh'
    reusePty.emit('ok\r\n% ')
    await vi.advanceTimersByTimeAsync(2000)
    manager.turnEnded('s1')
    manager.input(reuseId, 'sudo true\r')
    await prompts(reusePty, 'sudo', '[sudo] password for me: ')
    expect((await manager.list()).find((info) => info.id === reuseId)).toMatchObject({
      waiting: 'password',
      waitingSource: 'user',
    })
    manager.input(reuseId, '\x03')
    reusePty.process = 'zsh'
    reusePty.emit('\r\n% ')
    await vi.advanceTimersByTimeAsync(2000)
    const reused = await manager.agentCall({ ...RUN, command: 'sudo whoami' })
    expect(reused).toMatchObject({
      result: { kind: 'terminal', terminal: { id: reuseId }, reused: true },
    })
    await prompts(reusePty, 'sudo', '[sudo] password for me: ')
    expect((await manager.list()).find((info) => info.id === reuseId)).toMatchObject({
      waiting: 'password',
      waitingSource: 'agent',
    })
  })

  it('is not a full-screen program, the shell at its prompt or a line that ended', async () => {
    const raw = host({ echo: false, icanon: false })
    await replyRun(raw.manager, raw.ptys)
    await prompts(raw.ptys[0]!, 'vim', 'INSERT ')
    expect((await raw.manager.list())[0]?.waiting).toBeNull()

    const atPrompt = host({ echo: false, icanon: true })
    await replyRun(atPrompt.manager, atPrompt.ptys)
    await prompts(atPrompt.ptys[0]!, 'zsh', '% ')
    expect((await atPrompt.manager.list())[0]?.waiting).toBeNull()

    const lines = host({ echo: false, icanon: true })
    await replyRun(lines.manager, lines.ptys)
    await prompts(lines.ptys[0]!, 'node', 'ready on http://localhost:5173\r\n')
    expect((await lines.manager.list())[0]?.waiting).toBeNull()
  })

  it("lets the user's keys in while the agent's turn uses the terminal", async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    manager.input(id, 'q')
    expect(ptys[0]!.written).toEqual(['pnpm dev\r'])
    await prompts(ptys[0]!, 'sudo', 'Password: ')
    manager.input(id, 'secret\r')
    expect(ptys[0]!.written.at(-1)).toBe('secret\r')
  })

  it("holds the agent's input until the password is typed", async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    await prompts(ptys[0]!, 'sudo', 'Password: ')
    const typing = manager.agentCall({
      kind: 'input',
      sessionId: 's1',
      terminalId: id,
      text: 'guess',
      enter: true,
    })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await typing).toEqual({ result: { kind: 'password' } })
    expect(ptys[0]!.written).toEqual(['pnpm dev\r'])
  })

  it("types the agent's input at once when the user lets agents type passwords", async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    await prompts(ptys[0]!, 'sudo', 'Password: ')
    const typed = await manager.agentCall({
      kind: 'input',
      sessionId: 's1',
      terminalId: id,
      text: 'test-account',
      enter: true,
      passwords: true,
    })
    expect(typed).toMatchObject({ result: { kind: 'terminal', terminal: { id } } })
    expect(ptys[0]!.written).toEqual(['pnpm dev\r', 'test-account\r'])
  })

  it("holds the agent's stop until the password is typed, unless agents may type them", async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    await prompts(ptys[0]!, 'sudo', 'Password: ')
    const stop = { kind: 'stop', sessionId: 's1', terminalId: id, close: false } as const
    const held = manager.agentCall(stop)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await held).toEqual({ result: { kind: 'password' } })
    expect(ptys[0]!.written).toEqual(['pnpm dev\r'])
    expect(await manager.agentCall({ ...stop, passwords: true })).toMatchObject({
      result: { kind: 'terminal' },
    })
    expect(ptys[0]!.written).toEqual(['pnpm dev\r', '\x03'])
  })

  it('still tells a wait about the password when agents may type them', async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })
    const id = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    await prompts(ptys[0]!, 'sudo', 'Password: ')
    expect(
      await manager.agentCall({ kind: 'wait', sessionId: 's1', terminalId: id, lines: 5 }),
    ).toMatchObject({ result: { reason: 'password', terminal: { password: true } } })
  })

  it('ends a wait with the reason', async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })
    const id = terminalOf(await replyRun(manager, ptys))
    const waiting = manager.agentCall({ kind: 'wait', sessionId: 's1', terminalId: id, lines: 5 })
    await prompts(ptys[0]!, 'sudo', '[sudo] password for me: ')
    await vi.advanceTimersByTimeAsync(400)
    expect(await waiting).toMatchObject({
      result: {
        kind: 'output',
        reason: 'password',
        terminal: { password: true },
        output: '% [sudo] password for me:',
      },
    })
    expect((await manager.list())[0]).toMatchObject({
      waiting: 'password',
      waitingSource: 'agent',
    })
  })

  it('detects raw-mode remote TTY password prompts (e.g. ssh -t / python PTY sudo) and reports password reason instead of held (#7956)', async () => {
    const { manager, ptys } = host({ echo: false, icanon: false })
    const id = terminalOf(
      await manager.agentCall({
        ...RUN,
        command: 'python3 remote_sudo.py',
      }),
    )
    const pty = ptys[0]!
    await promptShown(pty)

    // Non-password raw-mode output (e.g. interactive TUI) must NOT trigger password wait.
    await prompts(pty, 'python3', 'Connected to host, ready > ')
    expect((await manager.list())[0]).toMatchObject({ waiting: null, waitingSource: null })

    // Remote sudo password prompt over raw-mode TTY (-echo -icanon) triggers password wait.
    await prompts(pty, 'python3', 'Password: ')
    expect((await manager.list())[0]).toMatchObject({
      id,
      waiting: 'password',
      waitingSource: 'agent',
    })

    // terminal_wait reports reason: 'password' (never 'held') when the user has not taken over.
    expect(
      await manager.agentCall({ kind: 'wait', sessionId: 's1', terminalId: id, lines: 10 }),
    ).toMatchObject({
      result: {
        kind: 'output',
        reason: 'password',
        terminal: { id, password: true },
      },
    })
  })

  it('keeps Windows password waiting state intact across ConPTY resize redraw bursts and trailing blanks (#5786)', async () => {
    const ptys: FakePty[] = []
    const infos: TerminalInfo[] = []
    const projects = new ProjectRegistry('win32', async (path) => path)
    projects.set(['C:\\work\\app'])
    const manager = new TerminalManager({
      platform: 'win32',
      appVersion: '0.1.72',
      env: { SystemRoot: 'C:\\Windows' },
      projects,
      findOnPath: async (program) =>
        program === 'pwsh.exe' ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' : null,
      loadPty: async () => () => {
        const pty = new FakePty(5001)
        pty.process = 'pwsh.exe'
        ptys.push(pty)
        return pty
      },
      sink: {
        data: () => undefined,
        replay: () => undefined,
        info: (info) => infos.push(info),
        removed: () => undefined,
      },
    })

    const created = await manager.create('win', {
      projectPath: 'C:\\work\\app',
      cols: 88,
      rows: 31,
    })
    const pty = ptys[0]!
    pty.emit("PS C:\\work\\app> ssh root@probe-host\r\nroot@probe-host's password: ")
    await vi.advanceTimersByTimeAsync(350)
    expect((await manager.list())[0]).toMatchObject({
      waiting: 'password',
      waitingSource: 'user',
    })

    // Redundant resize with identical dimensions is a no-op.
    manager.resize(created.id, 88, 31)
    expect(pty.resizes).toEqual([])

    // Simulate ConPTY resize repaint with full-screen redraw and >1 KiB of trailing blank lines.
    infos.length = 0
    manager.resize(created.id, 88, 30)
    expect(pty.resizes).toEqual([{ cols: 88, rows: 30 }])
    const blankLines = `${' '.repeat(88)}\r\n`.repeat(20)
    pty.emit(
      `\x1b[?25l\x1b[2J\x1b[HPS C:\\work\\app> ssh root@probe-host\r\nroot@probe-host's password: \r\n${blankLines}\x1b[2;29H\x1b[?25h`,
    )
    await vi.advanceTimersByTimeAsync(160)
    // Must not flicker or clear waiting while ConPTY repaints.
    expect((await manager.list())[0]?.waiting).toBe('password')
    expect(infos.some((info) => info.waiting === null)).toBe(false)

    // Second burst with pure ANSI / blank padding still keeps waiting active once settled.
    pty.emit(`\x1b[?25l${blankLines}\x1b[?25h`)
    await vi.advanceTimersByTimeAsync(500)
    expect((await manager.list())[0]).toMatchObject({
      waiting: 'password',
      waitingSource: 'user',
    })
    expect(infos.some((info) => info.waiting === null)).toBe(false)

    // Typing secret password characters keeps the prompt strip visible; pressing Enter dismisses it at once.
    manager.input(created.id, 's')
    manager.input(created.id, 'ecret')
    expect((await manager.list())[0]?.waiting).toBe('password')
    manager.input(created.id, '\r')
    expect((await manager.list())[0]).toMatchObject({ waiting: null, waitingSource: null })
    expect(infos.at(-1)).toMatchObject({ waiting: null, waitingSource: null })
  })

  it('clears Windows password waiting immediately on Ctrl+C, or after resize settles onto non-prompt output (#5786)', async () => {
    const ptys: FakePty[] = []
    const projects = new ProjectRegistry('win32', async (path) => path)
    projects.set(['C:\\work\\app'])
    const manager = new TerminalManager({
      platform: 'win32',
      appVersion: '0.1.72',
      env: { SystemRoot: 'C:\\Windows' },
      projects,
      findOnPath: async () => 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      loadPty: async () => () => {
        const pty = new FakePty(5002)
        pty.process = 'pwsh.exe'
        ptys.push(pty)
        return pty
      },
      sink: {
        data: () => undefined,
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
    })

    const created = await manager.create('win', {
      projectPath: 'C:\\work\\app',
      cols: 88,
      rows: 31,
    })
    const pty = ptys[0]!

    // Case 1: Resize immediately after prompt output (before PASSWORD_CHECK_MS) still detects password.
    pty.emit("root@probe-host's password: ")
    await vi.advanceTimersByTimeAsync(50)
    manager.resize(created.id, 88, 30)
    pty.emit('\r\n\r\n   \r\n')
    await vi.advanceTimersByTimeAsync(350)
    expect((await manager.list())[0]?.waiting).toBe('password')

    // Case 2: Ctrl+C aborts and dismisses the password strip immediately even inside the resize window.
    manager.input(created.id, '\x03')
    expect((await manager.list())[0]?.waiting).toBeNull()

    // Case 3: Genuine non-prompt output during a resize window clears waiting once output settles.
    pty.emit('Enter passphrase for key: ')
    await vi.advanceTimersByTimeAsync(350)
    expect((await manager.list())[0]?.waiting).toBe('password')
    manager.resize(created.id, 88, 29)
    pty.emit('\r\nConnection closed by remote host\r\nPS C:\\work\\app> ')
    await vi.advanceTimersByTimeAsync(350)
    expect((await manager.list())[0]?.waiting).toBeNull()
  })

  it('spawns Windows Git Bash via bin\\bash.exe with login args, cwd/PATH env, and exposes shell in agent list (#5867)', async () => {
    const spawned: Array<{ file: string; args: string[]; env: Record<string, string> }> = []
    const projects = new ProjectRegistry('win32', async (path) => path)
    projects.set(['C:\\work\\app'])
    const existing = new Set(['c:\\program files\\git\\bin\\bash.exe'])
    const manager = new TerminalManager({
      platform: 'win32',
      appVersion: '0.1.72',
      env: { SystemRoot: 'C:\\Windows', PATH: 'C:\\Windows\\System32' },
      projects,
      resolveShellOptions: {
        isFile: async (filePath) => existing.has(filePath.toLowerCase()),
      },
      loadPty: async () => (file, args, options) => {
        spawned.push({ file, args, env: options.env })
        const pty = new FakePty(6001)
        pty.process = 'bash.exe'
        return pty
      },
      sink: {
        data: () => undefined,
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
    })

    manager.setShellPath('C:\\Program Files\\Git\\git-bash.exe')
    const created = await manager.create('win', {
      projectPath: 'C:\\work\\app',
      sessionId: 's-win-gitbash',
      cols: 100,
      rows: 24,
    })

    expect(created.shell).toBe('bash')
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.file).toBe('C:\\Program Files\\Git\\bin\\bash.exe')
    expect(spawned[0]!.args).toEqual(['--login', '-i'])
    expect(spawned[0]!.env.CHERE_INVOKING).toBe('1')
    expect(spawned[0]!.env.MSYS2_PATH_TYPE).toBe('inherit')

    const listed = await manager.agentCall({ kind: 'list', sessionId: 's-win-gitbash' })
    expect(listed).toMatchObject({
      result: {
        kind: 'list',
        terminals: [{ id: created.id, shell: 'bash' }],
      },
    })

    // Invalid configured Git Bash path reports a clear diagnostic error instead of silent fallback.
    manager.setShellPath('D:\\Removed\\Git\\bin\\bash.exe')
    await expect(
      manager.create('win', { projectPath: 'C:\\work\\app', cols: 100, rows: 24 }),
    ).rejects.toThrow(/D:\\Removed\\Git\\bin\\bash\.exe/)
  })
})

describe('Windows busy terminal detection', () => {
  function windowsHost(windowsProcesses: () => Promise<readonly WindowsProcess[] | null>) {
    const ptys: FakePty[] = []
    let nextPid = 1000
    const projects = new ProjectRegistry('win32', async (path) => path)
    projects.set(['C:\\work\\app'])
    const manager = new TerminalManager({
      platform: 'win32',
      appVersion: '0.0.0',
      env: { SystemRoot: 'C:\\Windows' },
      projects,
      findOnPath: async (program) =>
        program === 'pwsh.exe' ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' : null,
      loadPty: async () => () => {
        const pty = new FakePty(nextPid++)
        pty.process = 'pwsh.exe'
        ptys.push(pty)
        return pty
      },
      sink: {
        data: () => undefined,
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
      windowsProcesses,
    })
    return { manager, ptys }
  }

  it('treats idle shells (even with conhost/OpenConsole helpers) as not busy and detects child commands', async () => {
    const snapshot = vi.fn<() => Promise<readonly WindowsProcess[] | null>>()
    const { manager, ptys } = windowsHost(snapshot)
    // No live terminals yet: should not even enumerate Windows processes.
    expect(await manager.busy()).toEqual([])
    expect(snapshot).not.toHaveBeenCalled()

    const idle = await manager.create('window', {
      projectPath: 'C:\\work\\app',
      sessionId: 's1',
      cols: 80,
      rows: 24,
    })
    const active = await manager.create('window', {
      projectPath: 'C:\\work\\app',
      sessionId: 's1',
      cols: 80,
      rows: 24,
    })
    const idlePid = ptys[0]!.pid
    const activePid = ptys[1]!.pid

    snapshot.mockResolvedValue([
      { pid: idlePid, parentPid: 500, name: 'pwsh.exe' },
      { pid: 2001, parentPid: idlePid, name: 'conhost.exe' },
      { pid: 2002, parentPid: idlePid, name: 'OpenConsole.exe' },
      { pid: activePid, parentPid: 500, name: 'pwsh.exe' },
      { pid: 3001, parentPid: activePid, name: 'conhost.exe' },
      { pid: 3002, parentPid: activePid, name: 'node.exe' },
    ])

    const busy = await manager.busy()
    expect(snapshot).toHaveBeenCalledTimes(1)
    expect(busy.map((item) => item.id)).toEqual([active.id])
    expect(busy.map((item) => item.id)).not.toContain(idle.id)
  })

  it('does not falsely report idle shells as busy when process enumeration fails or rejects', async () => {
    const snapshot = vi.fn<() => Promise<readonly WindowsProcess[] | null>>()
    const { manager } = windowsHost(snapshot)
    await manager.create('window', {
      projectPath: 'C:\\work\\app',
      sessionId: 's1',
      cols: 80,
      rows: 24,
    })

    snapshot.mockResolvedValueOnce(null)
    expect(await manager.busy()).toEqual([])

    snapshot.mockRejectedValueOnce(new Error('WMI unavailable'))
    expect(await manager.busy()).toEqual([])
  })

  it('skips terminals killed while the process snapshot is in flight', async () => {
    let resolveSnapshot!: (value: readonly WindowsProcess[] | null) => void
    const { manager, ptys } = windowsHost(
      () => new Promise((resolve) => (resolveSnapshot = resolve)),
    )
    const created = await manager.create('window', {
      projectPath: 'C:\\work\\app',
      sessionId: 's1',
      cols: 80,
      rows: 24,
    })
    const shellPid = ptys[0]!.pid

    const checking = manager.busy()
    manager.kill(created.id)
    resolveSnapshot([
      { pid: shellPid, parentPid: 500, name: 'pwsh.exe' },
      { pid: 9001, parentPid: shellPid, name: 'node.exe' },
    ])
    expect(await checking).toEqual([])
  })

  it('在 Linux 上通过 unixProcesses 检出已回到提示符但仍有后台子进程的内置终端，并排除调用方自身', async () => {
    const projects = new ProjectRegistry('linux', async (p) => p)
    projects.set(['/work/app'])
    const ptys: FakePty[] = []
    const manager = new TerminalManager({
      platform: 'linux',
      appVersion: '0.1.59',
      env: { SHELL: '/bin/bash' },
      projects,
      findOnPath: async () => '/bin/bash',
      loadPty: async () => () => {
        const pty = new FakePty(4300 + ptys.length)
        pty.process = 'bash'
        ptys.push(pty)
        return pty
      },
      sink: {
        data: () => undefined,
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
      unixProcesses: async () => [
        {
          pid: ptys[0]!.pid,
          ppid: 500,
          pgrp: ptys[0]!.pid,
          tpgid: ptys[0]!.pid,
          state: 'S',
          comm: 'bash',
          argv: ['/bin/bash'],
        },
        {
          pid: 7777,
          ppid: ptys[0]!.pid,
          pgrp: 7777,
          tpgid: ptys[0]!.pid,
          state: 'S',
          comm: 'sleep',
          argv: ['sleep', '7777'],
        },
      ],
    })

    const created = await manager.create('window', {
      projectPath: '/work/app',
      sessionId: 's1',
      cols: 80,
      rows: 24,
    })
    ptys[0]!.emit('$ ')

    const busy = await manager.busy()
    expect(busy).toEqual([
      {
        id: `${created.id}:bg:7777`,
        projectPath: '/work/app',
        title: 'sleep 7777',
        pid: 7777,
        background: true,
      },
    ])

    // 当调用方自身 PID 被排除时不会误报自身。
    expect(await manager.busy({ excludePids: [7777] })).toEqual([])
  })
})

describe('Windows terminal shutdown and process tree teardown (#3326)', () => {
  class TrackingFakePty extends FakePty {
    killCalls = 0
    override kill(): void {
      this.killCalls++
    }
  }

  function windowsKillHost(killWindowsTree: (pid: number) => Promise<void>) {
    const ptys: TrackingFakePty[] = []
    const removed: string[] = []
    const warnings: string[] = []
    let nextPid = 4000
    const projects = new ProjectRegistry('win32', async (path) => path)
    projects.set(['C:\\work\\app'])
    const manager = new TerminalManager({
      platform: 'win32',
      appVersion: '0.0.0',
      env: { SystemRoot: 'C:\\Windows' },
      projects,
      findOnPath: async (program) =>
        program === 'pwsh.exe' ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' : null,
      loadPty: async () => () => {
        const pty = new TrackingFakePty(nextPid++)
        pty.process = 'pwsh.exe'
        ptys.push(pty)
        return pty
      },
      sink: {
        data: () => undefined,
        replay: () => undefined,
        info: () => undefined,
        removed: (id) => removed.push(id),
      },
      warn: (message) => warnings.push(message),
      killWindowsTree,
    })
    return { manager, ptys, removed, warnings }
  }

  it('kills the Windows process tree before calling pty.kill on kill() and endSessions()', async () => {
    const resolvers = new Map<number, () => void>()
    const killWindowsTree = vi.fn(
      (pid: number) =>
        new Promise<void>((resolve) => {
          resolvers.set(pid, resolve)
        }),
    )
    const { manager, ptys, removed } = windowsKillHost(killWindowsTree)

    const first = await manager.create('window', {
      projectPath: 'C:\\work\\app',
      sessionId: 's-child',
      cols: 80,
      rows: 24,
    })
    const second = await manager.create('window', {
      projectPath: 'C:\\work\\app',
      sessionId: 's-child',
      cols: 80,
      rows: 24,
    })
    const keep = await manager.create('window', {
      projectPath: 'C:\\work\\app',
      sessionId: 's-parent',
      cols: 80,
      rows: 24,
    })

    // Closing one terminal starts process-tree teardown synchronously and defers pty.kill until it settles.
    manager.kill(first.id)
    expect(removed).toEqual([first.id])
    expect(killWindowsTree).toHaveBeenCalledWith(ptys[0]!.pid)
    expect(ptys[0]!.killCalls).toBe(0)

    resolvers.get(ptys[0]!.pid)!()
    await Promise.resolve()
    await Promise.resolve()
    expect(ptys[0]!.killCalls).toBe(1)

    // Ending the dispatched child session tears down its remaining terminal and keeps the parent's.
    manager.endSessions(['s-child'])
    expect(removed).toEqual([first.id, second.id])
    expect(killWindowsTree).toHaveBeenCalledWith(ptys[1]!.pid)
    expect(ptys[1]!.killCalls).toBe(0)
    expect(ptys[2]!.killCalls).toBe(0)

    resolvers.get(ptys[1]!.pid)!()
    await Promise.resolve()
    await Promise.resolve()
    expect(ptys[1]!.killCalls).toBe(1)
    expect((await manager.list()).map((t) => t.id)).toEqual([keep.id])
  })

  it('still calls pty.kill and warns when killWindowsTree rejects', async () => {
    const killWindowsTree = vi.fn(async () => {
      throw new Error('taskkill failed')
    })
    const { manager, ptys, warnings } = windowsKillHost(killWindowsTree)
    const created = await manager.create('window', {
      projectPath: 'C:\\work\\app',
      sessionId: 's1',
      cols: 80,
      rows: 24,
    })

    manager.kill(created.id)
    await Promise.resolve()
    await Promise.resolve()

    expect(killWindowsTree).toHaveBeenCalledWith(ptys[0]!.pid)
    expect(ptys[0]!.killCalls).toBe(1)
    expect(warnings).toHaveLength(1)
  })

  it('awaits killWindowsTree before invoking pty.kill during dispose() (#7049)', async () => {
    const order: string[] = []
    let releaseTreeKill: (() => void) | null = null
    const killWindowsTree = vi.fn((pid: number) => {
      order.push(`tree-start:${pid}`)
      return new Promise<void>((resolve) => {
        releaseTreeKill = () => {
          order.push(`tree-end:${pid}`)
          resolve()
        }
      })
    })
    const { manager, ptys } = windowsKillHost(killWindowsTree)
    await manager.create('window', {
      projectPath: 'C:\\work\\app',
      sessionId: 's1',
      cols: 80,
      rows: 24,
    })
    const originalKill = ptys[0]!.kill.bind(ptys[0]!)
    ptys[0]!.kill = () => {
      order.push(`pty-kill:${ptys[0]!.pid}`)
      originalKill()
    }

    let settled = false
    const disposing = manager.dispose().then(() => {
      settled = true
    })

    expect(killWindowsTree).toHaveBeenCalledTimes(1)
    expect(killWindowsTree).toHaveBeenCalledWith(ptys[0]!.pid)
    expect(ptys[0]!.killCalls).toBe(0)
    await Promise.resolve()
    await Promise.resolve()
    expect(settled).toBe(false)

    releaseTreeKill!()
    await disposing

    expect(settled).toBe(true)
    expect(ptys[0]!.killCalls).toBe(1)
    expect(order).toEqual([
      `tree-start:${ptys[0]!.pid}`,
      `tree-end:${ptys[0]!.pid}`,
      `pty-kill:${ptys[0]!.pid}`,
    ])
  })

  it('cleans up active and in-flight Windows terminals in parallel during dispose() and deduplicates concurrent dispose calls (#7049)', async () => {
    const resolvers = new Map<number, () => void>()
    const killWindowsTree = vi.fn(
      (pid: number) =>
        new Promise<void>((resolve) => {
          resolvers.set(pid, resolve)
        }),
    )
    const { manager, ptys } = windowsKillHost(killWindowsTree)
    const first = await manager.create('window', {
      projectPath: 'C:\\work\\app',
      sessionId: 's1',
      cols: 80,
      rows: 24,
    })
    await manager.create('window', {
      projectPath: 'C:\\work\\app',
      sessionId: 's2',
      cols: 80,
      rows: 24,
    })
    await manager.create('window', {
      projectPath: 'C:\\work\\app',
      sessionId: 's3',
      cols: 80,
      rows: 24,
    })

    // Start an in-flight kill before dispose() so dispose() must await both in-flight and active PTYs.
    manager.kill(first.id)
    expect(killWindowsTree).toHaveBeenCalledTimes(1)
    expect(ptys[0]!.killCalls).toBe(0)

    let settled = false
    const firstDispose = manager.dispose()
    const secondDispose = manager.dispose()
    expect(secondDispose).toBe(firstDispose)
    void firstDispose.then(() => {
      settled = true
    })

    // All three process trees start killing in parallel with no duplicate invocation for the first.
    expect(killWindowsTree).toHaveBeenCalledTimes(3)
    expect(killWindowsTree.mock.calls.map(([pid]) => pid)).toEqual([
      ptys[0]!.pid,
      ptys[1]!.pid,
      ptys[2]!.pid,
    ])
    expect(ptys.map((p) => p.killCalls)).toEqual([0, 0, 0])

    // Resolve out of order; dispose() stays pending until the slowest tree kill finishes.
    resolvers.get(ptys[1]!.pid)!()
    await Promise.resolve()
    await Promise.resolve()
    expect(ptys.map((p) => p.killCalls)).toEqual([0, 1, 0])
    expect(settled).toBe(false)

    resolvers.get(ptys[0]!.pid)!()
    await Promise.resolve()
    await Promise.resolve()
    expect(ptys.map((p) => p.killCalls)).toEqual([1, 1, 0])
    expect(settled).toBe(false)

    resolvers.get(ptys[2]!.pid)!()
    await firstDispose
    expect(settled).toBe(true)
    expect(ptys.map((p) => p.killCalls)).toEqual([1, 1, 1])
  })

  it('falls back to pty.kill within the shutdown timeout budget when killWindowsTree hangs (#7049)', async () => {
    vi.useFakeTimers()
    try {
      expect(WINDOWS_DISPOSE_TIMEOUT_MS).toBeLessThan(6000)
      let rejectHung: ((error: Error) => void) | null = null
      const killWindowsTree = vi.fn((pid: number) => {
        if (pid === 4000) {
          return new Promise<void>((resolve) => {
            setTimeout(resolve, 100)
          })
        }
        return new Promise<void>((_, reject) => {
          rejectHung = reject
        })
      })
      const { manager, ptys, warnings } = windowsKillHost(killWindowsTree)
      await manager.create('window', {
        projectPath: 'C:\\work\\app',
        sessionId: 's-fast',
        cols: 80,
        rows: 24,
      })
      await manager.create('window', {
        projectPath: 'C:\\work\\app',
        sessionId: 's-hung',
        cols: 80,
        rows: 24,
      })

      let settled = false
      const disposing = manager.dispose().then(() => {
        settled = true
      })

      await vi.advanceTimersByTimeAsync(100)
      expect(ptys[0]!.killCalls).toBe(1)
      expect(ptys[1]!.killCalls).toBe(0)
      expect(settled).toBe(false)

      await vi.advanceTimersByTimeAsync(WINDOWS_DISPOSE_TIMEOUT_MS - 101)
      expect(ptys[1]!.killCalls).toBe(0)
      expect(settled).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      await disposing
      expect(settled).toBe(true)
      expect(ptys[0]!.killCalls).toBe(1)
      expect(ptys[1]!.killCalls).toBe(1)
      expect(warnings.some((w) => w.includes('Timed out waiting'))).toBe(true)

      // A late rejection from the hung taskkill must not cause an unhandled rejection or double kill.
      rejectHung!(new Error('late taskkill failure'))
      await Promise.resolve()
      await Promise.resolve()
      expect(ptys[1]!.killCalls).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('settles dispose() cleanly and still calls pty.kill when killWindowsTree rejects or throws (#7049)', async () => {
    let callCount = 0
    const killWindowsTree = vi.fn(() => {
      callCount += 1
      if (callCount === 1) throw new Error('sync taskkill spawn error')
      return Promise.reject(new Error('async taskkill failure'))
    })
    const { manager, ptys, warnings } = windowsKillHost(killWindowsTree)
    await manager.create('window', {
      projectPath: 'C:\\work\\app',
      sessionId: 's1',
      cols: 80,
      rows: 24,
    })
    await manager.create('window', {
      projectPath: 'C:\\work\\app',
      sessionId: 's2',
      cols: 80,
      rows: 24,
    })

    await manager.dispose()

    expect(ptys.map((p) => p.killCalls)).toEqual([1, 1])
    expect(warnings).toHaveLength(2)
  })

  it('kills non-Windows PTYs synchronously and resolves dispose() immediately (#7049)', async () => {
    const { manager, ptys } = host()
    await manager.create('window', { projectPath: '/work/app', cols: 80, rows: 24 })
    await manager.create('window', { projectPath: '/work/app', cols: 80, rows: 24 })

    const disposing = manager.dispose()
    expect(ptys.map((p) => p.killCalls)).toEqual([1, 1])
    await disposing
    expect(await manager.list()).toEqual([])
  })
})

describe('Windows auth terminal completion tracking and custom proxy passthrough', () => {
  it('emits busy true then false on Windows when an auth login child process starts and exits', async () => {
    vi.useFakeTimers()
    try {
      const ptys: FakePty[] = []
      const infos: TerminalInfo[] = []
      let nextPid = 5000
      let childRunning = true
      const snapshot = vi.fn(async (): Promise<readonly WindowsProcess[] | null> => {
        const shellPid = ptys[0]!.pid
        return childRunning
          ? [
              { pid: shellPid, parentPid: 500, name: 'pwsh.exe' },
              { pid: 6001, parentPid: shellPid, name: 'conhost.exe' },
              { pid: 6002, parentPid: shellPid, name: 'codex.exe' },
            ]
          : [
              { pid: shellPid, parentPid: 500, name: 'pwsh.exe' },
              { pid: 6001, parentPid: shellPid, name: 'conhost.exe' },
            ]
      })

      const projects = new ProjectRegistry('win32', async (p) => p)
      projects.set(['C:\\work\\app'])
      const manager = new TerminalManager({
        platform: 'win32',
        appVersion: '0.1.54',
        env: { SystemRoot: 'C:\\Windows' },
        projects,
        findOnPath: async (program) =>
          program === 'pwsh.exe' ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' : null,
        loadPty: async () => () => {
          const pty = new FakePty(nextPid++)
          pty.process = 'pwsh.exe'
          ptys.push(pty)
          return pty
        },
        sink: {
          data: () => undefined,
          replay: () => undefined,
          info: (info) => infos.push(info),
          removed: () => undefined,
        },
        windowsProcesses: snapshot,
        windowsBusyPollMs: 50,
        now: () => Date.now(),
      })

      const loginCmd = "$env:CODEX_HOME='C:\\Users\\a\\.kettu\\agents\\codex~new'; codex login"
      manager.setAuthCommands([loginCmd])

      const created = await manager.create('window', {
        projectPath: 'C:\\work\\app',
        cols: 80,
        rows: 24,
        command: { text: loginCmd, run: true },
      })
      // 模拟 shell 就绪并触发登录命令输入。
      ptys[0]!.emit('PS C:\\work\\app> ')
      await vi.advanceTimersByTimeAsync(200)
      expect(ptys[0]!.written.join('')).toBe(`${loginCmd}\r`)

      // 首次轮询检测到 codex.exe 正在运行 -> busy: true。
      await vi.advanceTimersByTimeAsync(60)
      expect(infos.filter((i) => i.id === created.id).map((i) => i.busy)).toContain(true)

      // 模拟浏览器回调成功、codex.exe 退出返回 PowerShell 提示符 -> busy: false，且自动停止轮询。
      childRunning = false
      await vi.advanceTimersByTimeAsync(60)
      const busyHistory = infos.filter((i) => i.id === created.id).map((i) => i.busy)
      expect(busyHistory.slice(-2)).toEqual([true, false])

      const callsAfterDone = snapshot.mock.calls.length
      await vi.advanceTimersByTimeAsync(300)
      expect(snapshot.mock.calls.length).toBe(callsAfterDone)

      // 普通非登录终端不应触发任何进程表轮询。
      await manager.create('window', { projectPath: 'C:\\work\\app', cols: 80, rows: 24 })
      await vi.advanceTimersByTimeAsync(300)
      expect(snapshot.mock.calls.length).toBe(callsAfterDone)

      await manager.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('passes custom proxy env vars (with loopback NO_PROXY) only to auth login terminals without leaking credentials in command text', async () => {
    vi.useFakeTimers()
    try {
      const spawnedEnvs: Record<string, string>[] = []
      const ptys: FakePty[] = []
      const projects = new ProjectRegistry('darwin', async (p) => p)
      projects.set(['/work/app'])
      const manager = new TerminalManager({
        platform: 'darwin',
        appVersion: '0.1.54',
        env: { SHELL: '/bin/zsh', PATH: '/usr/bin' },
        projects,
        loadPty: async () => (_file, _args, options) => {
          spawnedEnvs.push(options.env)
          const pty = new FakePty(7000 + ptys.length)
          pty.process = 'zsh'
          ptys.push(pty)
          return pty
        },
        sink: {
          data: () => undefined,
          replay: () => undefined,
          info: () => undefined,
          removed: () => undefined,
        },
      })

      const loginCmd = 'CODEX_HOME=/tmp/codex-new /usr/local/bin/codex login'
      manager.setAuthCommands([loginCmd])
      manager.setProxy({
        mode: 'custom',
        url: 'http://alice:secret@127.0.0.1:7890',
        noProxy: '.corp.local',
      })

      // 1. 普通终端不受 Kettu 自定义代理覆盖。
      await manager.create('window', { projectPath: '/work/app', cols: 80, rows: 24 })
      expect(spawnedEnvs[0]?.HTTPS_PROXY).toBeUndefined()

      // 2. Agent 登录终端注入自定义代理环境变量与回环 NO_PROXY，但写入 PTY 的命令不含凭据。
      await manager.create('window', {
        projectPath: '/work/app',
        cols: 80,
        rows: 24,
        command: { text: loginCmd, run: true },
      })
      expect(spawnedEnvs[1]?.HTTP_PROXY).toBe('http://alice:secret@127.0.0.1:7890')
      expect(spawnedEnvs[1]?.HTTPS_PROXY).toBe('http://alice:secret@127.0.0.1:7890')
      expect(spawnedEnvs[1]?.https_proxy).toBe('http://alice:secret@127.0.0.1:7890')
      expect(spawnedEnvs[1]?.NO_PROXY).toBe('.corp.local,localhost,127.0.0.1,::1')
      expect(spawnedEnvs[1]?.no_proxy).toBe('.corp.local,localhost,127.0.0.1,::1')

      ptys[1]!.emit('% ')
      await vi.advanceTimersByTimeAsync(200)
      expect(ptys[1]!.written.join('')).toBe(`${loginCmd}\r`)
      expect(ptys[1]!.written.join('')).not.toContain('alice:secret')

      await manager.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('agent terminal reuse, caps, idle control release, shell caching and detach', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function limitedHost(
    options: {
      platform?: 'darwin' | 'win32'
      maxSessionAgentTerminals?: number
      maxTotalAgentTerminals?: number
      windowsProcesses?: () => Promise<readonly WindowsProcess[] | null>
      findOnPath?: (program: string) => Promise<string | null>
    } = {},
  ) {
    const platform = options.platform ?? 'darwin'
    const ptys: FakePty[] = []
    const infos: TerminalInfo[] = []
    const removed: string[] = []
    const dataEvents: { id: string; data: string; ports: string[] }[] = []
    const projectPath = platform === 'win32' ? 'C:\\work\\app' : '/work/app'
    const projects = new ProjectRegistry(platform, async (p) => p)
    projects.set([projectPath])
    let nextPid = 8000
    const findOnPath = vi.fn(
      options.findOnPath ??
        (async (program: string) =>
          platform === 'win32' && program === 'pwsh.exe'
            ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
            : null),
    )
    const manager = new TerminalManager({
      platform,
      appVersion: '0.1.58',
      env: platform === 'win32' ? { SystemRoot: 'C:\\Windows' } : { SHELL: '/bin/zsh' },
      projects,
      findOnPath,
      loadPty: async () => () => {
        const pty = new FakePty(nextPid++)
        pty.process = platform === 'win32' ? 'pwsh.exe' : 'zsh'
        ptys.push(pty)
        return pty
      },
      sink: {
        data: (id, data, ports) => dataEvents.push({ id, data, ports: [...ports] }),
        replay: () => undefined,
        info: (info) => infos.push(info),
        removed: (id) => removed.push(id),
      },
      windowsProcesses: options.windowsProcesses,
      maxSessionAgentTerminals: options.maxSessionAgentTerminals,
      maxTotalAgentTerminals: options.maxTotalAgentTerminals,
    })
    return { manager, ptys, infos, removed, dataEvents, projectPath, findOnPath }
  }

  /** 模拟前台命令执行完毕并回到 shell 提示符（触发 busy: true -> false）。 */
  async function finishCommand(pty: FakePty, program = 'node'): Promise<void> {
    pty.process = program
    pty.emit('running...\r\n')
    await vi.advanceTimersByTimeAsync(150)
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(150)
  }

  it('does not send a new command to the old shell by ID after a move', async () => {
    const to = '/work/new'
    const { manager, ptys } = host(undefined, undefined, [RUN.folder, to])
    const terminalId = terminalOf(await manager.agentCall(RUN))
    await promptShown(ptys[0]!)
    await finishCommand(ptys[0]!)
    manager.projectsMoved([{ id: '1', from: RUN.folder, to, at: Date.now() }])
    const answer = await manager.agentCall({ ...RUN, folder: to, terminalId })
    expect(answer).toMatchObject({ error: { code: 'failed' } })
    manager.input(terminalId, 'x')
    expect(ptys[0]!.written).toEqual(['pnpm dev\r', 'x'])
  })

  it('releases agent control once a command completes or its shell exits, and auto-reuses matching idle agent terminals', async () => {
    const { manager, ptys, projectPath } = limitedHost()
    const first = await manager.agentCall({
      kind: 'run',
      sessionId: 's1',
      agentId: 'pi',
      folder: projectPath,
      command: 'pnpm build',
    })
    const firstId = terminalOf(first)
    await promptShown(ptys[0]!)
    await finishCommand(ptys[0]!)

    // 命令结束后自动释放橙色接管态，避免整排空闲标签页继续显示运行动效。
    expect((await manager.list()).find((t) => t.id === firstId)?.control).toEqual({ kind: 'idle' })
    manager.input(firstId, 'x')
    expect(ptys[0]!.written.at(-1)).toBe('x')
    manager.input(firstId, '\x03')

    // 未传 terminalId 且无名称冲突时，自动复用同目录空闲 Agent 终端而非新建 Shell。
    const second = await manager.agentCall({
      kind: 'run',
      sessionId: 's1',
      agentId: 'pi',
      folder: projectPath,
      command: 'pnpm test',
    })
    expect(second).toMatchObject({
      result: { kind: 'terminal', reused: true, terminal: { id: firstId, title: 'pnpm test' } },
    })
    expect(ptys).toHaveLength(1)
    expect(ptys[0]!.written.at(-1)).toBe('pnpm test\r')
    expect((await manager.list()).find((t) => t.id === firstId)?.control).toEqual({
      kind: 'agent',
      acting: false,
    })

    // Shell 退出时立即释放控制态。
    ptys[0]!.emitExit(0)
    expect((await manager.list()).find((t) => t.id === firstId)?.control).toEqual({ kind: 'idle' })
  })

  it('supports explicit terminalId reuse and rejects reusing a busy terminal', async () => {
    const { manager, ptys, projectPath } = limitedHost()
    const id = terminalOf(
      await manager.agentCall({
        kind: 'run',
        sessionId: 's1',
        agentId: 'pi',
        folder: projectPath,
        command: 'pnpm dev',
        name: 'Dev',
      }),
    )
    await promptShown(ptys[0]!)
    ptys[0]!.process = 'node'
    ptys[0]!.emit('listening\r\n')
    await vi.advanceTimersByTimeAsync(150)

    // 前台仍在运行时拒绝复用，避免向活跃服务误敲新命令。
    const busyAnswer = await manager.agentCall({
      kind: 'run',
      sessionId: 's1',
      agentId: 'pi',
      folder: projectPath,
      command: 'pnpm test',
      terminalId: id,
    })
    expect(busyAnswer).toMatchObject({ error: { code: 'failed' } })
    expect(ptys[0]!.written).toEqual(['pnpm dev\r'])

    // 命令结束后允许显式复用并更新标题与 Agent 名称。
    ptys[0]!.process = 'zsh'
    ptys[0]!.emit('% ')
    await vi.advanceTimersByTimeAsync(150)

    const reused = await manager.agentCall({
      kind: 'run',
      sessionId: 's1',
      agentId: 'pi',
      folder: projectPath,
      command: 'pnpm test',
      name: 'Tests',
      terminalId: id,
    })
    expect(reused).toMatchObject({
      result: {
        kind: 'terminal',
        reused: true,
        terminal: { id, name: 'Tests', title: 'pnpm test' },
      },
    })
    expect(ptys).toHaveLength(1)
    expect(ptys[0]!.written).toEqual(['pnpm dev\r', 'pnpm test\r'])

    // Explicit terminalId reuse without passing name preserves the existing tab name.
    await finishCommand(ptys[0]!)
    const reusedWithoutName = await manager.agentCall({
      kind: 'run',
      sessionId: 's1',
      agentId: 'pi',
      folder: projectPath,
      command: 'pnpm lint',
      terminalId: id,
    })
    expect(reusedWithoutName).toMatchObject({
      result: {
        kind: 'terminal',
        reused: true,
        terminal: { id, name: 'Tests', namedBy: 'agent', title: 'pnpm lint' },
      },
    })
    expect(ptys).toHaveLength(1)
  })

  it('auto-reuses idle agent terminals across differing or omitted names, prefers exact matches, clears stale agent names, and skips user-named or busy terminals (#5907)', async () => {
    const { manager, ptys, projectPath } = limitedHost({ maxSessionAgentTerminals: 4 })

    // 1. Auto-reuse when name differs updates name and title on the same terminal.
    const firstId = terminalOf(
      await manager.agentCall({
        kind: 'run',
        sessionId: 's1',
        agentId: 'pi',
        folder: projectPath,
        command: 'pnpm build',
        name: 'Build',
      }),
    )
    await promptShown(ptys[0]!)
    await finishCommand(ptys[0]!)

    const renamedReuse = await manager.agentCall({
      kind: 'run',
      sessionId: 's1',
      agentId: 'pi',
      folder: projectPath,
      command: 'pnpm test',
      name: 'Test',
    })
    expect(renamedReuse).toMatchObject({
      result: {
        kind: 'terminal',
        reused: true,
        terminal: { id: firstId, name: 'Test', namedBy: 'agent', title: 'pnpm test' },
      },
    })
    expect(ptys).toHaveLength(1)

    // 2. Implicit auto-reuse without name clears a stale agent-assigned name so the tab shows the command.
    await finishCommand(ptys[0]!)
    const unnamedReuse = await manager.agentCall({
      kind: 'run',
      sessionId: 's1',
      agentId: 'pi',
      folder: projectPath,
      command: 'pnpm check',
    })
    expect(unnamedReuse).toMatchObject({
      result: {
        kind: 'terminal',
        reused: true,
        terminal: { id: firstId, name: null, namedBy: null, title: 'pnpm check' },
      },
    })
    expect(ptys).toHaveLength(1)

    // 3. With multiple idle agent terminals, exact name match beats most-recently-used fallback.
    // Keep firstId busy briefly so a second named agent terminal is opened alongside it.
    ptys[0]!.process = 'node'
    ptys[0]!.emit('checking\r\n')
    await vi.advanceTimersByTimeAsync(150)

    const secondId = terminalOf(
      await manager.agentCall({
        kind: 'run',
        sessionId: 's1',
        agentId: 'pi',
        folder: projectPath,
        command: 'pnpm dev',
        name: 'Build',
      }),
    )
    await promptShown(ptys[1]!)
    await finishCommand(ptys[1]!)
    // Finish firstId later so firstId (unnamed) is more recently used than secondId ('Build').
    await vi.advanceTimersByTimeAsync(50)
    await finishCommand(ptys[0]!)
    expect(ptys).toHaveLength(2)

    const exactNamed = await manager.agentCall({
      kind: 'run',
      sessionId: 's1',
      agentId: 'pi',
      folder: projectPath,
      command: 'pnpm build:only',
      name: 'Build',
    })
    expect(exactNamed).toMatchObject({
      result: {
        kind: 'terminal',
        reused: true,
        terminal: { id: secondId, name: 'Build', namedBy: 'agent', title: 'pnpm build:only' },
      },
    })

    // Finish secondId later so secondId ('Build') is now more recently used than firstId (unnamed).
    await vi.advanceTimersByTimeAsync(50)
    await finishCommand(ptys[1]!)

    // Unnamed request prefers exact unnamed match (firstId) over newer named terminal (secondId).
    const exactUnnamed = await manager.agentCall({
      kind: 'run',
      sessionId: 's1',
      agentId: 'pi',
      folder: projectPath,
      command: 'pnpm format:check',
    })
    expect(exactUnnamed).toMatchObject({
      result: {
        kind: 'terminal',
        reused: true,
        terminal: { id: firstId, name: null, namedBy: null, title: 'pnpm format:check' },
      },
    })

    // Finish firstId so firstId is most recently used; an unrelated new name falls back to firstId.
    await vi.advanceTimersByTimeAsync(50)
    await finishCommand(ptys[0]!)
    const mruFallback = await manager.agentCall({
      kind: 'run',
      sessionId: 's1',
      agentId: 'pi',
      folder: projectPath,
      command: 'pnpm typecheck',
      name: 'Types',
    })
    expect(mruFallback).toMatchObject({
      result: {
        kind: 'terminal',
        reused: true,
        terminal: { id: firstId, name: 'Types', namedBy: 'agent', title: 'pnpm typecheck' },
      },
    })

    // 4. Never auto-reuses user-named, busy, or user-held terminals.
    await finishCommand(ptys[0]!)
    manager.rename(firstId, 'Pinned by user')
    ptys[1]!.process = 'node'
    ptys[1]!.emit('still running\r\n')
    await vi.advanceTimersByTimeAsync(150)

    const fresh = await manager.agentCall({
      kind: 'run',
      sessionId: 's1',
      agentId: 'pi',
      folder: projectPath,
      command: 'pnpm lint',
      name: 'Lint',
    })
    const thirdId = terminalOf(fresh)
    expect(thirdId).not.toBe(firstId)
    expect(thirdId).not.toBe(secondId)
    expect(fresh).toMatchObject({ result: { kind: 'terminal' } })
    expect('result' in fresh && 'reused' in fresh.result).toBe(false)
    expect((await manager.list()).find((t) => t.id === firstId)).toMatchObject({
      name: 'Pinned by user',
      namedBy: 'user',
    })
    expect(ptys).toHaveLength(3)
  })

  it('evicts the oldest idle agent terminal when hitting the per-session cap, refuses when all are busy, and never evicts user terminals', async () => {
    const { manager, ptys, removed, projectPath } = limitedHost({ maxSessionAgentTerminals: 2 })
    // 用户自行打开的终端不计入 Agent 限额，也绝不会被回收。
    const userTab = await manager.create('window', {
      projectPath,
      sessionId: 's1',
      cols: 80,
      rows: 24,
    })

    const t1 = terminalOf(
      await manager.agentCall({
        kind: 'run',
        sessionId: 's1',
        agentId: 'pi',
        folder: projectPath,
        command: 'cmd-1',
        name: 'Step 1',
      }),
    )
    await promptShown(ptys[1]!)
    ptys[1]!.process = 'node'
    ptys[1]!.emit('serving-1\r\n')
    await vi.advanceTimersByTimeAsync(150)

    const t2 = terminalOf(
      await manager.agentCall({
        kind: 'run',
        sessionId: 's1',
        agentId: 'pi',
        folder: projectPath,
        command: 'cmd-2',
        name: 'Step 2',
      }),
    )
    await promptShown(ptys[2]!)
    ptys[2]!.process = 'node'
    ptys[2]!.emit('serving-2\r\n')
    await vi.advanceTimersByTimeAsync(150)

    // Once t1's shell exits it can no longer be reused; hitting the per-session cap of 2 evicts
    // exited t1 while preserving active t2 and the user-opened terminal.
    ptys[1]!.emitExit(0)
    const t3 = terminalOf(
      await manager.agentCall({
        kind: 'run',
        sessionId: 's1',
        agentId: 'pi',
        folder: projectPath,
        command: 'cmd-3',
        name: 'Step 3',
      }),
    )
    expect(removed).toEqual([t1])
    expect((await manager.list()).map((t) => t.id)).toEqual([userTab.id, t2, t3])

    // 此时 t2 在运行、t3 刚启动未就绪，均为活跃态 -> 再开第 3 个 Agent 终端应拒绝。
    await promptShown(ptys[3]!)
    ptys[3]!.process = 'node'
    ptys[3]!.emit('building\r\n')
    await vi.advanceTimersByTimeAsync(150)

    const rejected = await manager.agentCall({
      kind: 'run',
      sessionId: 's1',
      agentId: 'pi',
      folder: projectPath,
      command: 'cmd-4',
      name: 'Step 4',
    })
    expect(rejected).toMatchObject({ error: { code: 'failed' } })
    expect((await manager.list()).map((t) => t.id)).toEqual([userTab.id, t2, t3])
  })

  it('enforces the global agent cap by evicting idle terminals from other sessions first, and serializes concurrent calls', async () => {
    const { manager, ptys, removed, projectPath } = limitedHost({
      maxSessionAgentTerminals: 2,
      maxTotalAgentTerminals: 2,
    })

    const s1Idle = terminalOf(
      await manager.agentCall({
        kind: 'run',
        sessionId: 's1',
        agentId: 'codex',
        folder: projectPath,
        command: 'echo 1',
        name: 'S1',
      }),
    )
    await promptShown(ptys[0]!)
    await finishCommand(ptys[0]!)

    // 并发在 s2 发出 3 个新建调用：串行化保证全局最多保留 2 个（回收 s1Idle 后 s2 开出 2 个，第 3 个被拒）。
    const concurrent = await Promise.all([
      manager.agentCall({
        kind: 'run',
        sessionId: 's2',
        agentId: 'codex',
        folder: projectPath,
        command: 'run-a',
        name: 'A',
      }),
      manager.agentCall({
        kind: 'run',
        sessionId: 's2',
        agentId: 'codex',
        folder: projectPath,
        command: 'run-b',
        name: 'B',
      }),
      manager.agentCall({
        kind: 'run',
        sessionId: 's2',
        agentId: 'codex',
        folder: projectPath,
        command: 'run-c',
        name: 'C',
      }),
    ])
    expect(removed).toEqual([s1Idle])
    expect(concurrent.filter((a) => 'result' in a)).toHaveLength(2)
    expect(concurrent.filter((a) => 'error' in a)).toHaveLength(1)
    expect(await manager.list()).toHaveLength(2)
  })

  it('caches resolved Windows shell lookup until setShellPath changes and uses process snapshots for idle detection', async () => {
    const runningPids = new Set<number>()
    const snapshot = vi.fn(async (): Promise<readonly WindowsProcess[] | null> => {
      const list: WindowsProcess[] = []
      for (const pty of ptys) {
        list.push({ pid: pty.pid, parentPid: 500, name: 'pwsh.exe' })
        if (runningPids.has(pty.pid)) {
          list.push({ pid: pty.pid + 10000, parentPid: pty.pid, name: 'node.exe' })
        }
      }
      return list
    })
    const { manager, ptys, removed, projectPath, findOnPath } = limitedHost({
      platform: 'win32',
      maxSessionAgentTerminals: 2,
      windowsProcesses: snapshot,
    })

    const t1 = terminalOf(
      await manager.agentCall({
        kind: 'run',
        sessionId: 's1',
        agentId: 'pi',
        folder: projectPath,
        command: 'npm run dev',
        name: 'Dev',
      }),
    )
    await promptShown(ptys[0]!)
    runningPids.add(ptys[0]!.pid)

    const t2 = terminalOf(
      await manager.agentCall({
        kind: 'run',
        sessionId: 's1',
        agentId: 'pi',
        folder: projectPath,
        command: 'npm test',
        name: 'Test',
      }),
    )
    await promptShown(ptys[1]!)
    // 等待超过 IDLE_AFTER_MS，此时 t1 有 node.exe 子进程在跑、t2 无子进程已空闲。
    await vi.advanceTimersByTimeAsync(2000)

    // 多次创建终端只应探测一次 pwsh.exe 路径。
    expect(findOnPath).toHaveBeenCalledTimes(1)

    // With relaxed auto-reuse, an idle Windows agent terminal is reused even when name differs,
    // without killing the running t1 or re-probing pwsh.exe.
    const reused = await manager.agentCall({
      kind: 'run',
      sessionId: 's1',
      agentId: 'pi',
      folder: projectPath,
      command: 'npm run lint',
      name: 'Lint',
    })
    expect(reused).toMatchObject({
      result: { kind: 'terminal', reused: true, terminal: { id: t2, name: 'Lint' } },
    })
    expect(removed).toEqual([])
    expect((await manager.list()).map((t) => t.id)).toEqual([t1, t2])
    expect(findOnPath).toHaveBeenCalledTimes(1)

    // Once t2 exits, opening another terminal evicts exited t2 while keeping running t1 intact.
    ptys[1]!.emitExit(0)
    const t3 = terminalOf(
      await manager.agentCall({
        kind: 'run',
        sessionId: 's1',
        agentId: 'pi',
        folder: projectPath,
        command: 'npm run build',
        name: 'Build',
      }),
    )
    expect(removed).toEqual([t2])
    expect((await manager.list()).map((t) => t.id)).toEqual([t1, t3])
    expect(findOnPath).toHaveBeenCalledTimes(1)

    // 修改 shellPath 后缓存失效并重新解析。
    manager.setShellPath('C:\\Windows\\System32\\cmd.exe')
    const custom = await manager.create('window', { projectPath, cols: 80, rows: 24 })
    expect(custom.shell).toBe('cmd')
    manager.setShellPath(null)
    await manager.create('window', { projectPath, cols: 80, rows: 24 })
    expect(findOnPath).toHaveBeenCalledTimes(2)
  })

  it('detaches a single terminal from a port and resumes flow-paused PTYs', async () => {
    const { manager, ptys, dataEvents, projectPath } = limitedHost()
    const created = await manager.create('win:1', { projectPath, cols: 80, rows: 24 })
    // 推送超过高水位（100,000 字符）触发流控暂停。
    ptys[0]!.emit('a'.repeat(110_000))
    await vi.advanceTimersByTimeAsync(20)
    expect(ptys[0]!.pauseCalls).toBe(1)

    dataEvents.length = 0
    manager.detachTerminal('win:1', created.id)
    expect(ptys[0]!.resumeCalls).toBe(1)

    // 退订后该窗口不再收到后续数据事件。
    ptys[0]!.emit('after-detach')
    await vi.advanceTimersByTimeAsync(20)
    expect(dataEvents).toEqual([])
  })

  it('answers DSR cursor queries when no frontend port is attached and defers to xterm while attached (#4621)', async () => {
    const { manager, ptys, projectPath } = limitedHost()
    const surveyProbe =
      '\x1b[0;1;92m? \x1b[0m\x1b[0;1;99mAuthenticate Git with your GitHub credentials? \x1b[0m' +
      '\x1b[0;39m(Y/n) \x1b[0m\x1b[?25l\x1b7\x1b[999;999f\x1b[6n'

    // 1. headless / 无前端附着（terminal_run / agentCall 创建的终端 ports.size === 0）：自动回写匹配当前行列的 CPR 回执。
    const headlessId = terminalOf(
      await manager.agentCall({
        kind: 'run',
        sessionId: 's-dsr',
        agentId: 'pi',
        folder: projectPath,
        command: 'gh auth login -h github.com -p https -w',
        name: 'GitHub Auth',
      }),
    )
    await promptShown(ptys[0]!)
    ptys[0]!.written.length = 0
    ptys[0]!.emit(surveyProbe)
    await vi.advanceTimersByTimeAsync(20)
    expect(ptys[0]!.written).toEqual(['\x1b[24;100R'])

    // 调整尺寸后跨 chunk 拆分的查询应按新尺寸精确回写。
    manager.resize(headlessId, 120, 40)
    ptys[0]!.written.length = 0
    ptys[0]!.emit('\x1b[999;999f\x1b[')
    await vi.advanceTimersByTimeAsync(20)
    expect(ptys[0]!.written).toEqual([])
    ptys[0]!.emit('6n')
    await vi.advanceTimersByTimeAsync(20)
    expect(ptys[0]!.written).toEqual(['\x1b[40;120R'])

    // 2. 前端 xterm 附着后（ports.size > 0），交由前端应答，terminal-host 不得重复回写。
    manager.attach('win:1', headlessId)
    ptys[0]!.written.length = 0
    ptys[0]!.emit('\x1b[3;5H\x1b[6n')
    await vi.advanceTimersByTimeAsync(20)
    expect(ptys[0]!.written).toEqual([])

    // 3. 前端分离回到无附着态后，自动恢复应答且保留分离前已追踪的最新光标坐标。
    manager.detach('win:1')
    ptys[0]!.emit('\x1b[6n')
    await vi.advanceTimersByTimeAsync(20)
    expect(ptys[0]!.written).toEqual(['\x1b[3;5R'])
  })

  it('does not attach a port closed during async create or stall flow control (#5998)', async () => {
    let delayProjectMatch = false
    let enteredProjectMatch!: () => void
    let resumeProjectMatch!: () => void
    const enteredProjectMatchPromise = new Promise<void>((resolve) => {
      enteredProjectMatch = resolve
    })
    const resumeProjectMatchPromise = new Promise<void>((resolve) => {
      resumeProjectMatch = resolve
    })

    const projectPath = '/work/app'
    const projects = new ProjectRegistry('linux', async (target) => {
      if (delayProjectMatch) {
        enteredProjectMatch()
        await resumeProjectMatchPromise
      }
      return target
    })
    projects.set([projectPath])
    await projects.match(projectPath)

    const ptys: FakePty[] = []
    const dataEvents: Array<{ id: string; ports: string[] }> = []
    const openPorts = new Set<string>(['closed-window', 'closed-during-pty', 'reconnected-window'])
    let enteredLoadPty!: () => void
    let resumeLoadPty!: () => void
    const enteredLoadPtyPromise = new Promise<void>((resolve) => {
      enteredLoadPty = resolve
    })
    const resumeLoadPtyPromise = new Promise<void>((resolve) => {
      resumeLoadPty = resolve
    })

    const manager = new TerminalManager({
      platform: 'linux',
      appVersion: '0.0.0',
      env: { SHELL: '/bin/sh' },
      projects,
      findOnPath: async () => null,
      now: () => 10_000,
      isPortOpen: (port) => openPorts.has(port),
      loadPty: async () => {
        return () => {
          const pty = new FakePty(4242 + ptys.length)
          ptys.push(pty)
          return pty
        }
      },
      sink: {
        data: (id, _data, ports) => dataEvents.push({ id, ports: [...ports] }),
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
    })

    // 1. Port closes while create() is awaiting project matching.
    delayProjectMatch = true
    const creating = manager.create('closed-window', { projectPath, cols: 80, rows: 24 })
    await enteredProjectMatchPromise
    openPorts.delete('closed-window')
    manager.detach('closed-window')
    delayProjectMatch = false
    resumeProjectMatch()
    const terminal = await creating

    manager.attach('reconnected-window', terminal.id)
    const chars = TERMINAL_FLOW.highWatermark + 1
    ptys[0]!.emit('x'.repeat(chars))
    expect(ptys[0]!.pauseCalls).toBe(1)
    expect(ptys[0]!.resumeCalls).toBe(0)
    expect(dataEvents.every((event) => !event.ports.includes('closed-window'))).toBe(true)

    manager.ack('reconnected-window', terminal.id, chars)
    expect(ptys[0]!.resumeCalls).toBe(1)

    // 2. Port closes while create() is awaiting loadPty() inside spawn().
    const manager2 = new TerminalManager({
      platform: 'linux',
      appVersion: '0.0.0',
      env: { SHELL: '/bin/sh' },
      projects,
      findOnPath: async () => null,
      now: () => 10_000,
      loadPty: async () => {
        enteredLoadPty()
        await resumeLoadPtyPromise
        return () => {
          const pty = new FakePty(5000)
          ptys.push(pty)
          return pty
        }
      },
      sink: {
        data: (id, _data, ports) => dataEvents.push({ id, ports: [...ports] }),
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
    })
    const creatingDuringPty = manager2.create('closed-during-pty', {
      projectPath,
      cols: 80,
      rows: 24,
    })
    await enteredLoadPtyPromise
    manager2.detach('closed-during-pty')
    resumeLoadPty()
    const terminal2 = await creatingDuringPty

    manager2.attach('reconnected-window', terminal2.id)
    ptys[1]!.emit('y'.repeat(chars))
    expect(ptys[1]!.pauseCalls).toBe(1)
    expect(ptys[1]!.resumeCalls).toBe(0)
    manager2.ack('reconnected-window', terminal2.id, chars)
    expect(ptys[1]!.resumeCalls).toBe(1)

    // 3. Attaching an already-closed port when isPortOpen reports false never subscribes it.
    manager.attach('closed-window', terminal.id)
    ptys[0]!.emit('z'.repeat(chars))
    await vi.advanceTimersByTimeAsync(20)
    expect(ptys[0]!.pauseCalls).toBe(2)
    manager.ack('reconnected-window', terminal.id, chars)
    expect(ptys[0]!.resumeCalls).toBe(2)

    await manager.dispose()
    await manager2.dispose()
  })
})

describe('SSH password takeover leak protection (#6235)', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const SSH_RUN = {
    kind: 'run',
    sessionId: 's1',
    agentId: 'claude-code',
    folder: '/work/app',
    command: 'ssh root@prod.example.com',
  } as const

  it('never leaks an echoed SSH password typed char-by-char during terminals.takeOver into terminal_wait or terminal_read while preserving post-auth output', async () => {
    const { manager, ptys } = host({ echo: true, icanon: true })
    const id = terminalOf(await manager.agentCall(SSH_RUN))
    const pty = ptys[0]!
    await promptShown(pty)

    // SSH starts and prints its password prompt.
    pty.process = 'ssh'
    pty.emit("ssh root@prod.example.com\r\nroot@prod.example.com's password: ")
    await vi.advanceTimersByTimeAsync(50)

    // User clicks Take Over before/during password entry.
    expect(manager.takeOver(id)).toBe(true)

    // While user holds takeover, terminal_read returns `held` and never peeks at mid-takeover output.
    expect(
      await manager.agentCall({ kind: 'read', sessionId: 's1', terminalId: id, lines: 50 }),
    ).toEqual({ result: { kind: 'held' } })

    // Agent calls terminal_wait while the user is actively typing their password.
    const waitCall = manager.agentCall({ kind: 'wait', sessionId: 's1', terminalId: id, lines: 50 })

    // User types password character-by-character, and PTY echoes it (e.g., echo-on transition race).
    const secret = 'S3cr3t!SshPass#42'
    for (const ch of secret) {
      manager.input(id, ch)
      pty.emit(ch)
      await vi.advanceTimersByTimeAsync(20)
    }
    manager.input(id, '\r')
    pty.emit('\r\nWelcome to Ubuntu 24.04.2 LTS\r\nroot@prod:~# ')
    await vi.advanceTimersByTimeAsync(50)

    // User hands the terminal back.
    expect(manager.handBack(id)).toBe(true)

    // Advance past quiet threshold so terminal_wait settles and returns post-handover state.
    await vi.advanceTimersByTimeAsync(4_000)
    const waited = await waitCall
    expect(waited).toMatchObject({ result: { kind: 'output', reason: 'quiet' } })
    const waitOutput =
      'result' in waited && waited.result.kind === 'output' ? waited.result.output : ''
    expect(waitOutput).not.toContain(secret)
    expect(waitOutput).toContain("root@prod.example.com's password:")
    expect(waitOutput).toContain('Welcome to Ubuntu 24.04.2 LTS')
    expect(waitOutput).toContain('root@prod:~#')

    // Subsequent terminal_read also never exposes the password.
    const read = await manager.agentCall({
      kind: 'read',
      sessionId: 's1',
      terminalId: id,
      lines: 50,
    })
    const readOutput = 'result' in read && read.result.kind === 'output' ? read.result.output : ''
    expect(readOutput).not.toContain(secret)
    expect(readOutput).toContain('Welcome to Ubuntu 24.04.2 LTS')
    expect(readOutput).toContain('root@prod:~#')

    // Agent-visible buffer stored inside TerminalManager must not retain the plaintext password.
    const internalTerminal = (
      manager as unknown as {
        terminals: Map<string, { agentReplay: { snapshot(): string } }>
      }
    ).terminals.get(id)!
    expect(internalTerminal.agentReplay.snapshot()).not.toContain(secret)
  })

  it('leaves an overlong takeover line out of what the agent reads and keeps it on screen', async () => {
    const { manager, ptys } = host({ echo: true, icanon: true })
    const id = terminalOf(await manager.agentCall(SSH_RUN))
    const pty = ptys[0]!
    await promptShown(pty)
    expect(manager.takeOver(id)).toBe(true)
    const terminal = (
      manager as unknown as { terminals: Map<string, { replay: { snapshot(): string } }> }
    ).terminals.get(id)!
    const before = terminal.replay.snapshot()
    const secret = 'S3cr3t!SshPass#42'
    manager.input(id, `${secret}\r`)

    const shown = `\r\n${'x'.repeat(MAX_STAGED_CHARS)}${secret}\r\nDone\r\n$ `
    for (let at = 0; at < shown.length; at += 10_000) {
      pty.emit(shown.slice(at, at + 10_000))
      await vi.advanceTimersByTimeAsync(20)
    }
    expect(terminal.replay.snapshot()).toBe(before + shown)

    expect(manager.handBack(id)).toBe(true)
    const read = await manager.agentCall({
      kind: 'read',
      sessionId: 's1',
      terminalId: id,
      lines: 3,
    })
    expect(read).toMatchObject({ result: { output: `${LINE_OMITTED}\nDone\n$` } })
  })

  it('prevents leaks when password is typed before ssh prompts, after ssh exits to shell, or echoed after handBack', async () => {
    const { manager, ptys } = host({ echo: true, icanon: true })
    const id = terminalOf(await manager.agentCall(SSH_RUN))
    const pty = ptys[0]!
    await promptShown(pty)

    pty.process = 'ssh'
    pty.emit('ssh root@prod.example.com\r\n')
    await vi.advanceTimersByTimeAsync(50)

    expect(manager.takeOver(id)).toBe(true)

    // 1. User types password early (before prompt) and ssh drops back to local zsh, which echoes it
    //    and reports `zsh: command not found: <password>`.
    const earlySecret = 'EarlyP@ssw0rd!'
    manager.input(id, `${earlySecret}\r`)
    pty.emit(`${earlySecret}\r\nConnection closed by remote host\r\n% `)
    await vi.advanceTimersByTimeAsync(50)

    // 2. User accidentally types a second password into the local zsh prompt, then hands back
    //    immediately before PTY finishes echoing the error line.
    const lateSecret = 'LateS3cr3t99!'
    manager.input(id, `${lateSecret}\r`)
    expect(manager.handBack(id)).toBe(true)

    // Delayed PTY echo arrives AFTER handBack.
    pty.process = 'zsh'
    pty.emit(`${lateSecret}\r\nzsh: command not found: ${lateSecret}\r\n% `)
    await vi.advanceTimersByTimeAsync(100)

    const waitRes = await (async () => {
      const p = manager.agentCall({ kind: 'wait', sessionId: 's1', terminalId: id, lines: 50 })
      await vi.advanceTimersByTimeAsync(2_000)
      return p
    })()
    const waitOut =
      'result' in waitRes && waitRes.result.kind === 'output' ? waitRes.result.output : ''
    expect(waitOut).not.toContain(earlySecret)
    expect(waitOut).not.toContain(lateSecret)
    expect(waitOut).toContain('Connection closed by remote host')
    expect(waitOut).toContain('zsh: command not found: [redacted]')

    const readRes = await manager.agentCall({
      kind: 'read',
      sessionId: 's1',
      terminalId: id,
      lines: 50,
    })
    const readOut =
      'result' in readRes && readRes.result.kind === 'output' ? readRes.result.output : ''
    expect(readOut).not.toContain(earlySecret)
    expect(readOut).not.toContain(lateSecret)
  })

  it('scrubs multi-attempt wrong/right passwords, unsubmitted input on handBack/Ctrl+C, and direct password-prompt typing without takeOver', async () => {
    const { manager, ptys } = host({ echo: false, icanon: true })
    const id = terminalOf(await manager.agentCall(SSH_RUN))
    const pty = ptys[0]!
    await promptShown(pty)

    // Case A: Direct password typing when waiting === 'password' without takeOver, with unexpected PTY echo.
    await prompts(pty, 'ssh', "root@prod's password: ")
    expect((await manager.list())[0]?.waiting).toBe('password')
    const directSecret = 'DirectPass#1'
    manager.input(id, `${directSecret}\r`)
    pty.emit(`${directSecret}\r\nPermission denied, please try again.\r\nroot@prod's password: `)
    await vi.advanceTimersByTimeAsync(400)

    // Case B: User clicks takeOver, types a wrong password, retries with the right password, and also
    // types a partial unsubmitted secret before Ctrl+C and handBack.
    expect(manager.takeOver(id)).toBe(true)
    const wrongSecret = 'WrongTry#2'
    manager.input(id, `${wrongSecret}\r`)
    pty.emit(`${wrongSecret}\r\nPermission denied, please try again.\r\nroot@prod's password: `)
    await vi.advanceTimersByTimeAsync(50)

    const rightSecret = 'RightPass#3'
    manager.input(id, `${rightSecret}\r`)
    pty.emit(`${rightSecret}\r\nLast login: Tue Dec 16\r\nroot@prod:~# `)
    await vi.advanceTimersByTimeAsync(50)

    const partialSecret = 'AbortedSecret#4'
    manager.input(id, partialSecret)
    pty.emit(partialSecret)
    manager.input(id, '\x03')
    pty.emit('^C\r\nroot@prod:~# ')
    await vi.advanceTimersByTimeAsync(50)

    expect(manager.handBack(id)).toBe(true)

    const readRes = await manager.agentCall({
      kind: 'read',
      sessionId: 's1',
      terminalId: id,
      lines: 50,
    })
    const out = 'result' in readRes && readRes.result.kind === 'output' ? readRes.result.output : ''
    expect(out).not.toContain(directSecret)
    expect(out).not.toContain(wrongSecret)
    expect(out).not.toContain(rightSecret)
    expect(out).not.toContain(partialSecret)
    expect(out).toContain('Permission denied, please try again.')
    expect(out).toContain('Last login: Tue Dec 16')
    expect(out).toContain('root@prod:~#')
  })

  it('returns held from terminal_wait when the user keeps takeover past TERMINAL_WAIT_MS without leaking output', async () => {
    const { manager, ptys } = host({ echo: true, icanon: true })
    const id = terminalOf(await manager.agentCall(SSH_RUN))
    const pty = ptys[0]!
    await promptShown(pty)

    pty.process = 'ssh'
    pty.emit("root@prod's password: ")
    await vi.advanceTimersByTimeAsync(50)
    expect(manager.takeOver(id)).toBe(true)

    const waitCall = manager.agentCall({ kind: 'wait', sessionId: 's1', terminalId: id, lines: 20 })
    manager.input(id, 'StillTypingSecret')
    pty.emit('StillTypingSecret')
    await vi.advanceTimersByTimeAsync(25_000)

    expect(await waitCall).toEqual({ result: { kind: 'held' } })
  })

  it('marks held terminal_wait and terminal_read with waiting password when user explicitly takes over a password prompt without leaking output (#7956)', async () => {
    const { manager, ptys } = host({ echo: false, icanon: false })
    const id = terminalOf(await manager.agentCall(SSH_RUN))
    const pty = ptys[0]!
    await promptShown(pty)

    await prompts(pty, 'ssh', "root@prod's password: ")
    expect((await manager.list())[0]).toMatchObject({ waiting: 'password', waitingSource: 'agent' })

    // Explicit user takeover while password prompt is still active.
    expect(manager.takeOver(id)).toBe(true)

    expect(
      await manager.agentCall({ kind: 'read', sessionId: 's1', terminalId: id, lines: 20 }),
    ).toEqual({ result: { kind: 'held', waiting: 'password' } })

    const waitCall = manager.agentCall({ kind: 'wait', sessionId: 's1', terminalId: id, lines: 20 })
    await vi.advanceTimersByTimeAsync(25_000)
    expect(await waitCall).toEqual({ result: { kind: 'held', waiting: 'password' } })

    // Once user submits password (clearing waiting) but keeps takeover, held omits waiting: 'password'.
    manager.input(id, 'TopSecret\r')
    pty.emit('\r\nroot@prod:~# ')
    await vi.advanceTimersByTimeAsync(50)
    expect(
      await manager.agentCall({ kind: 'read', sessionId: 's1', terminalId: id, lines: 20 }),
    ).toEqual({ result: { kind: 'held' } })
  })
})

describe('restart lifecycle races and spawn failure rollback (#6156, #6157)', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  const params = { projectPath: '/work/app', sessionId: 's1', cols: 80, rows: 24 }

  function setupRestartHost() {
    const ptys: FakePty[] = []
    const events: Array<{ kind: 'info' | 'removed'; id: string; exitCode?: number | null }> = []
    let failNextSpawn = false
    const projects = new ProjectRegistry('linux', async (p) => p)
    projects.set(['/work/app'])
    const manager = new TerminalManager({
      platform: 'linux',
      appVersion: '0.0.0',
      env: { SHELL: '/bin/bash' },
      projects,
      findOnPath: async () => null,
      loadPty: async () => () => {
        if (failNextSpawn) {
          failNextSpawn = false
          throw new Error('injected spawn failure')
        }
        const pty = new FakePty(4200 + ptys.length)
        ptys.push(pty)
        return pty
      },
      sink: {
        data: () => undefined,
        replay: () => undefined,
        info: (info) => events.push({ kind: 'info', id: info.id, exitCode: info.exitCode }),
        removed: (id) => events.push({ kind: 'removed', id }),
      },
    })
    return {
      manager,
      ptys,
      events,
      failNextSpawn: () => {
        failNextSpawn = true
      },
    }
  }

  it('cancels a pending restart when the terminal is killed or manager is disposed (#6156)', async () => {
    const { manager, ptys, events } = setupRestartHost()
    const { id } = await manager.create('window', params)

    const pending = manager.restart(id)
    manager.kill(id)

    await expect(pending).rejects.toMatchObject({ code: 'not_found' })
    expect(await manager.list()).toEqual([])
    expect(events.at(-1)).toEqual({ kind: 'removed', id })

    await manager.dispose()
    expect(ptys.filter((pty) => pty.killCalls === 0)).toEqual([])
  })

  it('stops every superseded PTY across overlapping concurrent restarts (#6156)', async () => {
    const { manager, ptys } = setupRestartHost()
    const { id } = await manager.create('window', params)

    const [first, second] = await Promise.all([manager.restart(id), manager.restart(id)])
    expect(first.id).toBe(id)
    expect(second.id).toBe(id)
    expect(ptys).toHaveLength(3)

    // Input reaches only the latest replacement PTY.
    manager.input(id, 'echo ok\r')
    expect(ptys[2]!.written).toEqual(['echo ok\r'])
    expect(ptys[1]!.written).toEqual([])
    expect(ptys[1]!.killCalls).toBe(1)

    manager.kill(id)
    await manager.dispose()
    expect(ptys.map((pty) => pty.killCalls)).toEqual([1, 1, 1])
  })

  it('preserves exited status on failed restart of an exited terminal and recovers on retry (#6157)', async () => {
    const { manager, ptys, failNextSpawn } = setupRestartHost()
    const { id } = await manager.create('window', params)
    ptys[0]!.emitExit(0)
    expect((await manager.list())[0]!.exitCode).toBe(0)

    failNextSpawn()
    await expect(manager.restart(id)).rejects.toThrow('injected spawn failure')

    const listed = (await manager.list())[0]!
    expect(listed.exitCode).toBe(0)
    expect(ptys).toHaveLength(1)

    const recovered = await manager.restart(id)
    expect(recovered.exitCode).toBeNull()
    manager.input(id, 'echo recovered\r')
    expect(ptys[1]!.written).toEqual(['echo recovered\r'])
    await manager.dispose()
  })

  it('marks a previously running terminal as exited when replacement spawn fails (#6157)', async () => {
    const { manager, ptys, events, failNextSpawn } = setupRestartHost()
    const { id } = await manager.create('window', params)
    expect((await manager.list())[0]!.exitCode).toBeNull()

    failNextSpawn()
    await expect(manager.restart(id)).rejects.toThrow('injected spawn failure')

    const listed = (await manager.list())[0]!
    expect(listed.exitCode).toBe(1)
    expect(listed.busy).toBe(false)
    expect(ptys[0]!.killCalls).toBe(1)
    expect(events.at(-1)).toMatchObject({ kind: 'info', id, exitCode: 1 })

    const recovered = await manager.restart(id)
    expect(recovered.exitCode).toBeNull()
    manager.input(id, 'echo back\r')
    expect(ptys[1]!.written).toEqual(['echo back\r'])
    await manager.dispose()
  })

  it.each([
    ['reply', REPLY],
    ['script', SCRIPT],
  ] as const)(
    'keeps the terminal alive when restarted while a %s command is still waiting to be typed',
    async (_label, call) => {
      const { manager, ptys, events } = setupRestartHost()
      const pendingRun = manager.agentCall(call)
      await vi.advanceTimersByTimeAsync(0)

      const listed = await manager.list()
      expect(listed).toHaveLength(1)
      const id = listed[0]!.id
      expect(ptys).toHaveLength(1)
      expect(ptys[0]!.written).toEqual([])

      const restarted = await manager.restart(id)
      const runAnswer = await pendingRun

      expect(restarted.id).toBe(id)
      expect(restarted.exitCode).toBeNull()
      expect(runAnswer).toMatchObject({ error: { code: 'stopped' } })
      expect(events.some((event) => event.kind === 'removed')).toBe(false)
      expect(await manager.list()).toHaveLength(1)
      expect(ptys).toHaveLength(2)
      expect(ptys[0]!.written).toEqual([])
      expect(ptys[1]!.written).toEqual([])

      manager.input(id, 'echo fresh\r')
      expect(ptys[1]!.written).toEqual(['echo fresh\r'])
      await manager.dispose()
    },
  )

  it('still closes the terminal and reports noMultiline or shellExited when a pending reply block fails normally', async () => {
    // 1. Multiline reply command without bracketed paste still kills the terminal and reports noMultiline.
    {
      const { manager, ptys, events } = setupRestartHost()
      const pending = manager.agentCall({ ...REPLY, command: 'echo one\necho two' })
      await vi.advanceTimersByTimeAsync(0)
      ptys[0]!.emit('$ ')
      await vi.advanceTimersByTimeAsync(3500)
      const answer = await pending
      expect(answer).toMatchObject({
        error: { code: 'failed', message: expect.stringMatching(/several lines/i) },
      })
      expect(await manager.list()).toEqual([])
      expect(events.some((event) => event.kind === 'removed')).toBe(true)
      await manager.dispose()
    }

    // 2. Shell exiting before printing a prompt still kills the terminal and reports shellExited.
    {
      const { manager, ptys, events } = setupRestartHost()
      const pending = manager.agentCall(REPLY)
      await vi.advanceTimersByTimeAsync(0)
      ptys[0]!.emitExit(1)
      const answer = await pending
      expect(answer).toMatchObject({
        error: { code: 'failed', message: expect.stringMatching(/shell has exited/i) },
      })
      expect(await manager.list()).toEqual([])
      expect(events.some((event) => event.kind === 'removed')).toBe(true)
      await manager.dispose()
    }
  })
})

describe('terminal attach dimensions and pending flush', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('returns the current PTY cols and rows alongside replay across resizes (#6359)', async () => {
    const { manager, ptys } = host()
    const { id } = await manager.create('win:1', {
      projectPath: '/work/app',
      cols: 62,
      rows: 28,
    })
    ptys[0]!.emit('\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m' + ' '.repeat(61) + '\r \rprompt % ')

    const initial = manager.attach('win:1', id)
    expect(initial.cols).toBe(62)
    expect(initial.rows).toBe(28)
    expect(initial.replay).toContain('prompt % ')

    manager.resize(id, 90, 34)
    const resized = manager.attach('win:2', id)
    expect(resized.cols).toBe(90)
    expect(resized.rows).toBe(34)
    expect(resized.replay).toBe(initial.replay)
    await manager.dispose()
  })

  it('flushes pending bytes into replay without duplicating terminal.data to the attaching port (#6359)', async () => {
    const ptys: FakePty[] = []
    const delivered: Array<{ id: string; data: string; ports: string[] }> = []
    const projects = new ProjectRegistry('darwin', async (p) => p)
    projects.set(['/work/app'])
    const manager = new TerminalManager({
      platform: 'darwin',
      appVersion: '0.0.0',
      env: { SHELL: '/bin/zsh' },
      projects,
      findOnPath: async () => null,
      loadPty: async () => () => {
        const pty = new FakePty()
        ptys.push(pty)
        return pty
      },
      sink: {
        data: (id, data, ports) => delivered.push({ id, data, ports: [...ports] }),
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
    })

    const { id } = await manager.create('win:1', {
      projectPath: '/work/app',
      cols: 80,
      rows: 24,
    })
    // Subscribe a second observer port so we can verify it still receives the flushed burst.
    manager.attach('win:2', id)

    // First chunk flushes immediately; second chunk within batchMs stays in `pending`.
    ptys[0]!.emit('first-')
    delivered.length = 0
    ptys[0]!.emit('second-\x1b[6n')

    const snapshot = manager.attach('win:1', id)
    expect(snapshot).toEqual({
      replay: 'first-second-\x1b[6n',
      cols: 80,
      rows: 24,
      replayed: true,
    })
    // `win:1` must not also receive `second-` via `terminal.data`, while `win:2` still does.
    expect(delivered).toEqual([{ id, data: 'second-\x1b[6n', ports: ['win:2'] }])
    // Frontends are subscribed, so terminal-host must not synthesize a headless DSR reply.
    expect(ptys[0]!.written).toEqual([])

    // Subsequent output resumes normal delivery to `win:1`.
    delivered.length = 0
    await vi.advanceTimersByTimeAsync(TERMINAL_FLOW.batchMs + 1)
    ptys[0]!.emit('third')
    expect(delivered).toEqual([{ id, data: 'third', ports: ['win:1', 'win:2'] }])
    await manager.dispose()
  })

  it('reports replayed only after a client attached or headless DSR replied', async () => {
    const ptys: FakePty[] = []
    const projects = new ProjectRegistry('darwin', async (p) => p)
    projects.set(['/work/app'])
    const manager = new TerminalManager({
      platform: 'darwin',
      appVersion: '0.0.0',
      env: { SHELL: '/bin/zsh' },
      projects,
      findOnPath: async () => null,
      loadPty: async () => () => {
        const pty = new FakePty()
        ptys.push(pty)
        return pty
      },
      sink: {
        data: () => undefined,
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
    })

    const { id } = await manager.create('win:1', {
      projectPath: '/work/app',
      cols: 80,
      rows: 24,
    })
    ptys[0]!.emit('\x1b[c% ')
    const first = manager.attach('win:1', id)
    expect(first.replayed).toBe(false)

    // Reattaching after detach (e.g. off-screen eviction or reload) marks the history as replayed.
    manager.detachTerminal('win:1', id)
    const second = manager.attach('win:1', id)
    expect(second.replayed).toBe(true)

    // Headless agent terminal whose DSR query was already answered by the host reports replayed on first attach.
    const headlessId = terminalOf(
      await manager.agentCall({
        kind: 'run',
        sessionId: 's1',
        agentId: 'claude-code',
        folder: '/work/app',
        command: 'gh auth login',
      }),
    )
    ptys[1]!.emit('\x1b[6n')
    await vi.advanceTimersByTimeAsync(TERMINAL_FLOW.batchMs + 1)
    expect(ptys[1]!.written).toContain('\x1b[1;1R')
    const headlessAttach = manager.attach('win:1', headlessId)
    expect(headlessAttach.replayed).toBe(true)
    await manager.dispose()
  })
})

describe('unsubmitted user input guards on terminal_run', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  async function idleAgentTerminal() {
    const { manager, ptys } = host(() => ({ echo: true, icanon: true }))
    const id = terminalOf(await manager.agentCall(RUN))
    const pty = ptys[0]!
    pty.emit('\x1b[?2004h% ')
    await vi.advanceTimersByTimeAsync(500)
    pty.process = 'node'
    pty.emit('building\r\n')
    await vi.advanceTimersByTimeAsync(1_000)
    pty.process = 'zsh'
    pty.emit('done\r\n% ')
    await vi.advanceTimersByTimeAsync(5_000)
    manager.turnEnded('s1')
    return { manager, ptys, pty, id }
  }

  it('opens a new terminal instead of reusing one with unsubmitted user typing', async () => {
    const { manager, ptys, pty, id } = await idleAgentTerminal()
    manager.input(id, 'rm -rf dist')
    pty.emit('rm -rf dist')
    await vi.advanceTimersByTimeAsync(5_000)

    const answer = await manager.agentCall({ ...RUN, command: 'pnpm test' })
    expect(answer).toMatchObject({ result: { kind: 'terminal' } })
    expect(ptys).toHaveLength(2)
    expect(terminalOf(answer)).not.toBe(id)
    expect(pty.written.at(-1)).toBe('rm -rf dist')
    await manager.dispose()
  })

  it('refuses explicit terminalId reuse with unsubmitted user input without clearing the line', async () => {
    const { manager, ptys, pty, id } = await idleAgentTerminal()
    manager.input(id, 'rm -rf dist')
    pty.emit('rm -rf dist')

    const answer = await manager.agentCall({ ...RUN, command: 'pnpm test', terminalId: id })
    expect(answer).toMatchObject({ error: { code: 'failed' } })
    if ('error' in answer) {
      expect(answer.error.message).toMatch(/unsubmitted/i)
    }
    expect(ptys).toHaveLength(1)
    expect(pty.written.at(-1)).toBe('rm -rf dist')
    await manager.dispose()
  })

  it('keeps unsubmitted paste, continuation lines, and allowed user terminals safe while allowing clean reuse', async () => {
    const { manager, ptys, pty, id } = await idleAgentTerminal()

    // Terminal focus/query reports must not block auto-reuse.
    manager.input(id, '\x1b[I\x1b[?2004;2$y\x1b[O')
    const okReuse = await manager.agentCall({ ...RUN, command: 'echo clean' })
    expect(okReuse).toMatchObject({
      result: { kind: 'terminal', terminal: { id }, reused: true },
    })
    pty.process = 'node'
    pty.emit('clean\r\n')
    await vi.advanceTimersByTimeAsync(200)
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(2_000)
    manager.turnEnded('s1')

    // Multi-line bracketed paste containing CR sits unsubmitted on the shell line.
    manager.input(id, '\x1b[200~rm -rf /tmp/x\recho hi\x1b[201~')
    const afterPaste = await manager.agentCall({ ...RUN, command: 'pnpm test' })
    expect(afterPaste).toMatchObject({ result: { kind: 'terminal' } })
    expect(terminalOf(afterPaste)).not.toBe(id)
    expect(ptys).toHaveLength(2)

    // Explicit terminalId on an allowed user terminal with unsubmitted typing refuses without writing.
    const user = await manager.create('win:1', {
      projectPath: '/work/app',
      sessionId: 's1',
      cols: 80,
      rows: 24,
    })
    const userPty = ptys.at(-1)!
    await manager.agentCall({ kind: 'allow', sessionId: 's1', terminalId: user.id, allowed: true })
    manager.input(user.id, 'sudo \\\r')
    const refusedUser = await manager.agentCall({
      ...RUN,
      command: 'whoami',
      terminalId: user.id,
    })
    expect(refusedUser).toMatchObject({ error: { code: 'failed' } })
    expect(userPty.written).toEqual(['sudo \\\r'])

    // Takeover + unsubmitted typing + handBack while terminal_run waits still refuses to append.
    const thirdId = terminalOf(afterPaste)
    const thirdPty = ptys[1]!
    thirdPty.emit('\x1b[?2004h% ')
    await vi.advanceTimersByTimeAsync(500)
    thirdPty.process = 'node'
    thirdPty.emit('ok\r\n')
    await vi.advanceTimersByTimeAsync(500)
    thirdPty.process = 'zsh'
    thirdPty.emit('% ')
    await vi.advanceTimersByTimeAsync(500)
    // Start a run that keeps turn control, let user take over, type without Enter, and hand back.
    await manager.agentCall({ ...RUN, command: 'true', terminalId: thirdId })
    thirdPty.process = 'zsh'
    thirdPty.emit('% ')
    await vi.advanceTimersByTimeAsync(200)
    expect(manager.takeOver(thirdId)).toBe(true)
    const waiting = manager.agentCall({ ...RUN, command: 'pnpm lint', terminalId: thirdId })
    manager.input(thirdId, 'rm -rf ')
    expect(manager.handBack(thirdId)).toBe(true)
    const afterHandBack = await waiting
    expect(afterHandBack).toMatchObject({ error: { code: 'failed' } })
    expect(thirdPty.written.at(-1)).toBe('rm -rf ')

    // Agent terminal_input with enter: false leaves unsubmitted text that blocks terminal_run.
    const cleanUser = await manager.create('win:1', {
      projectPath: '/work/app',
      sessionId: 's1',
      cols: 80,
      rows: 24,
      command: { text: 'git reset --hard', run: false },
    })
    const prefilledPty = ptys.at(-1)!
    prefilledPty.emit('\x1b[?2004h% ')
    await vi.advanceTimersByTimeAsync(500)
    await manager.agentCall({
      kind: 'allow',
      sessionId: 's1',
      terminalId: cleanUser.id,
      allowed: true,
    })
    const refusedPrefilled = await manager.agentCall({
      ...RUN,
      command: 'git status',
      terminalId: cleanUser.id,
    })
    expect(refusedPrefilled).toMatchObject({ error: { code: 'failed' } })
    expect(prefilledPty.written).toEqual(['git reset --hard'])

    await manager.dispose()
  })

  it('allows reuse again once Tab, Up-arrow, paste, or agent-typed input is submitted with Enter and finishes', async () => {
    const { manager, ptys, pty, id } = await idleAgentTerminal()

    // 1. Tab completion + Enter -> child runs (busy -> idle) -> explicit and auto reuse both work.
    manager.input(id, 'pnpm\x09\r')
    pty.process = 'node'
    pty.emit('running\r\n')
    await vi.advanceTimersByTimeAsync(150)
    pty.process = 'zsh'
    pty.emit('done\r\n% ')
    // Even before titleTimer fires, agentRunInExisting refreshes busy -> idle and recovers.
    const afterTab = await manager.agentCall({ ...RUN, command: 'echo ok', terminalId: id })
    expect(afterTab).toMatchObject({
      result: { kind: 'terminal', terminal: { id }, reused: true },
    })
    pty.process = 'node'
    pty.emit('ok\r\n')
    await vi.advanceTimersByTimeAsync(150)
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(150)
    manager.turnEnded('s1')

    // 2. Up-arrow + Enter -> shell integration OSC 133 A/B confirms empty prompt (even with no child).
    manager.input(id, '\x1b[A\r')
    pty.emit('\x1b]133;C\x07ok\r\n\x1b]133;D;0\x07\x1b]133;A\x07% \x1b]133;B\x07')
    await vi.advanceTimersByTimeAsync(10)
    const afterUp = await manager.agentCall({ ...RUN, command: 'echo after-up' })
    expect(afterUp).toMatchObject({
      result: { kind: 'terminal', terminal: { id }, reused: true },
    })
    expect(ptys).toHaveLength(1)
    pty.process = 'node'
    pty.emit('after-up\r\n')
    await vi.advanceTimersByTimeAsync(150)
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(150)
    manager.turnEnded('s1')

    // 3. Bracketed paste + Enter -> child runs and exits -> reusable again.
    manager.input(id, '\x1b[200~pnpm test\x1b[201~\r')
    pty.process = 'node'
    pty.emit('testing\r\n')
    await vi.advanceTimersByTimeAsync(150)
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(150)
    const afterPasteRun = await manager.agentCall({ ...RUN, command: 'echo after-paste' })
    expect(afterPasteRun).toMatchObject({
      result: { kind: 'terminal', terminal: { id }, reused: true },
    })
    expect(ptys).toHaveLength(1)
    pty.process = 'node'
    pty.emit('after-paste\r\n')
    await vi.advanceTimersByTimeAsync(150)
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(150)
    manager.turnEnded('s1')

    // 4. Agent types without Enter (terminal_input enter: false), user presses Enter, command finishes -> reusable.
    await manager.agentCall({
      kind: 'input',
      sessionId: 's1',
      terminalId: id,
      text: 'pnpm build',
      enter: false,
    })
    expect(
      await manager.agentCall({ ...RUN, command: 'echo blocked', terminalId: id }),
    ).toMatchObject({ error: { code: 'failed' } })
    manager.turnEnded('s1')
    manager.input(id, '\r')
    pty.process = 'node'
    pty.emit('building\r\n')
    await vi.advanceTimersByTimeAsync(150)
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(150)
    const afterAgentTyped = await manager.agentCall({
      ...RUN,
      command: 'echo after-agent-typed',
      terminalId: id,
    })
    expect(afterAgentTyped).toMatchObject({
      result: { kind: 'terminal', terminal: { id }, reused: true },
    })

    // 5. Prefilled terminal (`run: false`), user presses Enter, command finishes -> reusable.
    const prefilled = await manager.create('win:1', {
      projectPath: '/work/app',
      sessionId: 's1',
      cols: 80,
      rows: 24,
      command: { text: 'pnpm lint', run: false },
    })
    const prefilledPty = ptys.at(-1)!
    prefilledPty.emit('\x1b[?2004h% ')
    await vi.advanceTimersByTimeAsync(500)
    await manager.agentCall({
      kind: 'allow',
      sessionId: 's1',
      terminalId: prefilled.id,
      allowed: true,
    })
    manager.input(prefilled.id, '\r')
    prefilledPty.process = 'node'
    prefilledPty.emit('linting\r\n')
    await vi.advanceTimersByTimeAsync(150)
    prefilledPty.process = 'zsh'
    prefilledPty.emit('% ')
    await vi.advanceTimersByTimeAsync(150)
    const afterPrefilled = await manager.agentCall({
      ...RUN,
      command: 'echo ok',
      terminalId: prefilled.id,
    })
    expect(afterPrefilled).toMatchObject({
      result: { kind: 'terminal', terminal: { id: prefilled.id }, reused: true },
    })

    // 6. Still refuses when Enter lands on a continuation prompt (including OSC 133 secondary k=s).
    manager.turnEnded('s1')
    manager.input(id, 'echo "unclosed\r')
    pty.emit('\x1b]133;A;k=s\x07dquote> \x1b]133;B\x07')
    await vi.advanceTimersByTimeAsync(150)
    expect(await manager.agentCall({ ...RUN, command: 'echo nope', terminalId: id })).toMatchObject(
      { error: { code: 'failed' } },
    )

    // 7. Typeahead while a command runs is NOT cleared when that command finishes (even with OSC 133).
    manager.input(id, '\x03')
    manager.input(id, '\x1b[A\r')
    pty.process = 'sleep'
    pty.emit('sleeping\r\n')
    await vi.advanceTimersByTimeAsync(150)
    manager.input(id, 'rm -rf ')
    pty.process = 'zsh'
    pty.emit('\x1b]133;D;0\x07\x1b]133;A\x07% \x1b]133;B\x07')
    await vi.advanceTimersByTimeAsync(150)
    expect(
      await manager.agentCall({ ...RUN, command: 'echo after-typeahead', terminalId: id }),
    ).toMatchObject({ error: { code: 'failed' } })
    expect(pty.written.at(-1)).toBe('rm -rf ')

    await manager.dispose()
  })

  it('recovers after busy -> idle via Windows process polling and preserves Windows typeahead', async () => {
    const ptys: FakePty[] = []
    let processes: WindowsProcess[] = [{ pid: 4242, parentPid: 1, name: 'pwsh.exe' }]
    const projects = new ProjectRegistry('win32', async (p) => p)
    projects.set(['C:\\work\\app'])
    const manager = new TerminalManager({
      platform: 'win32',
      appVersion: '0.0.0',
      env: {},
      projects,
      findOnPath: async (cmd) => (cmd === 'pwsh.exe' ? 'C:\\pwsh.exe' : null),
      loadPty: async () => () => {
        const pty = new FakePty()
        pty.process = 'pwsh.exe'
        ptys.push(pty)
        return pty
      },
      sink: {
        data: () => undefined,
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
      windowsProcesses: async () => processes,
    })

    const id = terminalOf(
      await manager.agentCall({
        kind: 'run',
        sessionId: 's1',
        agentId: 'claude-code',
        folder: 'C:\\work\\app',
        command: 'pnpm build',
      }),
    )
    const pty = ptys[0]!
    pty.emit('PS C:\\work\\app> ')
    await vi.advanceTimersByTimeAsync(500)
    processes = [
      { pid: 4242, parentPid: 1, name: 'pwsh.exe' },
      { pid: 5000, parentPid: 4242, name: 'node.exe' },
    ]
    pty.emit('building\r\n')
    await vi.advanceTimersByTimeAsync(1_100)
    processes = [{ pid: 4242, parentPid: 1, name: 'pwsh.exe' }]
    pty.emit('PS C:\\work\\app> ')
    await vi.advanceTimersByTimeAsync(1_100)
    manager.turnEnded('s1')

    // Paste + Enter starts a child process on Windows; once it exits, reuse succeeds.
    manager.input(id, '\x1b[200~pnpm test\x1b[201~\r')
    processes = [
      { pid: 4242, parentPid: 1, name: 'pwsh.exe' },
      { pid: 5001, parentPid: 4242, name: 'node.exe' },
    ]
    pty.emit('testing\r\n')
    await vi.advanceTimersByTimeAsync(1_100)
    processes = [{ pid: 4242, parentPid: 1, name: 'pwsh.exe' }]
    pty.emit('PS C:\\work\\app> ')
    await vi.advanceTimersByTimeAsync(1_100)
    const reused = await manager.agentCall({
      kind: 'run',
      sessionId: 's1',
      agentId: 'claude-code',
      folder: 'C:\\work\\app',
      command: 'echo ok',
      terminalId: id,
    })
    expect(reused).toMatchObject({
      result: { kind: 'terminal', terminal: { id }, reused: true },
    })

    // Typeahead while a Windows child runs stays blocked after the child exits.
    processes = [
      { pid: 4242, parentPid: 1, name: 'pwsh.exe' },
      { pid: 5002, parentPid: 4242, name: 'node.exe' },
    ]
    pty.emit('running\r\n')
    await vi.advanceTimersByTimeAsync(1_100)
    manager.turnEnded('s1')
    manager.input(id, 'del /s ')
    processes = [{ pid: 4242, parentPid: 1, name: 'pwsh.exe' }]
    pty.emit('PS C:\\work\\app> ')
    await vi.advanceTimersByTimeAsync(1_100)
    expect(
      await manager.agentCall({
        kind: 'run',
        sessionId: 's1',
        agentId: 'claude-code',
        folder: 'C:\\work\\app',
        command: 'echo blocked',
        terminalId: id,
      }),
    ).toMatchObject({ error: { code: 'failed' } })

    await manager.dispose()
  })

  it('restores clean state after interactive programs consume keys (less -X, vim, agent terminal_input) while keeping canonical typeahead and late probes safe', async () => {
    let modes: TtyModes | null = { echo: false, icanon: false }
    const ttyModes = vi.fn(async (): Promise<TtyModes | null> => modes)
    const { manager, ptys } = host(ttyModes)
    const id = terminalOf(await manager.agentCall(RUN))
    const pty = ptys[0]!
    pty.emit('\x1b[?2004h% ')
    await vi.advanceTimersByTimeAsync(500)
    pty.process = 'node'
    pty.emit('building\r\n')
    await vi.advanceTimersByTimeAsync(200)
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(200)
    manager.turnEnded('s1')

    // 1. `less -X` (no alternate screen, icanon off): Space + q exits -> reusable, probed only once.
    manager.input(id, 'git log\r')
    pty.process = 'less'
    pty.emit('commit 1\r\n')
    await vi.advanceTimersByTimeAsync(150)
    ttyModes.mockClear()
    manager.input(id, ' ')
    await vi.advanceTimersByTimeAsync(10)
    manager.input(id, 'q')
    expect(ttyModes).toHaveBeenCalledTimes(1)
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(150)
    expect(
      await manager.agentCall({ ...RUN, command: 'echo after-less', terminalId: id }),
    ).toMatchObject({ result: { kind: 'terminal', terminal: { id }, reused: true } })
    pty.process = 'node'
    pty.emit('after-less\r\n')
    await vi.advanceTimersByTimeAsync(150)
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(150)
    manager.turnEnded('s1')

    // 2. `vim` in alternate screen: i, text, Esc, :wq Enter -> exits cleanly without spawning stty.
    manager.input(id, 'vim note.txt\r')
    pty.process = 'vim'
    pty.emit('\x1b[?1049h~')
    await vi.advanceTimersByTimeAsync(150)
    ttyModes.mockClear()
    manager.input(id, 'i')
    manager.input(id, 'hello')
    manager.input(id, '\x1b')
    manager.input(id, ':wq\r')
    expect(ttyModes).not.toHaveBeenCalled()
    pty.emit('\x1b[?1049l% ')
    pty.process = 'zsh'
    await vi.advanceTimersByTimeAsync(150)
    expect(
      await manager.agentCall({ ...RUN, command: 'echo after-vim', terminalId: id }),
    ).toMatchObject({ result: { kind: 'terminal', terminal: { id }, reused: true } })
    pty.process = 'node'
    pty.emit('after-vim\r\n')
    await vi.advanceTimersByTimeAsync(150)
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(150)
    manager.turnEnded('s1')

    // 3. `sleep` with icanon on: user types ahead -> still refused after sleep exits.
    modes = { echo: true, icanon: true }
    manager.input(id, 'sleep 30\r')
    pty.process = 'sleep'
    pty.emit('\r\n')
    await vi.advanceTimersByTimeAsync(150)
    manager.input(id, 'rm -rf ')
    await vi.advanceTimersByTimeAsync(10)
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(150)
    expect(
      await manager.agentCall({ ...RUN, command: 'echo after-sleep', terminalId: id }),
    ).toMatchObject({ error: { code: 'failed' } })
    expect(pty.written.at(-1)).toBe('rm -rf ')

    // 4. Late ttyModes probe resolving AFTER program exits must not clear fresh shell typing.
    manager.input(id, '\x03')
    modes = { echo: false, icanon: false }
    manager.input(id, 'git diff\r')
    pty.process = 'less'
    pty.emit('diff --git\r\n')
    await vi.advanceTimersByTimeAsync(150)
    let finishLateProbe!: (m: TtyModes | null) => void
    ttyModes.mockImplementationOnce(
      () =>
        new Promise<TtyModes | null>((resolve) => {
          finishLateProbe = resolve
        }),
    )
    manager.input(id, 'q')
    // Program exits before stty resolves, and the user starts typing a new command on zsh.
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(150)
    manager.input(id, 'rm -rf tmp')
    // Now the stale stty probe finally returns `icanon: false` (e.g. from zsh's own line editor).
    finishLateProbe({ echo: false, icanon: false })
    await Promise.resolve()
    await Promise.resolve()
    expect(
      await manager.agentCall({ ...RUN, command: 'echo after-late', terminalId: id }),
    ).toMatchObject({ error: { code: 'failed' } })
    expect(pty.written.at(-1)).toBe('rm -rf tmp')

    // 5. Agent calls `terminal_input` with `q` (no Enter) to quit `less` -> reusable afterward.
    manager.input(id, '\x03')
    await manager.agentCall({ ...RUN, command: 'git log', terminalId: id })
    pty.process = 'less'
    pty.emit('commit 2\r\n')
    await vi.advanceTimersByTimeAsync(150)
    modes = { echo: false, icanon: false }
    await manager.agentCall({
      kind: 'input',
      sessionId: 's1',
      terminalId: id,
      text: 'q',
      enter: false,
    })
    expect(pty.written.at(-1)).toBe('q')
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(150)
    expect(
      await manager.agentCall({ ...RUN, command: 'echo after-agent-q', terminalId: id }),
    ).toMatchObject({ result: { kind: 'terminal', terminal: { id }, reused: true } })

    await manager.dispose()
  })

  it('reuses checkPassword ttyModes reading so quitting less with a single q allows reuse while canonical typeahead stays blocked', async () => {
    let modes: TtyModes | null = { echo: false, icanon: false }
    const ttyModes = vi.fn(async (): Promise<TtyModes | null> => modes)
    const { manager, ptys } = host(ttyModes)
    const id = terminalOf(await manager.agentCall(RUN))
    const pty = ptys[0]!
    pty.emit('\x1b[?2004h% ')
    await vi.advanceTimersByTimeAsync(500)
    pty.process = 'node'
    pty.emit('building\r\n')
    await vi.advanceTimersByTimeAsync(200)
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(200)
    manager.turnEnded('s1')

    // 1. `less -X` prints its `:` prompt and goes quiet -> checkPassword reads ttyModes once.
    // Pressing only `q` exits immediately without a second stty call, and reuse succeeds.
    manager.input(id, 'git log\r')
    pty.process = 'less'
    pty.emit('commit 1\r\n:')
    ttyModes.mockClear()
    await vi.advanceTimersByTimeAsync(350)
    expect(ttyModes).toHaveBeenCalledTimes(1)
    manager.input(id, 'q')
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(150)
    expect(ttyModes).toHaveBeenCalledTimes(1)
    expect(
      await manager.agentCall({ ...RUN, command: 'echo after-single-q', terminalId: id }),
    ).toMatchObject({ result: { kind: 'terminal', terminal: { id }, reused: true } })
    pty.process = 'node'
    pty.emit('after-single-q\r\n')
    await vi.advanceTimersByTimeAsync(150)
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(150)
    manager.turnEnded('s1')

    // 2. Canonical program (`sleep`) prints a non-newline line and goes quiet -> checkPassword
    // caches `icanon: true`; user typeahead stays blocked after exit without extra stty calls.
    modes = { echo: true, icanon: true }
    manager.input(id, 'sleep 30\r')
    pty.process = 'sleep'
    pty.emit('working...')
    ttyModes.mockClear()
    await vi.advanceTimersByTimeAsync(350)
    expect(ttyModes).toHaveBeenCalledTimes(1)
    manager.input(id, 'rm -rf ')
    expect(ttyModes).toHaveBeenCalledTimes(1)
    pty.process = 'zsh'
    pty.emit('\r\n% ')
    await vi.advanceTimersByTimeAsync(150)
    expect(
      await manager.agentCall({ ...RUN, command: 'echo after-canonical', terminalId: id }),
    ).toMatchObject({ error: { code: 'failed' } })
    expect(pty.written.at(-1)).toBe('rm -rf ')

    await manager.dispose()
  })

  it('rechecks busy state after hand-back before writing on explicit terminal_run', async () => {
    const { manager, ptys } = host()
    const id = terminalOf(await manager.agentCall({ ...RUN, command: 'echo hi' }))
    const pty = ptys[0]!
    await promptShown(pty)
    // Shell is idle at prompt while turn control is still active on this terminal.
    pty.process = 'zsh'
    pty.emit('hi\r\n% ')
    await vi.advanceTimersByTimeAsync(150)

    // Case 1: User takes over idle terminal, starts a foreground program while terminal_run waits,
    // then hands back -> call fails without writing into the foreground program.
    expect(manager.takeOver(id)).toBe(true)
    const waitingBusy = manager.agentCall({ ...RUN, command: 'rm -rf build', terminalId: id })
    manager.input(id, 'python3\r')
    pty.process = 'python3'
    expect(manager.handBack(id)).toBe(true)
    const busyAnswer = await waitingBusy
    expect(busyAnswer).toMatchObject({ error: { code: 'failed' } })
    expect(pty.written).toEqual(['echo hi\r', 'python3\r'])

    // Return to idle shell: if the user takes over, does nothing, and hands back, command runs.
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(150)
    expect(await manager.agentCall({ ...RUN, command: 'true', terminalId: id })).toMatchObject({
      result: { kind: 'terminal', terminal: { id }, reused: true },
    })
    pty.process = 'zsh'
    pty.emit('% ')
    await vi.advanceTimersByTimeAsync(150)
    expect(manager.takeOver(id)).toBe(true)
    const waitingIdle = manager.agentCall({ ...RUN, command: 'echo ok', terminalId: id })
    expect(manager.handBack(id)).toBe(true)
    const idleAnswer = await waitingIdle
    expect(idleAnswer).toMatchObject({
      result: { kind: 'terminal', terminal: { id, busy: false }, reused: true },
    })
    expect(pty.written).toEqual(['echo hi\r', 'python3\r', 'true\r', 'echo ok\r'])

    await manager.dispose()
  })

  it('rechecks Windows process table after hand-back before writing on explicit terminal_run', async () => {
    const ptys: FakePty[] = []
    let processes: WindowsProcess[] = [{ pid: 4242, parentPid: 1, name: 'pwsh.exe' }]
    const projects = new ProjectRegistry('win32', async (path) => path)
    projects.set(['C:\\work\\app'])
    const manager = new TerminalManager({
      platform: 'win32',
      appVersion: '0.0.0',
      env: {},
      projects,
      findOnPath: async (cmd) => (cmd === 'pwsh.exe' ? 'C:\\pwsh.exe' : null),
      loadPty: async () => () => {
        const pty = new FakePty(4242)
        pty.process = 'pwsh.exe'
        ptys.push(pty)
        return pty
      },
      sink: {
        data: () => undefined,
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
      windowsProcesses: async () => processes,
    })

    const id = terminalOf(
      await manager.agentCall({
        kind: 'run',
        sessionId: 's1',
        agentId: 'claude-code',
        folder: 'C:\\work\\app',
        command: 'echo hi',
      }),
    )
    const pty = ptys[0]!
    pty.emit('PS C:\\work\\app> ')
    await vi.advanceTimersByTimeAsync(500)
    // Built-in command finishes immediately without spawning a child, so turn control remains held.
    pty.emit('hi\r\nPS C:\\work\\app> ')
    await vi.advanceTimersByTimeAsync(150)

    expect(manager.takeOver(id)).toBe(true)
    const waiting = manager.agentCall({
      kind: 'run',
      sessionId: 's1',
      agentId: 'claude-code',
      folder: 'C:\\work\\app',
      command: 'del build',
      terminalId: id,
    })
    // User starts python.exe while terminal_run waits for hand-back.
    manager.input(id, 'python\r')
    processes = [
      { pid: 4242, parentPid: 1, name: 'pwsh.exe' },
      { pid: 5001, parentPid: 4242, name: 'python.exe' },
    ]
    expect(manager.handBack(id)).toBe(true)
    const answer = await waiting
    expect(answer).toMatchObject({ error: { code: 'failed' } })
    expect(pty.written).toEqual(['echo hi\r', 'python\r'])

    await manager.dispose()
  })

  it('rechecks busy state on the idle-terminal reuse path before writing', async () => {
    const ptys: FakePty[] = []
    let onNextControlInfo: (() => void) | null = null
    const projects = new ProjectRegistry(
      'darwin',
      async (path) => path,
      () => '/home/me',
    )
    projects.set(['/work/app'])
    const manager = new TerminalManager({
      platform: 'darwin',
      appVersion: '0.0.0',
      env: { SHELL: '/bin/zsh' },
      projects,
      findOnPath: async () => null,
      loadPty: async () => () => {
        const pty = new FakePty()
        ptys.push(pty)
        return pty
      },
      sink: {
        data: () => undefined,
        replay: () => undefined,
        info: (info) => {
          if (info.control.kind === 'agent' && info.control.acting && onNextControlInfo) {
            const fn = onNextControlInfo
            onNextControlInfo = null
            fn()
          }
        },
        removed: () => undefined,
      },
    })

    const firstId = terminalOf(await manager.agentCall({ ...RUN, command: 'echo hi' }))
    const firstPty = ptys[0]!
    await promptShown(firstPty)
    firstPty.process = 'echo'
    firstPty.emit('hi\r\n')
    await vi.advanceTimersByTimeAsync(150)
    firstPty.process = 'zsh'
    firstPty.emit('% ')
    await vi.advanceTimersByTimeAsync(150)
    manager.turnEnded('s1')

    // Simulate a foreground program starting between idle selection and controls.begin resolving.
    onNextControlInfo = () => {
      firstPty.process = 'python3'
    }
    const secondAnswer = await manager.agentCall({ ...RUN, command: 'rm -rf build' })
    const secondId = terminalOf(secondAnswer)
    expect(secondId).not.toBe(firstId)
    expect(firstPty.written).toEqual(['echo hi\r'])
    expect(ptys).toHaveLength(2)

    await manager.dispose()
  })

  it('re-verifies pty identity, ownership, and control after ttyModes await before writing agent input (#12477)', async () => {
    let finishProbe: ((modes: TtyModes | null) => void) | null = null
    const ttyModes = vi.fn(
      () =>
        new Promise<TtyModes | null>((resolve) => {
          finishProbe = resolve
        }),
    )
    const { manager, ptys } = host(ttyModes)

    // Helper: create a busy terminal running `less` with a suspended ttyModes probe.
    const startBusyAgentTerminal = async () => {
      const id = terminalOf(await manager.agentCall({ ...RUN, command: 'git log' }))
      const pty = ptys.at(-1)!
      await promptShown(pty)
      pty.process = 'less'
      pty.emit('commit 1\r\n')
      await vi.advanceTimersByTimeAsync(150)
      pty.written.length = 0
      finishProbe = null
      return { id, pty }
    }

    // (a) User restarts the terminal during the ttyModes await: new shell is user-owned and
    // must receive zero bytes from the in-flight agent input.
    {
      const { id, pty: oldPty } = await startBusyAgentTerminal()
      const pending = manager.agentCall({
        kind: 'input',
        sessionId: 's1',
        terminalId: id,
        text: 'echo after-restart',
        enter: true,
      })
      await vi.waitFor(() => expect(finishProbe).not.toBeNull())
      const restartPromise = manager.restart(id)
      await vi.advanceTimersByTimeAsync(10)
      await restartPromise
      const newPty = ptys.at(-1)!
      expect(newPty).not.toBe(oldPty)
      finishProbe!({ echo: false, icanon: false })
      const answer = await pending
      expect(answer).toMatchObject({ error: { code: 'failed' } })
      expect(oldPty.written).toEqual([])
      expect(newPty.written).toEqual([])
    }

    // (b1) User revokes allow(false) on an allowed user terminal during ttyModes await.
    {
      const created = await manager.create('p1', {
        projectPath: '/work/app',
        sessionId: 's1',
        cols: 100,
        rows: 24,
      })
      const pty = ptys.at(-1)!
      pty.emit('% ')
      await vi.advanceTimersByTimeAsync(150)
      await manager.agentCall({
        kind: 'allow',
        sessionId: 's1',
        terminalId: created.id,
        allowed: true,
      })
      pty.process = 'less'
      pty.emit('line 1\r\n')
      await vi.advanceTimersByTimeAsync(150)
      pty.written.length = 0
      finishProbe = null

      const pending = manager.agentCall({
        kind: 'input',
        sessionId: 's1',
        terminalId: created.id,
        text: 'echo after-revoke',
        enter: true,
      })
      await vi.waitFor(() => expect(finishProbe).not.toBeNull())
      await manager.agentCall({
        kind: 'allow',
        sessionId: 's1',
        terminalId: created.id,
        allowed: false,
      })
      finishProbe!({ echo: false, icanon: false })
      const answer = await pending
      expect(answer).toMatchObject({ error: { code: 'stopped' } })
      expect(pty.written).toEqual([])
    }

    // (b2) Session turn ends during ttyModes await -> stopped, zero bytes written.
    {
      const { id, pty } = await startBusyAgentTerminal()
      const pending = manager.agentCall({
        kind: 'input',
        sessionId: 's1',
        terminalId: id,
        text: 'echo after-turn-end',
        enter: true,
      })
      await vi.waitFor(() => expect(finishProbe).not.toBeNull())
      manager.turnEnded('s1')
      finishProbe!({ echo: false, icanon: false })
      const answer = await pending
      expect(answer).toMatchObject({ error: { code: 'stopped' } })
      expect(pty.written).toEqual([])
    }

    // (c) User takes over (control switches to 'you') during ttyModes await -> held, zero bytes written.
    {
      const { id, pty } = await startBusyAgentTerminal()
      const pending = manager.agentCall({
        kind: 'input',
        sessionId: 's1',
        terminalId: id,
        text: 'echo during-takeover',
        enter: true,
      })
      await vi.waitFor(() => expect(finishProbe).not.toBeNull())
      expect(manager.takeOver(id)).toBe(true)
      finishProbe!({ echo: false, icanon: false })
      const answer = await pending
      expect(answer).toEqual({ result: { kind: 'held' } })
      expect(pty.written).toEqual([])
    }

    // (d) Normal busy agent input without interleaving still writes after ttyModes resolves.
    {
      const { id, pty } = await startBusyAgentTerminal()
      const pending = manager.agentCall({
        kind: 'input',
        sessionId: 's1',
        terminalId: id,
        text: 'q',
        enter: false,
      })
      await vi.waitFor(() => expect(finishProbe).not.toBeNull())
      finishProbe!({ echo: false, icanon: false })
      const answer = await pending
      expect(answer).toMatchObject({ result: { kind: 'terminal', terminal: { id } } })
      expect(pty.written).toEqual(['q'])
    }

    await manager.dispose()
  })

  it('re-verifies pty, generation, ownership, and strict agent control after async Windows process sampling in verifyAndRunExisting (#12916)', async () => {
    const ptys: FakePty[] = []
    let nextPid = 4200
    let suspendNextSample = false
    let onSuspend: (() => void) | null = null
    let finishSample: ((procs: readonly WindowsProcess[] | null) => void) | null = null
    const windowsProcesses = vi.fn((): Promise<readonly WindowsProcess[] | null> => {
      if (suspendNextSample) {
        suspendNextSample = false
        return new Promise<readonly WindowsProcess[] | null>((resolve) => {
          finishSample = resolve
          const notify = onSuspend
          onSuspend = null
          notify?.()
        })
      }
      return Promise.resolve(ptys.map((p) => ({ pid: p.pid, parentPid: 1, name: 'pwsh.exe' })))
    })

    const projects = new ProjectRegistry(
      'win32',
      async (path) => path,
      () => 'C:\\Users\\me',
    )
    projects.set(['C:\\work\\app'])

    const manager = new TerminalManager({
      platform: 'win32',
      appVersion: '0.0.0',
      env: {},
      projects,
      findOnPath: async (cmd) => (cmd === 'pwsh.exe' ? 'C:\\pwsh.exe' : null),
      loadPty: async () => () => {
        const pty = new FakePty(++nextPid)
        pty.process = 'pwsh.exe'
        ptys.push(pty)
        return pty
      },
      sink: {
        data: () => undefined,
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
      windowsProcesses,
    })

    const startIdleAgentTerminal = async () => {
      const beforeCount = ptys.length
      const id = terminalOf(
        await manager.agentCall({
          kind: 'run',
          sessionId: 's1',
          agentId: 'claude-code',
          folder: 'C:\\work\\app',
          command: 'echo ready',
        }),
      )
      const pty = ptys.at(-1)!
      if (ptys.length > beforeCount) {
        pty.emit('PS C:\\work\\app> ')
        await vi.advanceTimersByTimeAsync(500)
      }
      pty.emit('ready\r\nPS C:\\work\\app> ')
      await vi.advanceTimersByTimeAsync(2_000)
      pty.written.length = 0
      finishSample = null
      return { id, pty }
    }

    const runWithSuspendedPostControlSample = async (terminalId: string, command: string) => {
      let notifySuspended!: () => void
      const suspended = new Promise<void>((resolve) => {
        notifySuspended = resolve
      })
      // Call 1 is the pre-check before agentAct; call 2 is inside verifyAndRunExisting after
      // controls.begin acquires 'agent' control.
      windowsProcesses.mockImplementationOnce(async () => {
        suspendNextSample = true
        onSuspend = notifySuspended
        return ptys.map((p) => ({ pid: p.pid, parentPid: 1, name: 'pwsh.exe' }))
      })
      const pending = manager.agentCall({
        kind: 'run',
        sessionId: 's1',
        agentId: 'claude-code',
        folder: 'C:\\work\\app',
        command,
        terminalId,
      })
      await suspended
      expect(finishSample).not.toBeNull()
      return { pending }
    }

    // (a) Terminal restarts during async Windows process sampling -> failed, zero bytes written.
    {
      const { id, pty: oldPty } = await startIdleAgentTerminal()
      const { pending } = await runWithSuspendedPostControlSample(id, 'echo after-restart')
      const restartPromise = manager.restart(id)
      await vi.advanceTimersByTimeAsync(10)
      await restartPromise
      const newPty = ptys.at(-1)!
      expect(newPty).not.toBe(oldPty)
      finishSample!([{ pid: oldPty.pid, parentPid: 1, name: 'pwsh.exe' }])
      const answer = await pending
      expect(answer).toMatchObject({ error: { code: 'failed' } })
      expect(oldPty.written).toEqual([])
      expect(newPty.written).toEqual([])
    }

    // (b1) User revokes allow(false) on an allowed user terminal during sampling -> stopped, zero bytes.
    {
      const created = await manager.create('p1', {
        projectPath: 'C:\\work\\app',
        sessionId: 's1',
        cols: 100,
        rows: 24,
      })
      const pty = ptys.at(-1)!
      pty.emit('PS C:\\work\\app> ')
      await vi.advanceTimersByTimeAsync(150)
      await manager.agentCall({
        kind: 'allow',
        sessionId: 's1',
        terminalId: created.id,
        allowed: true,
      })
      pty.written.length = 0
      finishSample = null

      const { pending } = await runWithSuspendedPostControlSample(created.id, 'echo after-revoke')
      await manager.agentCall({
        kind: 'allow',
        sessionId: 's1',
        terminalId: created.id,
        allowed: false,
      })
      finishSample!([{ pid: pty.pid, parentPid: 1, name: 'pwsh.exe' }])
      const answer = await pending
      expect(answer).toMatchObject({ error: { code: 'stopped' } })
      expect(pty.written).toEqual([])
    }

    // (b2) Session turn ends during async Windows process sampling -> stopped, zero bytes written.
    {
      const { id, pty } = await startIdleAgentTerminal()
      const { pending } = await runWithSuspendedPostControlSample(id, 'echo after-turn-end')
      manager.turnEnded('s1')
      finishSample!([{ pid: pty.pid, parentPid: 1, name: 'pwsh.exe' }])
      const answer = await pending
      expect(answer).toMatchObject({ error: { code: 'stopped' } })
      expect(pty.written).toEqual([])
    }

    // (c) User takes over (control -> 'you') during sampling -> held, zero bytes written.
    {
      const { id, pty } = await startIdleAgentTerminal()
      const { pending } = await runWithSuspendedPostControlSample(id, 'echo during-takeover')
      expect(manager.takeOver(id)).toBe(true)
      finishSample!([{ pid: pty.pid, parentPid: 1, name: 'pwsh.exe' }])
      const answer = await pending
      expect(answer).toEqual({ result: { kind: 'held' } })
      expect(pty.written).toEqual([])
    }

    // (d) Auto-reuse path (runReusedTerminal) rejects a restarted terminal during sampling.
    {
      const { id, pty: oldPty } = await startIdleAgentTerminal()
      let notifySuspended!: () => void
      const suspended = new Promise<void>((resolve) => {
        notifySuspended = resolve
      })
      windowsProcesses.mockImplementationOnce(async () => {
        suspendNextSample = true
        onSuspend = notifySuspended
        return ptys.map((p) => ({ pid: p.pid, parentPid: 1, name: 'pwsh.exe' }))
      })
      const pending = manager.agentCall({
        kind: 'run',
        sessionId: 's1',
        agentId: 'claude-code',
        folder: 'C:\\work\\app',
        command: 'echo auto-reuse-restart',
      })
      await suspended
      const restartPromise = manager.restart(id)
      await vi.advanceTimersByTimeAsync(10)
      await restartPromise
      const restartedPty = ptys.at(-1)!
      expect(restartedPty).not.toBe(oldPty)
      finishSample!([{ pid: oldPty.pid, parentPid: 1, name: 'pwsh.exe' }])
      const answer = await pending
      expect(answer).toMatchObject({ result: { kind: 'terminal' } })
      expect(terminalOf(answer)).not.toBe(id)
      expect(oldPty.written).toEqual([])
      expect(restartedPty.written).toEqual([])
    }

    // (e) Normal Windows existing-terminal run without interleaving still writes after sampling.
    {
      const { id, pty } = await startIdleAgentTerminal()
      const { pending } = await runWithSuspendedPostControlSample(id, 'echo still-valid')
      finishSample!([{ pid: pty.pid, parentPid: 1, name: 'pwsh.exe' }])
      const answer = await pending
      expect(answer).toMatchObject({
        result: { kind: 'terminal', reused: true, terminal: { id } },
      })
      expect(pty.written).toEqual(['echo still-valid\r'])
    }

    await manager.dispose()
  })
})
