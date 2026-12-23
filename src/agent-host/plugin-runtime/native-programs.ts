// The program of its own a plugin brings, while it runs: started with the plugin or when its
// script asks, talking to that script alone in lines of JSON, and gone when the script or the
// plugin is. One that keeps ending by itself is held down until the user starts it.

import { mkdir } from 'node:fs/promises'
import type { InstalledProgramStatus, PluginNative } from '@shared/plugin-native'
import { NATIVE_START_TRIGGER } from '@shared/plugin-native'
import { PLUGIN_MESSAGE_LIMIT_CHARS, type PluginLogLevel } from '@shared/plugin-host'
import { t } from '../i18n'
import { logText } from '../localized-error'
import { OpenFailure } from './open-app'
import type { AttachedProgram, PluginPrograms, ProgramExit } from './programs'

/** The largest message as JSON: what crosses to a script, with room for the event around it. */
export const MESSAGE_CHARS = PLUGIN_MESSAGE_LIMIT_CHARS - 100
/** What the program has not read yet, at most. */
const INPUT_WAITING_BYTES = 4 * 1024 * 1024
/** Messages waiting for the script beyond this make the program wait. */
const WAITING_MOST = 256
const WAITING_FEW = 32
const SCRIPT_LOOK_MS = 50
const ENDS_KEPT_DOWN = 3
const ENDS_WINDOW_MS = 60_000
const RESTART_MS = 1_000
/** Its input ends first, and it is asked and then made to stop when it still runs after this. */
const LEAVE_MS = 1_000
/** How long a stop waits for the program to be gone, which `SIGKILL` sees to well before. */
const GONE_MS = 5_000
const LOG_CHARS = 2_000
const MESSAGE = 'native.message'
const EXITED = 'native.exited'

/** A plugin that is on and brings a program. */
export interface NativePlugin {
  id: string
  /** Changes whenever the version in place does. */
  revision: string
  start: PluginNative['start']
  script: boolean
  bar: InstalledProgramStatus['bar']
}

export interface NativeProgramsDeps {
  programs: Pick<PluginPrograms, 'attach' | 'stopped' | 'dispose'>
  plugins: {
    installed(): NativePlugin[]
    /** The program's path, once every file of it was found to be what was checked. */
    ready(pluginId: string): Promise<{ file: string; app: boolean; cwd: string }>
    firstStart(pluginId: string): InstalledProgramStatus['firstStart']
    /** It has run, so the system does not ask about it any more. */
    ran(pluginId: string): void
  }
  /** Loads the plugin's script. */
  wake(pluginId: string, trigger: string): Promise<void>
  loaded(pluginId: string): boolean
  /** Whether the script is being loaded, which its own calls already come from. */
  loading(pluginId: string): boolean
  /** Resolves once the script has heard of it, or could not. */
  deliver(pluginId: string, event: string, payload: unknown): Promise<void>
  /** Keeps that a program was started, for the plugin's page. */
  started(pluginId: string, file: string): void
  log(pluginId: string, level: PluginLogLevel, text: string): void
  changed(): void
  restartMs?: number
}

export type NativeOutcome =
  /** The script or the user stopped it. */
  | 'stopped'
  /** It ended by itself, and starts when the script asks again. */
  | 'ended'
  /** It ended by itself, and Kettu starts it again in a moment. */
  | 'restarting'
  /** It ended by itself too often, and stays down until the user starts it. */
  | 'down'

interface Own {
  plugin: NativePlugin
  state: InstalledProgramStatus['state']
  problem: string | null
  running: AttachedProgram | null
  launching: Promise<void> | null
  /** The round that `launching` is for: once `round` is another, its program is not wanted. */
  launchRound: number
  /** Changes when what is being started is not wanted any more. */
  round: number
  /** Whether Kettu starts it by itself soon, so that a message can wait for it. */
  coming: boolean
  stopping: boolean
  restart: ReturnType<typeof setTimeout> | null
  /** Looks again whether the script that is being loaded was. */
  look: ReturnType<typeof setTimeout> | null
  ends: number[]
  /** Whether it wrote anything, which it cannot before the system lets it run. */
  spoke: boolean
  queue: { event: string; payload: unknown }[]
  pumping: boolean
  /** How the last program ended, when the script was not loaded to hear it. */
  untold: { event: string; payload: unknown } | null
  /** Messages left out since the last line about them in the log. */
  lost: number
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms).unref?.())

