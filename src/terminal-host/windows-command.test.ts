import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalCallAnswer } from '@shared/terminal-agent'
import type { TerminalInfo } from '@shared/terminal-host'
import { ProjectRegistry } from './projects'
import { type PtyProcess, TerminalManager } from './terminals'
import type { WindowsProcess } from './windows-busy'

const SHELL_PID = 4000
const FOLDER = 'C:\\work\\app'
const PROMPT = `PS ${FOLDER}> `

function windowsHost(shellPath: string | null = null) {
  let emit: (data: string) => void = () => undefined
  const written: string[] = []
  const infos: TerminalInfo[] = []
  const pty: PtyProcess = {
    pid: SHELL_PID,
    process: 'pwsh.exe',
    onData: (listener) => {
      emit = listener
      return { dispose: () => undefined }
    },
    onExit: () => ({ dispose: () => undefined }),
    write: (data) => void written.push(data),
    resize: () => undefined,
    kill: () => undefined,
    pause: () => undefined,
    resume: () => undefined,
  }
  const projects = new ProjectRegistry('win32', async (path) => path)
  projects.set([FOLDER])
  // The shell's descendants as [pid, parent, name]; null when the table cannot be read.
  const table: { children: [number, number, string][] | null } = { children: [] }
  const snapshot = vi.fn(async (): Promise<readonly WindowsProcess[] | null> => {
    if (!table.children) return null
    return [
      { pid: SHELL_PID, parentPid: 500, name: 'pwsh.exe' },
      { pid: 4001, parentPid: SHELL_PID, name: 'conhost.exe' },
      ...table.children.map(([pid, parentPid, name]) => ({ pid, parentPid, name })),
    ]
  })
  const manager = new TerminalManager({
    platform: 'win32',
    appVersion: '0.0.0',
    env: { SystemRoot: 'C:\\Windows' },
    projects,
    findOnPath: async (program) => (program === 'pwsh.exe' ? 'C:\\pwsh\\pwsh.exe' : null),
    loadPty: async () => () => pty,
    sink: {
      data: () => undefined,
      replay: () => undefined,
      info: (info) => infos.push(info),
      removed: () => undefined,
    },
    windowsProcesses: snapshot,
  })
  if (shellPath) manager.setShellPath(shellPath)
  return { manager, table, snapshot, infos, written, emit: (data: string) => emit(data) }
}

type Host = ReturnType<typeof windowsHost>

/** Runs `command` as an agent does, up to its echo and the end of its line. */
async function run(host: Host, command: string, prompt = PROMPT): Promise<string> {
  const answer = await host.manager.agentCall({
    kind: 'run',
    sessionId: 's1',
    agentId: 'codex',
    folder: FOLDER,
    command,
  })
  if (!('result' in answer) || answer.result.kind !== 'terminal') throw new Error('not run')
  host.emit(prompt)
  await vi.advanceTimersByTimeAsync(200)
  expect(host.written.at(-1)).toBe(`${command}\r`)
  host.emit(`${command}\r\n`)
  return answer.result.terminal.id
}

async function read(host: Host, terminalId: string): Promise<boolean> {
  const answer = await host.manager.agentCall({
    kind: 'read',
    sessionId: 's1',
    terminalId,
    lines: 20,
  })
  if (!('result' in answer) || answer.result.kind !== 'output') throw new Error('not read')
  return answer.result.terminal.busy
}

function wait(host: Host, terminalId: string): Promise<TerminalCallAnswer> {
  return host.manager.agentCall({ kind: 'wait', sessionId: 's1', terminalId, lines: 20 })
}

