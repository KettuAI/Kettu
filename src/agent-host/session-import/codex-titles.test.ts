import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { codexDiskReader } from './core-cli-readers'
import { MAX_FIRST_PROMPT_BYTES } from './codex-titles'
import { SessionImportDiscoveryService } from './discovery-service'
import type { DiskReaderContext } from './reader-types'

let home: string
let codexDir: string

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'kettu-codex-titles-'))
  codexDir = path.join(home, '.codex')
  await mkdir(path.join(codexDir, 'sessions', '2026', '12', '20'), { recursive: true })
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

const at = '2026-12-20T10:00:00.000Z'
const line = (type: string, payload: unknown): string =>
  JSON.stringify({ timestamp: at, type, payload })
const userItem = (...texts: string[]): string =>
  line('response_item', {
    type: 'message',
    role: 'user',
    content: texts.map((text) => ({ type: 'input_text', text })),
  })
const developer = (bytes: number): string =>
  line('response_item', {
    type: 'message',
    role: 'developer',
    content: [{ type: 'input_text', text: '\u8bf4'.repeat(Math.ceil(bytes / 3)) }],
  })
const prompt = (message: string): string => line('event_msg', { type: 'user_message', message })
const idOf = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

async function rollout(n: number, lines: string[]): Promise<string> {
  const id = idOf(n)
  const file = path.join(codexDir, 'sessions', '2026', '12', '20', `rollout-${id}.jsonl`)
  const meta = line('session_meta', { id, cwd: home, timestamp: at })
  await writeFile(file, `${[meta, ...lines].join('\n')}\n`, 'utf8')
  return id
}

const context = (): DiskReaderContext => ({
  configDir: codexDir,
  env: {},
  home,
  platform: process.platform as Platform,
  now: () => Date.now(),
})

function makeService(): SessionImportDiscoveryService {
  return new SessionImportDiscoveryService({
    platform: process.platform as Platform,
    home,
    env: async () => ({}),
    settings: () => ({ agents: {}, addedAgents: [] }),
    listAgents: () => [],
    runningRuntime: () => null,
    isProjectRegistered: () => false,
    findImported: () => null,
  })
}

describe('Codex session titles', () => {
  it('lists at once and reads on for a prompt after long instructions (#10028)', async () => {
    const late = await rollout(1, [
      developer(400_000),
      userItem(
        '# AGENTS.md instructions for /repo',
        '<environment_context>x</environment_context>',
      ),
      prompt('Fix the login page'),
    ])
    const beyond = await rollout(2, [developer(MAX_FIRST_PROMPT_BYTES), prompt('Too far in')])
    const service = makeService()
    const list = async () =>
      new Map(
        (await service.discover({ harnessIds: ['codex'] })).sessions.map((s) => [
          s.acpSessionId,
          s,
        ]),
      )

    const listed = await list()
    expect(listed.get(late)).toMatchObject({ title: null, titlePending: true })
    expect(listed.get(beyond)).toMatchObject({ title: null, titlePending: true })

    const keys = [...listed.values()].map((s) => s.dedupeKey)
    const titles = await service.readTitles([...keys, 'codex\0/elsewhere\0unlisted'])
    expect(titles).toEqual([
      {
        dedupeKey: listed.get(late)!.dedupeKey,
        title: 'Fix the login page',
        firstPrompt: 'Fix the login page',
      },
    ])

    const again = await list()
    expect(again.get(late)?.title).toBe('Fix the login page')
    expect(again.get(late)?.titlePending).toBeUndefined()

    // One imported before its title was asked for gets it too.
    const candidate = await makeService().resolveCandidate({
      harnessId: 'codex',
      nativeSessionId: late,
    })
    expect(candidate?.session.title).toBe('Fix the login page')
  })

  it('takes the latest name in Codex before the first prompt (#10028)', async () => {
    const id = await rollout(1, [prompt('Fix the login page')])
    const other = await rollout(2, [prompt('Something else')])
    const index = path.join(codexDir, 'session_index.jsonl')
    await writeFile(index, `${JSON.stringify({ id, thread_name: 'Old name' })}\nnot json\n`)
    await appendFile(index, `${JSON.stringify({ id, thread_name: 'Login work' })}\n`)

    const { sessions } = await codexDiskReader.list(context())
    const titles = new Map(sessions.map((s) => [s.nativeSessionId, s.title]))
    expect(titles.get(id)).toBe('Login work')
    expect(titles.get(other)).toBe('Something else')
    expect(await codexDiskReader.preview!(context(), id)).toMatchObject({
      title: 'Login work',
      firstPrompt: 'Fix the login page',
    })
  })

  it('never takes what Codex adds to a prompt for a title (#10028)', async () => {
    const cases: [string[], string | null][] = [
      [[userItem('<user_instructions>Be brief</user_instructions>'), prompt('A')], 'A'],
      [[userItem('# AGENTS.md instructions for /r', '<environment_context>', 'B')], 'B'],
      [[userItem('<image name=[Image #1]>', '</image>', 'C')], 'C'],
      [
        [
          prompt(
            '# Context from my IDE setup:\n\n## Open tabs:\n- a.ts\n\n## My request for Codex:\nD\n',
          ),
        ],
        'D',
      ],
      [[prompt('# Context from my IDE setup:\n\n## Open tabs:\n- a.ts')], null],
      [[userItem('<permissions instructions>x'), userItem('<turn_aborted>')], null],
    ]
    const ids = await Promise.all(cases.map(([lines], n) => rollout(n, lines)))
    const { sessions } = await codexDiskReader.list(context())
    const titles = new Map(sessions.map((s) => [s.nativeSessionId, s.title]))
    expect(ids.map((id) => titles.get(id))).toEqual(cases.map(([, title]) => title))
    expect(sessions.some((s) => s.titlePending)).toBe(false)
  })
})