export class NativePrograms {
  private readonly owns = new Map<string, Own>()
  /** Programs that are ending, which the next of the same plugin waits for. */
  private readonly leaving = new Map<string, Promise<void>>()
  private begun = false
  private closed = false

  constructor(private readonly deps: NativeProgramsDeps) {}

  status(pluginId: string): Omit<InstalledProgramStatus, 'own'> | null {
    const own = this.owns.get(pluginId)
    if (!own) return null
    return {
      bar: own.plugin.bar,
      state: own.state,
      problem: own.problem,
      firstStart: this.deps.plugins.firstStart(pluginId),
    }
  }

  /** The host has started up, so programs may start with their plugins from here on. */
  begin(): void {
    this.begun = true
    this.sync()
  }

  /** Takes the plugins that are on now: one that is not, or in another version, ends. */
  sync(): void {
    if (!this.begun || this.closed) return
    const installed = new Map(this.deps.plugins.installed().map((plugin) => [plugin.id, plugin]))
    for (const [id, own] of [...this.owns]) {
      if (installed.get(id)?.revision === own.plugin.revision) continue
      this.owns.delete(id)
      void this.end(id, own)
    }
    for (const plugin of installed.values()) {
      if (this.owns.has(plugin.id)) continue
      const own: Own = {
        plugin,
        state: 'stopped',
        problem: null,
        running: null,
        launching: null,
        launchRound: 0,
        round: 0,
        coming: false,
        stopping: false,
        restart: null,
        look: null,
        ends: [],
        spoke: false,
        queue: [],
        pumping: false,
        untold: null,
        lost: 0,
      }
      this.owns.set(plugin.id, own)
      if (plugin.start === 'auto' && plugin.bar === null) void this.bring(own)
    }
  }

  /** The script asks for it. */
  async start(pluginId: string): Promise<void> {
    const own = this.wanted(pluginId)
    if (own.running && !own.stopping) return
    if (own.state === 'down') {
      throw new Error(
        'The program ended by itself three times in a minute, so it stays down until the user ' +
          "starts it again on the plugin's page",
      )
    }
    if (!this.deps.loaded(pluginId)) this.lookAgain(own)
    await this.launch(own)
  }

  /** The user asks for it, after it stayed down or did not start. */
  async startByUser(pluginId: string): Promise<void> {
    const own = this.owns.get(pluginId)
    if (!own || own.plugin.bar !== null || own.running) return
    own.ends = []
    own.problem = null
    await this.bring(own)
  }

  /** The user turned the plugin on again, which lets go of what kept its program down. */
  revive(pluginId: string): void {
    const own = this.owns.get(pluginId)
    if (!own || own.running || own.launching || own.coming) return
    own.ends = []
    if (own.plugin.start === 'auto' && own.plugin.bar === null) void this.bring(own)
    else this.say(own, 'stopped')
  }

  /** The script does not want it any more. Kettu does not start it again by itself. */
  async stop(pluginId: string): Promise<void> {
    const own = this.wanted(pluginId)
    if (own.state === 'down' || own.state === 'failed') return
    await this.end(pluginId, own)
    this.say(own, 'stopped')
  }

  async send(pluginId: string, value: unknown): Promise<void> {
    const own = this.wanted(pluginId)
    const text = JSON.stringify(value) as string | undefined
    if (text === undefined) throw new Error('Give the value to send: anything JSON can write')
    if (text.length > MESSAGE_CHARS) {
      throw new Error('One message is at most 1 MB as JSON; send a larger one in parts')
    }
    if (!own.running && (this.launchingNow(own) || own.coming)) await this.launch(own)
    const stdin = own.running?.stdin
    if (!own.running || !stdin?.writable) {
      throw new Error('The program does not run; start it with native.start')
    }
    const line = Buffer.from(`${text}\n`, 'utf8')
    if (stdin.writableLength + line.length > INPUT_WAITING_BYTES) {
      throw new Error('The program has not read what it was sent; wait before sending more')
    }
    stdin.write(line)
  }

