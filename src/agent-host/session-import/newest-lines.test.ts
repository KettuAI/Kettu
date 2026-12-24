// Which messages of a transcript larger than an import reads are kept, over made-up files.

import { appendFile, mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { bufferSource } from '../usage/lines'
import { MAX_REPLICA_FILE_BYTES } from './bounded-io'
import { readNewestTurns, streamNewestTurns } from './newest-lines'
import type { DiskReplicaTurn } from './reader-types'
import { diskReaderFor } from './readers-registry'

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kettu-newest-lines-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

type Role = 'user' | 'assistant'
const id = '11111111-1111-4111-8111-111111111111'
const at = '2026-12-20T10:00:00.000Z'
const texts = (turns: readonly DiskReplicaTurn[]): string[] => turns.map((turn) => turn.text)
const marks = (turns: readonly DiskReplicaTurn[]): boolean[] =>
  turns.map((turn) => turn.olderOmitted === true)

describe('a session file larger than an import reads (#10807)', () => {
  const plain = (role: Role, text: string): object => ({ role, content: text, timestamp: at })
  const nested = (role: Role, text: string): object => ({
    type: role,
    timestamp: at,
    message: { role, content: [{ type: 'text', text }] },
  })
  const codex = (role: Role, text: string): object => ({
    timestamp: at,
    type: 'event_msg',
    payload: { type: role === 'user' ? 'user_message' : 'agent_message', message: text },
  })
  const rollout = `sessions/2026/12/20/rollout-2026-12-20T10-00-00-${id}.jsonl`
  const pi = (role: Role, text: string): object => ({ ...nested(role, text), type: 'message' })
  const agents = [
    { harness: 'claude-code', file: `projects/p/${id}.jsonl`, record: nested },
    { harness: 'codex', file: rollout, record: codex },
    { harness: 'codex', file: `${rollout}.zst`, record: codex },
    { harness: 'pi', file: `sessions/p/2026_${id}.jsonl`, record: pi },
    { harness: 'omp', file: `sessions/p/2026_${id}.jsonl`, record: pi },
    {
      harness: 'antigravity',
      file: `.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`,
      record: plain,
    },
    { harness: 'gemini', file: `tmp/p/chats/session-${id}.jsonl`, record: plain },
    {
      harness: 'copilot',
      file: `session-state/${id}/events.jsonl`,
      record: (role: Role, text: string): object => ({
        type: `${role}.message`,
        timestamp: at,
        data: { content: text },
      }),
    },
    { harness: 'codebuddy', file: `projects/p/${id}.jsonl`, record: plain },
    { harness: 'qoder', file: `projects/p/${id}.jsonl`, record: plain },
    { harness: 'qoder-cn', file: `projects/p/${id}.jsonl`, record: plain },
    { harness: 'deepseek', file: `sessions/w/${id}/session.1.jsonl`, record: plain },
    { harness: 'kimi', file: `sessions/w/${id}/agents/main/wire.jsonl`, record: plain },
    { harness: 'cursor', file: `projects/p/agent-transcripts/${id}.jsonl`, record: plain },
  ] as const

  it.each(agents)('$harness keeps the end of $file', { timeout: 30_000 }, async (agent) => {
    const file = path.join(root, agent.file)
    await mkdir(path.dirname(file), { recursive: true })
    const line = (record: object): string => `${JSON.stringify(record)}\n`
    const filler = line({ type: 'tool_output', output: 'x'.repeat(100_000) })
    const oldest = line(agent.record('user', 'oldest prompt'))
    const newest =
      line(agent.record('user', 'newest prompt')) + line(agent.record('assistant', 'newest reply'))
    const write = (count: number): Promise<void> => {
      const text = oldest + filler.repeat(count) + newest
      return writeFile(file, file.endsWith('.zst') ? zstdCompressSync(text) : text)
    }
    const read = (): Promise<DiskReplicaTurn[]> =>
      diskReaderFor(agent.harness)!.extractTurns!(
        {
          configDir: root,
          env: {},
          home: root,
          platform: process.platform as Platform,
          now: () => Date.parse(at),
        },
        id,
        file,
      )

    await write(Math.ceil(MAX_REPLICA_FILE_BYTES / filler.length))
    const long = await read()
    expect(texts(long)).toEqual(['newest prompt', 'newest reply'])
    expect(marks(long)).toEqual([true, false])

    await write(3)
    const short = await read()
    expect(texts(short)).toEqual(['oldest prompt', 'newest prompt', 'newest reply'])
    expect(marks(short)).toEqual([false, false, false])
  })
})

describe('where a long transcript is cut (#10807)', () => {
  const parse = (line: string): { role?: Role; text?: string } | null => {
    try {
      return JSON.parse(line) as { role?: Role; text?: string }
    } catch {
      return null
    }
  }
  const say = (text: string, role: Role = 'user'): string => `${JSON.stringify({ role, text })}\n`
  const tool = (kind: string, bytes = 0): string =>
    `${JSON.stringify({ kind, call: 'c1', output: 'x'.repeat(bytes) })}\n`

  /** Reads `text` both ways, which must agree: from the end of a file and as a stream. */
  const read = async (
    text: string | Buffer,
    maxBytes: number,
    skipRepeats = false,
  ): Promise<DiskReplicaTurn[]> => {
    const file = path.join(root, 'transcript.jsonl')
    await writeFile(file, text)
    const turns = await readNewestTurns(file, parse, { maxBytes, skipRepeats })
    const streamed = await streamNewestTurns(bufferSource(Buffer.from(text)), parse, {
      maxBytes,
      skipRepeats,
    })
    expect(streamed).toEqual(turns)
    return turns
  }

  it('leaves nothing out of a file of exactly the limit, and one line of a larger one', async () => {
    for (const text of [say('one') + say('two'), (say('one') + say('two')).trimEnd()]) {
      const size = Buffer.byteLength(text)
      expect(marks(await read(text, size))).toEqual([false, false])
      const cut = await read(text, size - 1)
      expect(texts(cut)).toEqual(['two'])
      expect(marks(cut)).toEqual([true])
    }
  })

  it('reads on past a tool result whose call was cut off', async () => {
    const end = tool('result', 50) + say('done', 'assistant') + say('thanks')
    const text = say('run it') + tool('call') + end
    const turns = await read(text, Buffer.byteLength(end))
    expect(texts(turns)).toEqual(['done', 'thanks'])
    expect(marks(turns)).toEqual([true, false])
  })

  it('never shows half a character, wherever the limit falls', async () => {
    const words = ['\u4f60\u597d\u4e16\u754c', '\ud83e\udd8a\ud83e\udd8a', '\u00e9t\u00e9']
    const text = words.map((word) => say(word)).join('')
    for (let max = 1; max < Buffer.byteLength(text); max++) {
      const turns = texts(await read(text, max))
      expect(turns).toEqual(words.slice(words.length - turns.length))
    }
  })

  it('joins a line that spans the segments it is read in', async () => {
    const long = '\u4f60'.repeat(900_000)
    const turns = await read(say('first') + say(long) + say('last'), 8 * 1024 * 1024)
    expect(texts(turns)).toEqual(['first', long, 'last'])
    expect(marks(turns)).toEqual([false, false, false])
  })

  it('leaves out a last line that is still being written', async () => {
    const whole = say('one') + say('two')
    const half = Buffer.from(say('\u4e09\u4e09\u4e09')).subarray(0, -6)
    const turns = await read(Buffer.concat([Buffer.from(whole), half]), 1000)
    expect(texts(turns)).toEqual(['one', 'two'])
    expect(marks(turns)).toEqual([false, false])
  })

  it('passes over a line that is longer than the limit by itself', async () => {
    const huge = tool('result', 3 * 1024 * 1024)
    for (const text of [
      say('before') + huge + say('after'),
      say('before') + say('after') + huge,
      say('before') + say('after') + huge.trimEnd(),
      huge + say('before') + say('after'),
    ]) {
      const turns = await read(text, 1000)
      expect(texts(turns)).toEqual(['before', 'after'])
      expect(marks(turns)).toEqual([true, false])
    }
    expect(await read(huge, 1000)).toEqual([])
  })

  it('goes further back when the end holds no message', async () => {
    const turns = await read(say('old') + say('asked') + tool('result', 90).repeat(30), 1000)
    expect(texts(turns)).toEqual(['asked'])
    expect(marks(turns)).toEqual([true])
  })

  it('takes a message that is recorded twice once', async () => {
    const text = say('zero') + say('one').repeat(3) + say('two') + say('one')
    expect(texts(await read(text, 1000, true))).toEqual(['zero', 'one', 'two', 'one'])
    const cut = await read(text, Buffer.byteLength(say('one') + say('two') + say('one')), true)
    expect(texts(cut)).toEqual(['one', 'two', 'one'])
  })

  it('reads the file as it was when it grows or is cut short meanwhile', async () => {
    const file = path.join(root, 'live.jsonl')
    const filler = tool('result', 1024 * 1024)
    const text = say('one') + filler.repeat(3) + say('two')
    await writeFile(file, text)
    let changed: Promise<void> | null = null
    const during = (change: () => Promise<void>) => (line: string) => {
      changed ??= change()
      return parse(line)
    }
    const grown = await readNewestTurns(
      file,
      during(() => appendFile(file, say('three'))),
    )
    await changed
    expect(texts(grown)).toEqual(['one', 'two'])
    expect(marks(grown)).toEqual([false, false])

    await writeFile(file, text)
    changed = null
    const shortened = await readNewestTurns(
      file,
      during(() => truncate(file, say('one').length)),
    )
    await changed
    expect(texts(shortened)).toEqual(['one', 'two'])
  })

  it('reads nothing of a missing or an empty file', async () => {
    expect(await readNewestTurns(path.join(root, 'none.jsonl'), parse)).toEqual([])
    expect(await read('', 1000)).toEqual([])
  })
})
