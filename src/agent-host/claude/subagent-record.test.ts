import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RequestsTarget } from '../model-requests/reader'
import { claudeSubagentRecord } from './subagent-record'

const SESSION = '459b2397-6065-4bb2-a404-e2dcdb372ac6'
const AGENT = 'ac80c9ea0d14738d5'

const target: RequestsTarget = {
  agentId: 'claude-code',
  cwd: '/project',
  acpSessionId: AGENT,
  configDir: null,
  parentAcpSessionId: SESSION,
}

const at = (seconds: number): string => new Date(1_750_000_000_000 + seconds * 1000).toISOString()

const prompt = (seconds: number) => ({
  type: 'user',
  timestamp: at(seconds),
  message: { role: 'user', content: 'Look at the tests' },
})

const result = (seconds: number) => ({
  type: 'user',
  timestamp: at(seconds),
  toolUseResult: {},
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1' }] },
})

const reply = (id: string, seconds: number, tokens: number, effort?: string) => ({
  type: 'assistant',
  timestamp: at(seconds),
  ...(effort ? { effort } : {}),
  message: { id, model: 'claude-haiku-5-5', content: [], usage: { output_tokens: tokens } },
})

const lines = (records: object[]): string => records.map((r) => `${JSON.stringify(r)}\n`).join('')

describe("a subagent's own record", () => {
  let home: string
  let file: string

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'kettu-subagent-'))
    const project = path.join(home, '.claude', 'projects', '-project')
    file = path.join(project, SESSION, 'subagents', `agent-${AGENT}.jsonl`)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(path.join(project, `${SESSION}.jsonl`), '')
  })

  afterEach(() => rm(home, { recursive: true, force: true }))

  const reader = () =>
    claudeSubagentRecord({ platform: 'darwin', home, env: () => Promise.resolve({}) })

  it('gives the effort and the speed, counting a response of several lines once', async () => {
    await writeFile(
      file,
      lines([
        prompt(0),
        reply('msg_1', 1, 100, 'high'),
        reply('msg_1', 2, 100, 'high'),
        result(10),
        reply('msg_2', 12, 300, 'high'),
      ]),
    )
    const read = await reader()(target)
    expect(read?.effort).toBe('high')
    expect(read?.speed?.last).toMatchObject({ tokens: 300, ms: 2000 })
    // The tool's eight seconds are not the model's.
    expect(read?.speed?.turn).toMatchObject({ tokens: 400, ms: 4000, requests: 2 })
  })

  it('reads on from where it stopped, with a response finished in between', async () => {
    const read = reader()
    await writeFile(file, lines([prompt(0), reply('msg_1', 1, 100, 'low')]))
    expect((await read(target))?.speed?.session).toMatchObject({ tokens: 100, ms: 1000 })

    const rest = lines([reply('msg_1', 2, 200, 'low'), result(3), reply('msg_2', 5, 100, 'max')])
    await appendFile(file, rest.slice(0, -20))
    expect((await read(target))?.speed?.session).toMatchObject({ tokens: 200, ms: 2000 })
    await appendFile(file, rest.slice(-20))
    expect(await read(target)).toMatchObject({
      effort: 'max',
      speed: { session: { tokens: 300, ms: 4000, requests: 2 } },
    })
  })

  it('knows no effort of a model without one, and nothing without a file', async () => {
    await writeFile(file, lines([prompt(0), reply('msg_1', 1, 10)]))
    expect(await reader()(target)).toEqual({ effort: null, speed: null })
    expect(await reader()({ ...target, acpSessionId: 'a0000000000000000' })).toBeNull()
  })
})