  /** The plugin's script is no longer loaded, and its program does not go on without it. */
  scriptStopped(pluginId: string): void {
    const own = this.owns.get(pluginId)
    if (!own?.plugin.script || this.deps.loaded(pluginId)) return
    if (!own.running && !own.launching) return
    // One that is being loaded may have started it, and is told of as stopped with every other.
    if (this.deps.loading(pluginId)) {
      this.lookAgain(own)
      return
    }
    void this.end(pluginId, own).then(() => {
      this.say(own, 'stopped')
      if (own.plugin.start === 'auto') this.bringLater(own)
    })
  }

  /** The plugin's script was loaded, or still is: it hears how its program ended before that. */
  scriptLoaded(pluginId: string): void {
    const own = this.owns.get(pluginId)
    if (!own?.untold || !this.deps.loaded(pluginId)) return
    own.queue.unshift(own.untold)
    own.untold = null
    if (!own.pumping) void this.pump(own)
  }

  /** A script that started its program and then failed to load is told of by nobody. */
  private lookAgain(own: Own): void {
    own.look ??= setTimeout(() => {
      own.look = null
      if (this.owns.get(own.plugin.id) === own) this.scriptStopped(own.plugin.id)
    }, SCRIPT_LOOK_MS)
  }

  /** Resolves once nothing of an uninstalled plugin runs any more. */
  async gone(pluginId: string): Promise<void> {
    const own = this.owns.get(pluginId)
    this.owns.delete(pluginId)
    if (own) await this.end(pluginId, own)
    await this.deps.programs.stopped(pluginId)
  }

  async dispose(): Promise<void> {
    this.closed = true
    for (const own of this.owns.values()) {
      own.round++
      own.stopping = true
      if (own.restart) clearTimeout(own.restart)
      if (own.look) clearTimeout(own.look)
      own.running?.hold(false)
      own.running?.stdin?.end()
    }
    this.owns.clear()
    await this.deps.programs.dispose()
  }

  private wanted(pluginId: string): Own {
    const own = this.owns.get(pluginId)
    if (!own || this.closed) throw new Error('The plugin was stopped')
    if (own.plugin.bar === 'system') {
      throw new Error('The plugin brings no program for this computer: its system or architecture')
    }
    if (own.plugin.bar === 'screen') {
      throw new Error(
        'This computer runs Kettu without its app, and the manifest does not say that the ' +
          'program works without a screen (native.headless)',
      )
    }
    return own
  }

  /** Starts the program as Kettu does by itself: its script first, which has to hear it. */
  private async bring(own: Own): Promise<void> {
    const { id, script } = own.plugin
    const round = own.round
    own.coming = true
    this.say(own, 'starting')
    try {
      if (script) await this.deps.wake(id, NATIVE_START_TRIGGER)
    } catch (error) {
      own.coming = false
      if (!this.current(own, round)) return
      this.deps.log(id, 'warn', `The program was not started: ${logText(error)}`)
      const reason = (error as Error).message.slice(0, 300)
      this.say(own, 'failed', t('plugins.program.scriptFailed', { reason }))
      return
    }
    if (!this.current(own, round)) return
    this.scriptLoaded(id)
    // What failed is on the plugin's page and in its log.
    await this.launch(own).catch(() => {})
  }

  private bringLater(own: Own): void {
    if (!this.current(own, own.round)) return
    own.coming = true
    this.say(own, 'starting')
    own.restart = setTimeout(() => {
      own.restart = null
      void this.bring(own)
    }, this.deps.restartMs ?? RESTART_MS)
  }

  private current(own: Own, round: number): boolean {
    return !this.closed && this.owns.get(own.plugin.id) === own && own.round === round
  }

  /** Starts it, once however many ask. */
  private launch(own: Own): Promise<void> {
    if (own.running && !own.stopping) return Promise.resolve()
    if (own.restart) clearTimeout(own.restart)
    own.restart = null
    const now = this.launchingNow(own)
    if (now) return now
    const launching = this.run(own).finally(() => {
      if (own.launching !== launching) return
      own.launching = null
      own.coming = false
    })
    own.launching = launching
    own.launchRound = own.round
    return launching
  }

  /** The start that goes on, unless the program was stopped meanwhile. */
  private launchingNow(own: Own): Promise<void> | null {
    return own.launchRound === own.round ? own.launching : null
  }