describe('the state of a command in a Windows terminal', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('runs from Enter until the prompt is back, for a command started directly', async () => {
    const host = windowsHost()
    const id = await run(host, 'node build.js')
    expect(await read(host, id)).toBe(true)
    host.table.children = [[5000, SHELL_PID, 'node.exe']]
    await vi.advanceTimersByTimeAsync(1_500)
    expect(host.infos.at(-1)?.busy).toBe(true)

    // A silent build goes quiet, but neither ends nor idles.
    const quiet = wait(host, id)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(await quiet).toMatchObject({ result: { reason: 'quiet', terminal: { busy: true } } })

    const ended = wait(host, id)
    await vi.advanceTimersByTimeAsync(500)
    host.table.children = []
    host.emit(`done\r\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await ended).toMatchObject({ result: { reason: 'ended', terminal: { busy: false } } })
    expect(host.infos.at(-1)?.busy).toBe(false)
  })

  it('stays running while a .cmd script moves from one child process to the next', async () => {
    const host = windowsHost()
    const id = await run(host, 'mvn.cmd test-compile')
    host.table.children = [
      [5000, SHELL_PID, 'cmd.exe'],
      [5001, 5000, 'java.exe'],
    ]
    await vi.advanceTimersByTimeAsync(15_000)
    host.table.children = [[5000, SHELL_PID, 'cmd.exe']]
    host.emit('[INFO] Compiling module-b\r\n')
    await vi.advanceTimersByTimeAsync(15_000)
    expect(await read(host, id)).toBe(true)
    host.table.children = []
    host.emit(`[INFO] BUILD SUCCESS\r\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await read(host, id)).toBe(false)
  })

  it('reads the process table rarely through a long build, and not at all once it ended', async () => {
    const host = windowsHost()
    await run(host, 'mvn.cmd test-compile')
    host.table.children = [[5000, SHELL_PID, 'cmd.exe']]
    // Three minutes with a line every 4 s.
    for (let at = 0; at < 180_000; at += 4_000) {
      host.emit('[INFO] Downloading\r\n')
      await vi.advanceTimersByTimeAsync(4_000)
    }
    expect(host.snapshot.mock.calls.length).toBeLessThanOrEqual(19)
    host.table.children = []
    host.emit(PROMPT)
    await vi.advanceTimersByTimeAsync(2_000)
    const calls = host.snapshot.mock.calls.length
    await vi.advanceTimersByTimeAsync(300_000)
    expect(host.snapshot.mock.calls.length).toBe(calls)
  })

  it('is idle at the prompt with a process left behind it, and follows the next command', async () => {
    const host = windowsHost()
    const id = await run(host, 'Start-Process server.exe -NoNewWindow')
    host.table.children = [[5000, SHELL_PID, 'server.exe']]
    host.emit(PROMPT)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await read(host, id)).toBe(false)

    host.manager.input(id, 'node build.js')
    host.manager.input(id, '\r')
    host.table.children.push([6000, SHELL_PID, 'node.exe'])
    host.emit('node build.js\r\n')
    await vi.advanceTimersByTimeAsync(1_500)
    expect(host.infos.at(-1)?.busy).toBe(true)
    // Its prompt is not the one before, so only the processes tell that it ended.
    host.table.children.pop()
    host.emit('[12:01:07] app # ')
    await vi.advanceTimersByTimeAsync(15_000)
    expect(host.infos.at(-1)?.busy).toBe(false)
  })

  it('never calls a command idle when the process table cannot be read', async () => {
    const host = windowsHost()
    host.table.children = null
    const id = await run(host, 'node build.js')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await read(host, id)).toBe(true)
    expect(host.infos.at(-1)?.busy).toBe(true)
    // Failures are retried ever more slowly.
    expect(host.snapshot.mock.calls.length).toBeLessThanOrEqual(8)
    host.table.children = []
    host.emit(PROMPT)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await read(host, id)).toBe(false)
  })

  it('stays running in ssh and wsl, even at a prompt like the one before', async () => {
    for (const client of ['ssh.exe', 'wsl.exe']) {
      const host = windowsHost()
      const id = await run(host, client)
      host.table.children = [[5000, SHELL_PID, client]]
      host.emit(PROMPT)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(await read(host, id)).toBe(true)
    }
  })

  it('goes by the prompt alone in a WSL shell, whose processes Windows does not list', async () => {
    const host = windowsHost('C:\\Windows\\System32\\wsl.exe')
    const id = await run(host, 'make', 'me@pc:~$ ')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await read(host, id)).toBe(true)
    host.emit('done\r\nme@pc:~$ ')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(await read(host, id)).toBe(false)
    expect(host.snapshot).not.toHaveBeenCalled()
  })

  it('broadcasts completion for a short Windows reply command that finishes before the first check', async () => {
    const host = windowsHost()
    const pending = host.manager.agentCall({
      kind: 'reply',
      sessionId: 's1',
      agentId: 'codex',
      folder: FOLDER,
      command: "Write-Output 'done'",
      fromDevice: false,
    })
    await vi.advanceTimersByTimeAsync(0)
    host.emit(PROMPT)
    await vi.advanceTimersByTimeAsync(200)
    const answer = await pending
    if (!('result' in answer) || answer.result.kind !== 'terminal') throw new Error('not reply')
    const { id } = answer.result.terminal
    expect(host.written.at(-1)).toBe("Write-Output 'done'\r")

    // Command finishes immediately before the first process snapshot; busy was never true.
    host.emit(`Write-Output 'done'\r\ndone\r\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(500)
    const latest = host.infos.filter((info) => info.id === id).at(-1)
    expect(latest).toMatchObject({ busy: false, commandCompleted: true })
    expect(latest?.commandPending).toBeUndefined()
  })

  it('updates a long Windows reply command by actual process state after Ctrl+C', async () => {
    const host = windowsHost()
    const pending = host.manager.agentCall({
      kind: 'reply',
      sessionId: 's1',
      agentId: 'codex',
      folder: FOLDER,
      command: 'node slow.js',
      fromDevice: false,
    })
    await vi.advanceTimersByTimeAsync(0)
    host.emit(PROMPT)
    await vi.advanceTimersByTimeAsync(200)
    const answer = await pending
    if (!('result' in answer) || answer.result.kind !== 'terminal') throw new Error('not reply')
    const { id } = answer.result.terminal
    host.table.children = [[5000, SHELL_PID, 'node.exe']]
    host.emit('node slow.js\r\nrunning\r\n')
    await vi.advanceTimersByTimeAsync(1_500)
    expect(host.infos.at(-1)).toMatchObject({ id, busy: true })
    expect(host.infos.at(-1)?.commandCompleted).toBeUndefined()

    // Let the watcher enter its quiet slow-poll interval, then send Ctrl+C while the child stays alive.
    await vi.advanceTimersByTimeAsync(15_000)
    host.manager.input(id, '\x03')
    await vi.advanceTimersByTimeAsync(1_500)
    expect(host.infos.at(-1)).toMatchObject({ id, busy: true })
    expect(host.infos.at(-1)?.commandCompleted).toBeUndefined()

    // Once Ctrl+C actually terminates the child, completion is reported promptly even without a matching prompt.
    host.table.children = []
    host.manager.input(id, '\x03')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(host.infos.at(-1)).toMatchObject({ id, busy: false, commandCompleted: true })
    expect(host.infos.at(-1)?.commandPending).toBeUndefined()

    // Ctrl+C sent before the first check also follows actual process state (stays running if ignored, ends once exited).
    const earlyStopHost = windowsHost()
    const earlyPending = earlyStopHost.manager.agentCall({
      kind: 'reply',
      sessionId: 's1',
      agentId: 'codex',
      folder: FOLDER,
      command: 'node trap-sigint.js',
      fromDevice: false,
    })
    await vi.advanceTimersByTimeAsync(0)
    earlyStopHost.emit(PROMPT)
    await vi.advanceTimersByTimeAsync(200)
    const earlyAnswer = await earlyPending
    if (!('result' in earlyAnswer) || earlyAnswer.result.kind !== 'terminal') {
      throw new Error('not reply')
    }
    const earlyId = earlyAnswer.result.terminal.id
    earlyStopHost.table.children = [[5100, SHELL_PID, 'node.exe']]
    earlyStopHost.emit('node trap-sigint.js\r\n')
    await vi.advanceTimersByTimeAsync(200)
    earlyStopHost.manager.input(earlyId, '\x03')
    await vi.advanceTimersByTimeAsync(400)
    expect(earlyStopHost.infos.at(-1)).toMatchObject({ id: earlyId, busy: true })
    expect(earlyStopHost.infos.at(-1)?.commandCompleted).toBeUndefined()

    earlyStopHost.table.children = []
    earlyStopHost.manager.input(earlyId, '\x03')
    earlyStopHost.emit(`^C\r\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(1_200)
    expect(earlyStopHost.infos.at(-1)).toMatchObject({
      id: earlyId,
      busy: false,
      commandCompleted: true,
    })
  })

  it('clears commandPending while a Windows script is held on a startup prompt and resumes once typed', async () => {
    const host = windowsHost()
    const pending = host.manager.agentCall({
      kind: 'script',
      sessionId: 's1',
      folder: FOLDER,
      name: 'Held',
      command: 'echo ok',
      fromDevice: false,
    })
    await vi.advanceTimersByTimeAsync(0)
    host.emit('Update profile? [y/n]: ')
    await vi.advanceTimersByTimeAsync(3_100)
    const answer = await pending
    if (!('result' in answer) || answer.result.kind !== 'terminal') throw new Error('not held')
    const { id } = answer.result.terminal
    expect((await host.manager.list())[0]).toMatchObject({ id, commandHeld: true })
    expect((await host.manager.list())[0]?.commandPending).toBeUndefined()

    // Answering the startup prompt must not start a premature watch before the script is typed.
    host.manager.input(id, 'n\r')
    host.emit(`\r\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(200)
    expect(host.written.at(-1)).toBe('echo ok\r')
    expect((await host.manager.list())[0]?.commandPending).toBe(true)

    host.emit(`echo ok\r\nok\r\n${PROMPT}`)
    await vi.advanceTimersByTimeAsync(500)
    expect((await host.manager.list())[0]).toMatchObject({
      id,
      busy: false,
      commandCompleted: true,
    })
    expect((await host.manager.list())[0]?.commandPending).toBeUndefined()
  })

  it('marks a Windows project script as pending until confirmed finished, while idle shells are not', async () => {
    const cmdPrompt = `${FOLDER}>`
    const host = windowsHost('C:\\Windows\\System32\\cmd.exe')
    const idle = await host.manager.create('win', {
      projectPath: FOLDER,
      sessionId: 's1',
      cols: 80,
      rows: 24,
    })
    expect(idle.busy).toBe(false)
    expect(idle.commandPending).toBeUndefined()

    const scriptHost = windowsHost('C:\\Windows\\System32\\cmd.exe')
    const pending = scriptHost.manager.agentCall({
      kind: 'script',
      sessionId: 's1',
      folder: FOLDER,
      name: 'Marker QUIT',
      command: 'node marker.cjs',
      fromDevice: false,
    })
    await vi.advanceTimersByTimeAsync(0)
    scriptHost.emit(`Microsoft Windows\r\n${cmdPrompt}`)
    await vi.advanceTimersByTimeAsync(200)
    const answer = await pending
    if (!('result' in answer) || answer.result.kind !== 'terminal') throw new Error('not script')
    const { id } = answer.result.terminal

    // 700 ms after START, before the first process snapshot completes, busy is still false but pending is true.
    scriptHost.table.children = [[5000, SHELL_PID, 'node.exe']]
    scriptHost.emit('node marker.cjs\r\nSTART 5000 1\r\n')
    await vi.advanceTimersByTimeAsync(700)
    const early = (await scriptHost.manager.list()).find((info) => info.id === id)
    expect(early).toMatchObject({ busy: false, commandPending: true })
    expect(early?.commandCompleted).toBeUndefined()

    // First process snapshot confirms busy=true and drops commandPending.
    await vi.advanceTimersByTimeAsync(500)
    const confirmed = (await scriptHost.manager.list()).find((info) => info.id === id)
    expect(confirmed).toMatchObject({ busy: true })
    expect(confirmed?.commandPending).toBeUndefined()

    // Once the child exits and the prompt returns, both busy and commandPending clear.
    scriptHost.table.children = []
    scriptHost.emit(`END 5000 2\r\n${cmdPrompt}`)
    await vi.advanceTimersByTimeAsync(2_000)
    const finished = (await scriptHost.manager.list()).find((info) => info.id === id)
    expect(finished).toMatchObject({ busy: false, commandCompleted: true })
    expect(finished?.commandPending).toBeUndefined()

    // A short project script that ends before the first snapshot also clears commandPending once confirmed.
    const shortHost = windowsHost('C:\\Windows\\System32\\cmd.exe')
    const shortPending = shortHost.manager.agentCall({
      kind: 'script',
      sessionId: 's1',
      folder: FOLDER,
      name: 'Quick',
      command: 'echo done',
      fromDevice: false,
    })
    await vi.advanceTimersByTimeAsync(0)
    shortHost.emit(`Microsoft Windows\r\n${cmdPrompt}`)
    await vi.advanceTimersByTimeAsync(200)
    const shortAnswer = await shortPending
    if (!('result' in shortAnswer) || shortAnswer.result.kind !== 'terminal') {
      throw new Error('not short script')
    }
    const shortId = shortAnswer.result.terminal.id
    expect(
      (await shortHost.manager.list()).find((info) => info.id === shortId)?.commandPending,
    ).toBe(true)
    shortHost.emit(`echo done\r\ndone\r\n${cmdPrompt}`)
    await vi.advanceTimersByTimeAsync(500)
    const shortDone = (await shortHost.manager.list()).find((info) => info.id === shortId)
    expect(shortDone).toMatchObject({ busy: false, commandCompleted: true })
    expect(shortDone?.commandPending).toBeUndefined()
  })
})
