// Runs ./restart-child.ts, a whole agent host with a fake agent and a fake channel, in a process
// that really ends: suddenly, by its own PID, at a moment the test waits for. Only a test file that
// runs in a process of its own may use it.

import { fork, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { build } from 'vite'
import type { HostMethod, HostParams, HostResult } from '@shared/agent-host'
import type { BotRequest, BotRequestSource } from '@shared/bots'
import { pageRuntime } from '../../../tools/build/page-runtime.ts'

/** Moments a host can be told to stop at; nothing past it happens until the process ends. */
export type HoldPoint =
  | 'session opens'
  | 'options are set'
  | 'session resumes'
  | 'turn is saved'
  | 'message leaves the line'

export type ChildCall =
  | { kind: 'request'; method: string; params: unknown }
  | { kind: 'dispatch'; botId: string; source: BotRequestSource; title: string }
  | { kind: 'say'; botId: string; id: string; text: string; access: 'act' | 'ask' }
  | { kind: 'finish'; text: string }
  | { kind: 'speak'; text: string }
  | { kind: 'hold'; point: HoldPoint }
  | { kind: 'quit' }

export interface AgentPrompt {
  session: string
  text: string
  kinds: string[]
  /** What the agent's session was set to since it was opened or resumed. */
  settings: Record<string, string>
}

export type ChildNews =
  | { type: 'ready'; project: string }
  | { type: 'held'; point: HoldPoint }
  | ({ type: 'prompt' } & AgentPrompt)
  | { type: 'answer'; messageId: string | null; body: string }
  | { type: 'result'; n: number; result?: unknown; error?: string }

const ROOT = path.resolve('.')

export interface RestartBundle {
  script: string
  remove(): Promise<void>
}

/** Bundles the child once for all tests of a file. */
export async function bundleRestartChild(): Promise<RestartBundle> {
  // Inside node_modules, so that the bundle finds the packages it leaves out.
  const cache = path.join(ROOT, 'node_modules/.cache')
  await mkdir(cache, { recursive: true })
  const outDir = await mkdtemp(path.join(cache, 'restart-child-'))
  await build({
    configFile: false,
    root: ROOT,
    logLevel: 'error',
    plugins: [
      pageRuntime(path.join(ROOT, 'src/shared/artifact-runtime/runtime.ts')),
      {
        name: 'kettu:no-test-runner',
        enforce: 'pre',
        resolveId: (id) => (id === 'vitest' ? '\0vitest' : null),
        load: (id) => (id === '\0vitest' ? 'export const onTestFinished = () => {}' : null),
      },
    ],
    resolve: { alias: { '@shared': path.join(ROOT, 'src/shared') } },
    build: {
      ssr: path.join(ROOT, 'src/agent-host/testing/restart-child.ts'),
      outDir,
      minify: false,
      rolldownOptions: { output: { format: 'cjs', entryFileNames: 'child.cjs' } },
    },
  })
  return {
    script: path.join(outDir, 'child.cjs'),
    remove: () => rm(outDir, { recursive: true, force: true }),
  }
}

export interface RunningHost {
  project: string
  prompts: AgentPrompt[]
  answers: { messageId: string | null; body: string }[]
  request<M extends HostMethod>(method: M, params: HostParams<M>): Promise<HostResult<M>>
  /** A message in the shared app's one thread, by the ID the app gave it. */
  say(botId: string, id: string, text: string, access?: 'act' | 'ask'): Promise<unknown>
  /** Starts work in the Bot's own folder that `source` asked for. */
  dispatch(botId: string, source: BotRequestSource, title: string): Promise<BotRequest>
  /** Lets the agent answer the prompt that holds `text`. */
  finish(text: string): Promise<unknown>
  /** Has the agent say something in the turn of the prompt that holds `text`, and work on. */
  speak(text: string): Promise<unknown>
  /** Stops the host the next time it comes to `point`. */
  hold(point: HoldPoint): Promise<unknown>
  /** Resolves once the host stopped at `point`. */
  held(point: HoldPoint): Promise<void>
  prompted(text: string): Promise<AgentPrompt>
  /** Resolves with the first answer to the app's message `id`. */
  answered(id: string): Promise<{ messageId: string | null; body: string }>
  /** Ends the process at once, as a crash does. */
  kill(): Promise<void>
  quit(): Promise<void>
}

const running = new Set<ChildProcess>()

/** Ends what a failed test left running, each by the PID it was started with. */
export function endLeftHosts(): void {
  for (const child of running) child.kill('SIGKILL')
}

export async function startRestartHost(
  bundle: RestartBundle,
  dir: string,
  holds: HoldPoint[] = [],
): Promise<RunningHost> {
  const child = fork(bundle.script, [dir, JSON.stringify(holds)], {
    cwd: ROOT,
    execArgv: ['--no-warnings'],
    env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, TMPDIR: process.env.TMPDIR },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    serialization: 'advanced',
  })
  running.add(child)
  let output = ''
  child.stdout!.on('data', (data) => (output += String(data)))
  child.stderr!.on('data', (data) => (output += String(data)))
  const ended = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  void ended.then(() => running.delete(child))

  const news: ChildNews[] = []
  const looks = new Set<() => void>()
  const calls = new Map<number, (news: Extract<ChildNews, { type: 'result' }>) => void>()
  child.on('message', (raw) => {
    const item = raw as ChildNews
    if (item.type === 'result') {
      calls.get(item.n)?.(item)
      calls.delete(item.n)
      return
    }
    news.push(item)
    for (const look of [...looks]) look()
  })
  const until = <T>(what: string, find: () => T | undefined): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const over = (settle: () => void): void => {
        clearTimeout(timer)
        looks.delete(look)
        settle()
      }
      const look = (): void => {
        const found = find()
        if (found !== undefined) over(() => resolve(found))
      }
      const timer = setTimeout(() => {
        const prompts = JSON.stringify(news, null, 1).slice(-3_000)
        over(() => reject(new Error(`Timed out: ${what}\n${prompts}\n${output.slice(-3_000)}`)))
      }, 15_000)
      looks.add(look)
      void ended.then(() => over(() => reject(new Error(`Ended before: ${what}\n${output}`))))
      look()
    })
  let count = 0
  const call = <T>(body: ChildCall): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const n = ++count
      calls.set(n, ({ result, error }) =>
        error === undefined ? resolve(result as T) : reject(new Error(error)),
      )
      child.send({ n, call: body })
    })

  const { project } = await until('the host to start', () =>
    news.find((item) => item.type === 'ready'),
  )
  return {
    project,
    get prompts() {
      return news.filter((item) => item.type === 'prompt')
    },
    get answers() {
      return news.filter((item) => item.type === 'answer')
    },
    request: (method, params) => call({ kind: 'request', method, params }),
    say: (botId, id, text, access = 'act') => call({ kind: 'say', botId, id, text, access }),
    dispatch: (botId, source, title) => call({ kind: 'dispatch', botId, source, title }),
    hold: (point) => call({ kind: 'hold', point }),
    finish: (text) => call({ kind: 'finish', text }),
    speak: (text) => call({ kind: 'speak', text }),
    held: async (point) => {
      await until(`stop at "${point}"`, () =>
        news.find((item) => item.type === 'held' && item.point === point),
      )
    },
    prompted: (text) =>
      until(`the agent to get "${text}"`, () =>
        news.find((item) => item.type === 'prompt' && item.text.includes(text)),
      ) as Promise<AgentPrompt>,
    answered: (id) =>
      until(`an answer to ${id}`, () =>
        news.find((item) => item.type === 'answer' && item.messageId === id),
      ) as Promise<{ messageId: string | null; body: string }>,
    kill: async () => {
      child.kill('SIGKILL')
      await ended
    },
    quit: async () => {
      await call({ kind: 'quit' })
      await ended
    },
  }
}
