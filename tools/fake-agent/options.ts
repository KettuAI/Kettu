// Scenario selection and options, from the prompt text and the environment.

export const SCENARIOS = [
  'basic-turn',
  'long-stream',
  'tool-storm',
  'permission',
  'parallel-permissions',
  'cancel',
  'long-turn',
  'quiet-turn',
  'crash',
  'error',
  'auth-required',
  'out-of-credit',
  'empty-reply',
  'limit-stop',
  'large-history',
  'slow-start',
  'all-updates',
  'subagent',
  'plan',
  'background',
  'agy-daemon',
  'requests',
  'thinking',
  'reasoning',
  'svg',
  'shell',
  'usage',
  'extra-usage',
  'status',
  'context',
  'recall',
  'instructions',
  'attachments',
  'chinese',
  'artifacts',
  'report',
  'tables',
  'cards',
  'open-site',
  'browser',
  'device',
  'computer',
  'approvals',
  'content',
  'media',
  'web-images',
  'screenshots',
] as const

export type ScenarioName = (typeof SCENARIOS)[number]

export const SCENARIO_DESCRIPTIONS: Record<ScenarioName, { description: string; hint?: string }> = {
  'basic-turn': {
    description: 'A short answer with markdown, then reads, an edit, a new file and a test run',
  },
  'long-stream': {
    description: '200 KB of markdown in small chunks',
    hint: '--rate <updates per second> --size <bytes, such as 200k>',
  },
  'tool-storm': {
    description: '500 tool calls with updates for each',
    hint: '--count <n> --pace <ms each call runs and waits after>',
  },
  permission: {
    description: 'A command that needs approval, with all four option kinds',
    hint: '--withdraw <ms>',
  },
  'parallel-permissions': { description: 'Three tool calls asking for permission at once' },
  cancel: { description: 'A long turn that honors cancellation', hint: '--ignore-cancel' },
  'long-turn': {
    description: 'Thinks, reads, runs commands and edits until you cancel, as the context grows',
  },
  'quiet-turn': {
    description: 'One command that runs until you cancel the turn, with nothing new coming in',
  },
  crash: { description: 'Exits mid-turn with a non-zero code', hint: '--code <n> --silent' },
  error: {
    description: 'Fails the turn with an internal error',
    hint: '--silent --hold <ms before it fails, or until cancelled>',
  },
  'auth-required': {
    description: 'Signs the agent out; requests fail until you sign in, then the retry answers',
  },
  'out-of-credit': {
    description: 'Fails the turn as a provider out of credit does; the retry answers',
  },
  'empty-reply': {
    description:
      'Thinks, then answers with only a line break; the next turn tells what it was sent',
  },
  'limit-stop': {
    description: 'Uses up the 5-hour window, then fails the turn as Claude Code does at a limit',
  },
  'large-history': {
    description: 'Makes reopening this session replay 1,000 entries',
    hint: '--entries <n>',
  },
  'slow-start': { description: 'Explains how to start the agent slowly (set at launch)' },
  'all-updates': { description: 'Sends every session update variant once, plus an unknown one' },
  subagent: {
    description: 'Runs a subagent in a child session with a permission request',
    hint: '--then <ms the subagent runs on after the turn>',
  },
  plan: {
    description: 'A plan whose items progress while the agent works',
    hint: '--step <ms each step takes>',
  },
  background: {
    description: 'Starts a command in the background, as Claude Code does with run_in_background',
  },
  'agy-daemon': {
    description: 'Starts a server whose call runs on past the turn, as Google Antigravity does',
    hint: '--then <ms after the turn the server ends>',
  },
  requests: {
    description: "Reports a request's usage as claude-agent-acp does, then the result's",
    hint: '--hold <ms before the turn ends> --then <ms until it answers by itself> --at-end',
  },
  thinking: { description: 'A long thought, then an answer' },
  reasoning: {
    description: 'Long raw reasoning between runs of work, beside short thoughts and messages',
    hint: '--summaries',
  },
  svg: { description: 'A reply with svg code blocks: a diagram, a badge and bare path data' },
  shell: {
    description: 'A reply with shell blocks to run: one line, several lines and a password prompt',
  },
  usage: {
    description: "The plan limits, as Claude Code's /usage reports them",
    hint: '--plain --unreadable',
  },
  'extra-usage': {
    description:
      'The 5-hour window used up while extra usage lets requests through, as Claude Code reports it',
    hint: 'off: the window reset; refused: still used up and extra usage no longer covers it',
  },
  status: { description: "The plan limits, as Codex's /status reports them" },
  context: { description: "What fills the context, as Claude Code's /context reports it" },
  recall: { description: 'Answers with your previous message, as the agent remembers it' },
  instructions: {
    description: 'Answers with the text its session was started with in its system prompt',
  },
  attachments: { description: 'Lists the images, files and links the prompt carried' },
  chinese: { description: 'A long answer in Chinese, with every Markdown block' },
  artifacts: {
    description: "Makes or changes a canvas through Kettu's artifacts service, then reads it",
    hint:
      '--read <artifact id> --site <image in the project> --type <document|slides|sheet> ' +
      '--from <folder in the project>... --until-cancel --child <id> ' +
      '--meta <session id|none> --execute --write <artifact id> --frame <file|id|name> --every <ms a streamed piece waits>',
  },
  'open-site': {
    description: 'Opens a site through the browser tools, which asks the user for a new one',
    hint: '<url>',
  },
  browser: {
    description: "Calls Kettu's browser tools in turn, calling again while the user has the page",
    hint: '<browser_* tool> [arguments as JSON] [; wait <ms> ; ...]',
  },
  device: {
    description: 'Calls one of the device tools with JSON arguments and reports its answer',
    hint: '<tool> <json arguments>',
  },
  computer: {
    description: "Calls Kettu's computer use tools in turn and says what they answered",
    hint: '<computer_* tool> [arguments as JSON] [; wait <ms> ; ...]',
  },
  approvals: {
    description: 'A command of two steps, then an edit with its diff, each asking first',
    hint: 'single',
  },
  report: { description: 'Short Chinese notes between runs of work, then a report' },
  tables: {
    description: 'Five tables: long, wide, long paths and a URL, many columns, and Chinese',
  },
  cards: {
    description:
      'Every card an agent can draw in its reply, only the ones named, or one it makes with save',
    hint: 'chart choice ... | save',
  },
  content: {
    description:
      'Every kind of reply content: text, lists, links, a table, maths, commands, a diff and blocks',
  },
  'web-images': {
    description:
      'Pictures on the web: alone, in a table, behind a redirect, gone, in a sentence and held back',
  },
  media: {
    description: "Pictures, a video and a file that cannot play, from the project's media folder",
  },
  screenshots: {
    description:
      "Tool calls that take screenshots and read the project's media folder pictures, for the thumbnails on folded rows",
  },
}

