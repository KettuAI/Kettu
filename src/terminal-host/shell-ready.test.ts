import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ProjectRegistry } from './projects'
import { readTtyModes } from './password'
import { loadNodePty } from './pty-loader'
import { type ShellState, shellReadiness } from './shell-ready'
import { TerminalManager } from './terminals'

const LINE_EDITOR = { echo: false, icanon: false }
const COOKED = { echo: true, icanon: true }
const ONE_KEY = { echo: true, icanon: false }

function ready(state: Partial<ShellState>): ReturnType<typeof shellReadiness> {
  return shellReadiness({
    shell: 'zsh',
    paste: false,
    modes: null,
    busy: false,
    tail: '',
    heldLine: null,
    elapsedMs: 200,
    ...state,
  })
}

describe('whether a shell waits for a command', () => {
  it('tells a line editor from a question a startup file asks', () => {
    expect(ready({ paste: true })).toBe('prompt')
    expect(ready({ modes: LINE_EDITOR, tail: '$ ' })).toBe('prompt')
    const question = '[oh-my-zsh] Would you like to update? [Y/n] '
    for (const modes of [LINE_EDITOR, COOKED, ONE_KEY]) {
      expect(ready({ modes, tail: question, elapsedMs: 60_000 })).toBe('no')
    }
    expect(ready({ modes: LINE_EDITOR, busy: true, tail: 'Pick a file' })).toBe('no')
  })

  it('knows the prompt of a shell without a line editor', () => {
    expect(ready({ shell: 'dash', modes: COOKED, tail: '$ ' })).toBe('prompt')
    expect(ready({ shell: 'dash', modes: COOKED, tail: 'Name: ' })).toBe('no')
  })

  it('goes by the line the cursor waits on where there are no modes', () => {
    expect(ready({ tail: 'PowerShell 7.6.3\r\nPS C:\\work> ' })).toBe('likely')
    expect(ready({ tail: 'PowerShell 7.6.3\r\n', elapsedMs: 5000 })).toBe('no')
    expect(ready({ tail: 'my own prompt', elapsedMs: 200 })).toBe('no')
    expect(ready({ tail: 'my own prompt', elapsedMs: 3000 })).toBe('likely')
    expect(
      ready({ tail: 'Update now? [Y] Yes [N] No (default is "Y"): ', elapsedMs: 60_000 }),
    ).toBe('no')
    // An answer half typed is not a prompt.
    expect(ready({ tail: 'Name: Bo', heldLine: 'Name:', elapsedMs: 60_000 })).toBe('no')
  })
})

const unix = process.platform !== 'win32'
// CI installs without building node-pty for Linux; there the fake pty's cases stand in.
const pty = unix
  ? await loadNodePty(process.platform as 'darwin' | 'linux').then(
      () => true,
      () => false,
    )
  : false

describe.runIf(pty && existsSync('/bin/bash'))('a real shell whose startup file asks', () => {
  let home: string
  let manager: TerminalManager | null = null
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'kettu-shell-'))
  })
  afterEach(async () => {
    await manager?.dispose()
    manager = null
    await rm(home, { recursive: true, force: true })
  })

  async function open(shell: string) {
    const projects = new ProjectRegistry('linux', async (path) => path)
    projects.set([home])
    let output = ''
    const platform = process.platform as 'darwin' | 'linux'
    const terminals = new TerminalManager({
      platform,
      appVersion: '0.0.0',
      env: { HOME: home, ZDOTDIR: home, PATH: '/usr/bin:/bin', SHELL: shell },
      projects,
      loadPty: () => loadNodePty(platform),
      ttyModes: (pty) => readTtyModes(platform, pty.ptsName!),
      sink: {
        data: (_, data) => (output += data),
        replay: () => undefined,
        info: () => undefined,
        removed: () => undefined,
      },
    })
    manager = terminals
    const run = (command: string) =>
      terminals.agentCall({
        kind: 'script',
        sessionId: 's1',
        folder: home,
        command,
        name: 'Test',
        fromDevice: false,
      })
    const text = async () => {
      const [info] = await terminals.list()
      return terminals.attach('test', info!.id).replay + output
    }
    const until = (wanted: RegExp) =>
      expect.poll(text, { timeout: 15_000, interval: 50 }).toMatch(wanted)
    return { terminals, run, text, until }
  }

  it('holds the command back until the user answered', { timeout: 40_000 }, async () => {
    const rc = 'read -p "Update? [Y/n] " answer; echo "answer=<$answer>"\n'
    await writeFile(join(home, '.bash_profile'), rc)
    const { terminals, run, text, until } = await open('/bin/bash')
    expect(await run('echo ran-$((40+2))')).toMatchObject({ result: { kind: 'terminal' } })
    const [info] = await terminals.list()
    expect(info?.commandHeld).toBe(true)
    expect(await text()).not.toContain('echo ran')
    terminals.input(info!.id, 'n\r')
    await until(/answer=<n>[\s\S]*ran-42/)
    expect((await terminals.list())[0]?.commandHeld).toBeUndefined()
  })

  it.runIf(existsSync('/bin/zsh'))(
    'asks about updates only in a terminal the user opened',
    { timeout: 40_000 },
    async () => {
      const rc =
        '[[ "$DISABLE_AUTO_UPDATE" = true ]] || { printf "Update? [Y/n] "; read -r -k 1 a; echo "a=<$a>"; }\n'
      await writeFile(join(home, '.zshrc'), rc)
      const { terminals, run, text, until } = await open('/bin/zsh')
      await run('echo ran-$((40+2))')
      await until(/ran-42/)
      expect(await text()).not.toContain('Update?')
      terminals.kill((await terminals.list())[0]!.id)
      await terminals.create('test', { projectPath: home, cols: 80, rows: 24 })
      await until(/Update\? \[Y\/n\]/)
    },
  )
})