  private async run(own: Own): Promise<void> {
    const { id } = own.plugin
    const round = ++own.round
    const still = (): void => {
      if (!this.current(own, round)) throw new Error('The plugin was stopped')
    }
    this.say(own, 'starting')
    try {
      await this.leaving.get(id)
      still()
      const { file, app, cwd } = await this.deps.plugins.ready(id)
      still()
      await mkdir(cwd, { recursive: true })
      still()
      own.spoke = false
      let wanted = true
      const spoke = (): void => {
        if (own.spoke) return
        own.spoke = true
        this.deps.plugins.ran(id)
      }
      const lines = new Lines(MESSAGE_CHARS, (line) => this.message(own, line))
      const notes = new Lines(LOG_CHARS, (line) => {
        if (line !== null && line.trim() !== '') this.deps.log(id, 'info', `Program: ${line}`)
      })
      const running = await this.deps.programs.attach(
        id,
        { file, app, cwd },
        {
          stdout: (text) => {
            if (!wanted) return
            spoke()
            lines.push(text)
          },
          stderr: (text) => {
            if (!wanted) return
            spoke()
            notes.push(text)
          },
        },
        still,
      )
      if (!this.current(own, round)) {
        // Never taken in, so its end is no crash and the next start does not find it.
        wanted = false
        await running.end()
        still()
      }
      own.running = running
      // Told now, the end of the one before would pass for the end of this one.
      own.untold = null
      own.stopping = false
      this.deps.started(id, file)
      void running.ended.then((exit) => {
        lines.end()
        notes.end()
        this.ended(own, running, exit)
      })
      this.say(own, 'running')
    } catch (error) {
      // One that was stopped meanwhile did not fail.
      if (this.current(own, round)) this.fail(own, error)
      throw error
    }
  }

  private fail(own: Own, error: unknown): void {
    const { id } = own.plugin
    const said = (error as Error).message.trim()
    let problem = said
    if (error instanceof OpenFailure) {
      if (this.deps.plugins.firstStart(id)) problem = this.refused(id)
      else if (said === '') problem = t('plugins.program.endedAtOnce')
      else problem = t('plugins.program.notOpened', { reason: said.split('\n')[0]!.slice(0, 300) })
    }
    this.deps.log(id, 'error', `The program did not start: ${logText(error)}`)
    this.say(own, 'failed', problem)
  }

  /** Why an app macOS has not let run yet did not run. */
  private refused(pluginId: string): string {
    return this.deps.plugins.firstStart(pluginId) === 'refuses'
      ? t('plugins.program.macRefused')
      : t('plugins.program.macAsked')
  }

  private ended(own: Own, running: AttachedProgram, { code, signal }: ProgramExit): void {
    if (own.running !== running) return
    own.running = null
    const { id, start } = own.plugin
    // What it left behind ends with it, also what went its own way.
    void this.deps.programs.stopped(id)
    let outcome: NativeOutcome = 'stopped'
    if (!own.stopping) {
      if (!own.spoke && this.deps.plugins.firstStart(id)) {
        // Closed by the system before its first line: asking again at once would only nag.
        outcome = 'ended'
        this.say(own, 'failed', this.refused(id))
      } else {
        const now = Date.now()
        own.ends = [...own.ends.filter((at) => now - at < ENDS_WINDOW_MS), now]
        if (own.ends.length >= ENDS_KEPT_DOWN) {
          outcome = 'down'
          this.say(own, 'down', t('plugins.program.down'))
        } else {
          outcome = start === 'auto' ? 'restarting' : 'ended'
        }
      }
      const how = signal ?? (code === null ? '' : `code ${code}`)
      this.deps.log(id, 'warn', `The program ended by itself${how === '' ? '' : ` (${how})`}`)
    }
    this.tell(own, EXITED, { exitCode: code, signal, outcome })
    if (!this.deps.loaded(id)) this.keepEnd(own)
    if (outcome === 'restarting') this.bringLater(own)
    else if (outcome === 'ended' && own.state !== 'failed') this.say(own, 'stopped')
  }

  /** Ends the program, which is asked by the end of its input first. */
  private end(pluginId: string, own: Own): Promise<void> {
    const done = this.leave(pluginId, own).finally(() => {
      if (this.leaving.get(pluginId) === done) this.leaving.delete(pluginId)
    })
    this.leaving.set(pluginId, done)
    return done
  }