export interface ScenarioOptions {
  rate: number // updates per second, for long-stream
  size: number // bytes, for long-stream
  count: number // tool calls, for tool-storm
  paceMs: number // tool-storm: how long each call runs, and the wait before the next
  ignoreCancel: boolean
  withdrawMs: number | null // permission: withdraw the request after this long
  exitCode: number
  entries: number // large-history: the entries its replay synthesizes
  plain: boolean // usage: Claude Code's own text, as the adapter forwards it when its report fails
  // usage: a reply without limits, as an account without a plan gets; FAKE_AGENT_USAGE=unreadable
  // gives it to the `/usage` Kettu runs itself.
  unreadable: boolean
  stepMs: number // plan: how long each step's tool call runs
  holdMs: number // requests: open after its request; error: before it fails; not scaled
  // requests: when it answers by itself after the turn; subagent: when the subagent, left running
  // past the turn, ends; agy-daemon: when the server ends; not scaled
  thenMs: number | null
  atEnd: boolean // requests: usage only as the turn ends, as OpenCode reports it
  read: string | null // artifacts: the artifact to read instead
  site: string | null // artifacts: an image of the project, for a page of several files instead
  type: string | null // artifacts: a type to make an artifact of instead, document, slides, sheet or diagram
  from: string[] // artifacts: folders of the project to make one artifact of each instead
  untilCancel: boolean // artifacts: the turn runs on after its calls until it is cancelled
  child: string | null // artifacts: the calls come from this subagent session, as OpenCode's do
  meta: string | null // artifacts: the session id the calls name instead; none names none
  execute: boolean // artifacts: the calls run inside one tool call, as OpenCode's Code Mode runs them
  write: string | null // artifacts: the artifact to change with one write whose arguments stream
  frame: string | null // artifacts: canvas frame file, id or name to target with --write or --read
  everyMs: number // artifacts: how long each streamed piece of a write's arguments waits
  silent: boolean // error, crash: fails before writing anything
  summaries: boolean // reasoning: short summaries in place of the raw reasoning
  // titles: a branch name is held until this file exists, FAKE_AGENT_BRANCH_NAME_GATE
  branchNameGate: string | null
}

export interface ScenarioChoice {
  scenario: ScenarioName | 'compact'
  options: ScenarioOptions
  text: string // the prompt without the command; for a command, its words before the first flag
}

export type Env = Record<string, string | undefined>

function isScenario(name: string): name is ScenarioName {
  return (SCENARIOS as readonly string[]).includes(name)
}

function parseSize(value: string | undefined): number | null {
  if (!value) return null
  const match = /^(\d+(?:\.\d+)?)\s*([km]?)b?$/i.exec(value.trim())
  if (!match) return null
  const unit = match[2]!.toLowerCase()
  const factor = unit === 'k' ? 1024 : unit === 'm' ? 1024 * 1024 : 1
  return Math.round(Number(match[1]) * factor)
}

function parseNumber(value: string | undefined): number | null {
  if (value === undefined) return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function flagValue(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === `--${name}`) {
      const next = args[i + 1]
      return next !== undefined && !next.startsWith('--') ? next : ''
    }
    if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3)
  }
  return undefined
}

/** Every value a flag that may repeat was given, in order. */
function flagValues(args: string[], name: string): string[] {
  const values: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const next = args[i + 1]
    if (arg === `--${name}` && next !== undefined && !next.startsWith('--')) values.push(next)
    else if (arg.startsWith(`--${name}=`)) values.push(arg.slice(name.length + 3))
  }
  return values
}

/**
 * `/scenario <name> [text] [--flags]` or `/<name> [text] [--flags]` picks a scenario; any other
 * text runs the default, `FAKE_AGENT_SCENARIO` or `basic-turn`. Flags override the environment.
 */
export function chooseScenario(prompt: string, env: Env): ScenarioChoice {
  const trimmed = prompt.trim()
  const words = trimmed.split(/\s+/)
  let scenario: ScenarioName | 'compact' | null = null
  let args: string[] = []
  let text = trimmed
  const first = words[0] ?? ''
  if (first === '/scenario' && words[1] && isScenario(words[1])) {
    scenario = words[1]
    args = words.slice(2)
  } else if (first.startsWith('/')) {
    const name = first.slice(1)
    if (isScenario(name) || name === 'compact') {
      scenario = name
      args = words.slice(1)
    }
  }
  if (scenario) {
    const flag = args.findIndex((arg) => arg.startsWith('--'))
    text = (flag === -1 ? args : args.slice(0, flag)).join(' ')
  }
  if (!scenario) {
    const fallback = env.FAKE_AGENT_SCENARIO
    if (fallback && isScenario(fallback)) {
      scenario = fallback
    } else if (
      /\bart_[0-9A-HJKMNP-TV-Z]{26}\b/.test(trimmed) &&
      /\bthr_[0-9A-HJKMNP-TV-Z]{26}\b/.test(trimmed)
    ) {
      scenario = 'artifacts'
    } else {
      scenario = 'basic-turn'
    }
  }

  const withdraw = flagValue(args, 'withdraw')
  const options: ScenarioOptions = {
    rate: parseNumber(flagValue(args, 'rate')) || parseNumber(env.FAKE_AGENT_RATE) || 200,
    size: parseSize(flagValue(args, 'size')) ?? parseSize(env.FAKE_AGENT_SIZE) ?? 200 * 1024,
    count: parseNumber(flagValue(args, 'count')) ?? parseNumber(env.FAKE_AGENT_COUNT) ?? 500,
    paceMs: parseNumber(flagValue(args, 'pace')) ?? 2,
    ignoreCancel:
      flagValue(args, 'ignore-cancel') !== undefined || env.FAKE_AGENT_IGNORE_CANCEL === '1',
    withdrawMs: withdraw === undefined ? null : withdraw === '' ? 1500 : parseNumber(withdraw),
    exitCode: parseNumber(flagValue(args, 'code')) ?? 3,
    entries: historyEntries(env, parseNumber(flagValue(args, 'entries'))),
    plain: flagValue(args, 'plain') !== undefined,
    unreadable:
      flagValue(args, 'unreadable') !== undefined || env.FAKE_AGENT_USAGE === 'unreadable',
    stepMs: parseNumber(flagValue(args, 'step')) ?? 300,
    holdMs: parseNumber(flagValue(args, 'hold')) ?? 0,
    thenMs: parseNumber(flagValue(args, 'then')),
    atEnd: flagValue(args, 'at-end') !== undefined,
    read: flagValue(args, 'read') || null,
    site: flagValue(args, 'site') || null,
    type: flagValue(args, 'type') || null,
    from: flagValues(args, 'from'),
    untilCancel: flagValue(args, 'until-cancel') !== undefined,
    child: flagValue(args, 'child') || null,
    meta: flagValue(args, 'meta') || null,
    execute: flagValue(args, 'execute') !== undefined,
    write: flagValue(args, 'write') || null,
    frame: flagValue(args, 'frame') || null,
    everyMs: parseNumber(flagValue(args, 'every')) ?? 90,
    silent: flagValue(args, 'silent') !== undefined,
    summaries: flagValue(args, 'summaries') !== undefined,
    branchNameGate: env.FAKE_AGENT_BRANCH_NAME_GATE || null,
  }
  return { scenario, options, text }
}

/** The size of a large-history replay: the flag, else `FAKE_AGENT_HISTORY_ENTRIES`, else 1,000. */
export function historyEntries(env: Env, flag: number | null = null): number {
  return flag || parseNumber(env.FAKE_AGENT_HISTORY_ENTRIES) || 1000
}

/** Multiplies every delay; 0 runs scenarios as fast as possible, for tests. */
export function delayScale(env: Env): number {
  return parseNumber(env.FAKE_AGENT_DELAY_SCALE) ?? 1
}