  private async leave(pluginId: string, own: Own): Promise<void> {
    own.round++
    own.stopping = true
    own.coming = false
    if (own.restart) clearTimeout(own.restart)
    own.restart = null
    const { running, launching } = own
    if (running) {
      // One that is held cannot finish writing, and so not leave by itself.
      running.hold(false)
      running.stdin?.end()
      await Promise.race([running.ended, delay(LEAVE_MS)])
    }
    void this.deps.programs.stopped(pluginId)
    if (running) await Promise.race([running.ended, delay(GONE_MS)])
    else if (launching) await Promise.race([launching.catch(() => {}), delay(LEAVE_MS)])
  }

  private message(own: Own, line: string | null): void {
    const { id, script } = own.plugin
    if (line === null) {
      this.deps.log(id, 'warn', 'The program wrote a line of more than 1 MB, which was left out')
      return
    }
    if (line.trim() === '') return
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      this.deps.log(id, 'warn', `The program wrote a line that is not JSON: ${line.slice(0, 200)}`)
      return
    }
    if (script) this.tell(own, MESSAGE, { message })
  }

  /** Tells the script in the order things happened, and lets the program wait for a slow one. */
  private tell(own: Own, event: string, payload: unknown): void {
    if (!own.plugin.script || this.owns.get(own.plugin.id) !== own) return
    if (event === MESSAGE && own.stopping && !this.deps.loaded(own.plugin.id)) {
      // Nobody is left to hear it, and holding the program would keep it from leaving.
      own.lost++
      return
    }
    own.queue.push({ event, payload })
    if (own.queue.length > WAITING_MOST) own.running?.hold(true)
    if (!own.pumping) void this.pump(own)
  }

  private async pump(own: Own): Promise<void> {
    const { id } = own.plugin
    own.pumping = true
    try {
      while (own.queue.length > 0 && this.owns.get(id) === own) {
        if (!this.deps.loaded(id)) {
          this.keepEnd(own)
          // A script may start its program while it is still being loaded, and hears nothing yet.
          if (!own.running && !own.launching) break
          await delay(SCRIPT_LOOK_MS)
          continue
        }
        const { event, payload } = own.queue.shift()!
        await this.deps.deliver(id, event, payload)
        if (own.queue.length <= WAITING_FEW) own.running?.hold(false)
      }
    } finally {
      this.lose(own, own.queue.length)
      own.queue = []
      own.pumping = false
      own.running?.hold(false)
    }
  }

  /** The script is not loaded: of a program that ended, only its end waits until it is. */
  private keepEnd(own: Own): void {
    const at = own.queue.findLastIndex(({ event }) => event === EXITED)
    if (at === -1) return
    const [end] = own.queue.splice(0, at + 1).slice(-1)
    this.lose(own, at)
    // With the next one running already, it would pass for the end of that one.
    if (!own.running) own.untold = end!
  }

  private lose(own: Own, count: number): void {
    const lost = own.lost + count
    own.lost = 0
    // The log of a plugin that was removed is not begun again.
    if (lost === 0 || this.closed || this.owns.get(own.plugin.id) !== own) return
    const text = `The script was not loaded, so it did not get ${lost} of the program's messages`
    this.deps.log(own.plugin.id, 'warn', text)
  }

  private say(own: Own, state: Own['state'], problem: string | null = null): void {
    if (own.state === state && own.problem === problem) return
    own.state = state
    own.problem = problem
    if (!this.closed && this.owns.get(own.plugin.id) === own) this.deps.changed()
  }
}

/** Splits text into lines; one longer than `max` is given as null once it has passed. */
class Lines {
  private rest = ''
  private skipping = false

  constructor(
    private readonly max: number,
    private readonly take: (line: string | null) => void,
  ) {}

  push(text: string): void {
    let from = 0
    for (;;) {
      const at = text.indexOf('\n', from)
      if (at === -1) break
      this.add(text.slice(from, at))
      this.end()
      from = at + 1
    }
    this.add(text.slice(from))
  }

  /** Gives what came since the last line. */
  end(): void {
    const line = this.rest
    this.rest = ''
    if (this.skipping) this.take(null)
    else if (line !== '') this.take(line)
    this.skipping = false
  }

  private add(text: string): void {
    if (this.skipping || text === '') return
    if (this.rest.length + text.length > this.max) {
      this.skipping = true
      this.rest = ''
    } else {
      this.rest += text
    }
  }
}
