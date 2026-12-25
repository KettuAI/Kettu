// The requests of an OMP session, from session files made here in a throwaway home (#9946).

import { appendFile, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRedactor } from '@shared/log/redact'
import type { ModelRequestsPage } from '@shared/model-requests'
import type { Platform } from '@shared/platform'
import { AcpMessages, acpModelRequests } from '../model-requests/acp-messages'
import { maskStrings } from '../model-requests/mask'
import { ompModelRequests } from '../model-requests/omp'
import type { RequestsTarget } from '../model-requests/reader'
import { folderName } from '../pi/session-files'

const read = vi.hoisted(() => ({ bytes: 0 }))
vi.mock('../usage/lines', async (original) => {
  const lines = await original<typeof import('../usage/lines')>()
  return {
    ...lines,
    fileSource: (file: string, size: number) => {
      const source = lines.fileSource(file, size)
      return {
        ...source,
        read: async (at: number, length: number) => {
          const bytes = await source.read(at, length)
          read.bytes += bytes.length
          return bytes
        },
        chunks: (start: number, signal?: AbortSignal) => {
          read.bytes += Math.max(0, size - start)
          return source.chunks(start, signal)
        },
      }
    },
  }
})

const homes: string[] = []
afterEach(async () => {
  await Promise.all(homes.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const T0 = Date.parse('2026-12-23T00:00:00.000Z')
const target: RequestsTarget = {
  agentId: 'omp',
  cwd: '/repo',
  acpSessionId: 's',
  configDir: null,
  parentAcpSessionId: null,
}

const entry = (type: string, id: string, at: number, more: Record<string, unknown>) =>
  `${JSON.stringify({ type, id, parentId: null, timestamp: new Date(T0 + at).toISOString(), ...more })}\n`

const user = (id: string, at: number, content: unknown, more: Record<string, unknown> = {}) =>
  entry('message', id, at, { message: { role: 'user', content, timestamp: T0 + at, ...more } })

const usage = (input: number, output: number, more: Record<string, unknown> = {}) => ({
  input,
  output,
  cacheRead: 30,
  cacheWrite: 0,
  totalTokens: input + output + 30,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
  ...more,
})

const reply = (id: string, at: number, more: Record<string, unknown> = {}) =>
  entry('message', id, at, {
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'Done.' }],
      provider: 'anthropic',
      model: 'claude-opus-5-6',
      usage: usage(10, 200),
      stopReason: 'stop',
      timestamp: T0 + at - 1_900,
      duration: 2_000,
      ttft: 500,
      ...more,
    },
  })

async function setup(content: string | null, mask = createRedactor()) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-omp-requests-'))
  homes.push(home)
  const agentDir = path.join(home, '.omp', 'agent')
  const dir = path.join(agentDir, 'sessions', folderName('/repo'))
  await mkdir(dir, { recursive: true })
  const fileOf = (id: string) => path.join(dir, `2026-12-23T00-00-00-000Z_${id}.jsonl`)
  const header = (id: string) =>
    `${JSON.stringify({ type: 'title', v: 1, title: 'x', pad: '' })}\n` +
    `${JSON.stringify({ type: 'session', version: 3, id, cwd: '/repo' })}\n`
  const file = fileOf('s')
  if (content !== null) await writeFile(file, header('s') + content)
  const store = new AcpMessages(() => T0)
  const make = () =>
    ompModelRequests({
      platform: process.platform as Platform,
      home,
      env: async () => ({}),
      memory: acpModelRequests(store),
      mask,
    })
  return { reader: make(), make, store, file, agentDir, fileOf, header }
}

const prompted = (store: AcpMessages, text: string) =>
  store.add('omp', 'out', {
    id: 1,
    method: 'session/prompt',
    params: { sessionId: 's', prompt: [{ type: 'text', text }] },
  })

describe('OMP model requests', () => {
  it('gives each request with its tokens, times and turn, also to a new process', async () => {
    const { make } = await setup(
      entry('model_change', 'm', 0, { model: 'anthropic/claude-opus-5-6', role: 'default' }) +
        user('u1', 1_000, 'Fix it') +
        reply('a1', 5_000, {
          content: [
            { type: 'thinking', thinking: 'Hm' },
            { type: 'toolCall', id: 'c', name: 'bash', arguments: { command: 'ls' } },
          ],
          usage: usage(10, 200, { reasoningTokens: 40, cttl: { ephemeral1h: 0 } }),
          stopReason: 'toolUse',
        }) +
        entry('message', 'r1', 6_000, {
          message: {
            role: 'toolResult',
            toolName: 'bash',
            content: [{ type: 'text', text: 'a.ts' }],
          },
        }) +
        // A title asked of a small model beside the conversation is a request with a cost too.
        entry('model_usage', 'mu', 6_500, {
          purpose: 'session-title',
          provider: 'anthropic',
          model: 'claude-haiku-5-5',
          usage: usage(3, 4),
          stopReason: 'stop',
          duration: 300,
          completion: { prompt: 'Name this', reply: 'Fixing' },
        }) +
        // OMP going on by itself is no turn of the user's.
        user('auto', 7_000, 'Continue', { synthetic: true }) +
        reply('a2', 9_000),
    )
    for (const reader of [make(), make()]) {
      const page = (await reader.page(target, null))!
      expect(page).toMatchObject({ source: 'omp', before: null })
      expect(page.turns).toHaveLength(1)
      expect(page.turns[0]).toMatchObject({ id: 'u1', prompt: 'Fix it', startedAt: T0 + 1_000 })
      const [first, side, last] = page.turns[0]!.requests
      expect(first).toMatchObject({
        id: 'a1',
        sentAt: T0 + 3_000,
        endedAt: T0 + 5_000,
        model: 'claude-opus-5-6',
        stop: 'toolUse',
        status: 'done',
        tokens: { input: 10, cacheRead: 30, output: 200, reasoning: 40, cacheWrite1h: 0 },
        sent: [{ kind: 'prompt', preview: 'Fix it' }],
      })
      expect(side).toMatchObject({
        model: 'claude-haiku-5-5',
        actions: [{ label: 'session-title' }],
        sent: [{ preview: 'Name this' }],
        received: [{ preview: 'Fixing' }],
        records: 1,
      })
      // The call beside it did not take what this one sent.
      expect(last!.sent.map((part) => part.preview)).toEqual(['a.ts', 'Continue'])
      expect(await reader.summary(target)).toMatchObject({
        source: 'omp',
        requests: 3,
        costUsd: 0.75,
        tokens: { input: 23, output: 404, reasoning: 40 },
        turns: { u1: 1 },
      })
      const raw = await reader.raw(target, last!.raw, false)
      expect(raw.records).toMatchObject([{ id: 'r1' }, { id: 'auto' }, { id: 'a2' }])
    }
  })

  it('does not take zeros for counts when the provider reported none', async () => {
    const none = { ...usage(0, 0, { tokensMissing: true }), cacheRead: 0, cost: { total: 0 } }
    const { reader } = await setup(user('u', 0, 'Hi') + reply('a', 3_000, { usage: none }))
    const page = (await reader.page(target, null))!
    expect(page.turns[0]!.requests[0]!.tokens).toMatchObject({ input: null, output: null })
    expect(await reader.summary(target)).toMatchObject({ requests: 1, tokens: null, costUsd: null })
  })

  it('stays with the messages in memory until the file has a request it knows', async () => {
    const { reader, store, file, header } = await setup(null)
    prompted(store, 'Hi')
    const kept = (await reader.page(target, null))!
    expect(kept).toMatchObject({ source: 'acp', whole: true, turns: [{ prompt: 'Hi' }] })
    expect(await reader.summary(target)).toMatchObject({ source: 'acp', requests: 1 })
    const raw = await reader.raw(target, kept.turns[0]!.requests[0]!.raw, false)
    expect(raw.records).toMatchObject([{ method: 'session/prompt' }])

    await writeFile(file, `${header('s')}{"type":"entry/v9","assistant":[]}\nnot json\n[1]\n`)
    expect(await reader.page(target, null)).toMatchObject({ source: 'acp' })

    // Half written: the request is there once its line is whole.
    const line = reply('a', 3_000)
    await appendFile(file, user('u', 0, 'Hi') + line.slice(0, 80))
    expect(await reader.page(target, null)).toMatchObject({ source: 'acp' })
    expect(await reader.summary(target)).toMatchObject({ source: 'acp' })
    await appendFile(file, line.slice(80))
    expect(await reader.page(target, null)).toMatchObject({ source: 'omp', turns: [{ id: 'u' }] })
    expect(await reader.summary(target)).toMatchObject({ source: 'omp', requests: 1 })
  })

  it('goes on past a compaction, and adds only what the file gained to its totals', async () => {
    const { reader, file, header } = await setup(user('u1', 0, 'One') + reply('a1', 3_000))
    expect(await reader.summary(target)).toMatchObject({ requests: 1 })
    await appendFile(
      file,
      user('u2', 4_000, 'Two') +
        entry('compaction', 'c', 5_000, {
          summary: 'What went before',
          firstKeptEntryId: 'u2',
          tokensBefore: 9_000,
        }) +
        reply('a2', 8_000),
    )
    // Asked twice at once, each line still counts once.
    const [one, two] = await Promise.all([reader.summary(target), reader.summary(target)])
    expect(one).toMatchObject({ requests: 2, turns: { u1: 1, u2: 2 }, tokens: { output: 400 } })
    expect(two).toEqual(one)
    const page = (await reader.page(target, null))!
    expect(page.turns.map((turn) => turn.id)).toEqual(['u1', 'u2'])
    expect(page.turns[1]!.requests[0]!.sent.map((part) => part.preview)).toEqual([
      'Two',
      'What went before',
    ])

    await writeFile(file, header('s') + user('u9', 0, 'Anew') + reply('a9', 3_000))
    expect(await reader.summary(target)).toMatchObject({ requests: 1, turns: { u9: 1 } })
  })

  it('reads a long file a page at a time, and its growth alone for the totals', async () => {
    const { reader, file } = await setup('')
    const handle = await open(file, 'a')
    const text = 'x'.repeat(60_000)
    for (let i = 0; i < 300; i++) {
      await handle.write(
        user(`u${i}`, i * 10_000, `Turn ${i}`) +
          reply(`a${i}`, i * 10_000 + 5_000, { content: [{ type: 'text', text }] }),
      )
    }
    const { size } = await handle.stat()
    await handle.close()

    read.bytes = 0
    const newest = (await reader.page(target, null))!
    expect(newest.turns.at(-1)!.id).toBe('u299')
    expect(newest.before).not.toBeNull()
    expect(read.bytes).toBeLessThan(size / 4)

    const ids: string[] = []
    let before: string | null = null
    do {
      const page: ModelRequestsPage = (await reader.page(target, before))!
      ids.unshift(...page.turns.map((turn) => turn.id))
      before = page.before
    } while (before !== null)
    expect(ids).toEqual(Array.from({ length: 300 }, (_, i) => `u${i}`))

    expect(await reader.summary(target)).toMatchObject({ requests: 300 })
    await appendFile(file, reply('more', 4_000_000))
    read.bytes = 0
    expect(await reader.summary(target)).toMatchObject({ requests: 301 })
    expect(read.bytes).toBeLessThan(20_000)
  }, 20_000)

  it('follows a session that moved on to another file', async () => {
    const { reader, agentDir, fileOf, header } = await setup(user('u', 0, 'Old') + reply('a', 1))
    await writeFile(fileOf('t'), header('t') + user('v', 0, 'New') + reply('b', 3_000))
    expect(await reader.page(target, null)).toMatchObject({ turns: [{ id: 'u' }] })
    await writeFile(path.join(agentDir, 'acp-session-handles.json'), JSON.stringify({ s: 't' }))
    expect(await reader.page(target, null)).toMatchObject({ turns: [{ id: 'v' }] })
  })

  it('shows no secret of the file or of the messages in memory', async () => {
    const key = `sk-${'a1B2'.repeat(8)}`
    const { reader, store, file, header } = await setup(null)
    const shown = async () => {
      const page = (await reader.page(target, null))!
      const raws = page.turns.flatMap((turn) => turn.requests.map((request) => request.raw))
      const all = await Promise.all(raws.map((raw) => reader.raw(target, raw, true)))
      return { source: page.source, text: JSON.stringify([page, all]) }
    }
    prompted(store, `Use ${key}`)
    const kept = await shown()
    expect(kept.source).toBe('acp')
    expect(kept.text).not.toContain('a1B2')
    expect(kept.text).toContain('Use <redacted>')

    await writeFile(
      file,
      header('s') +
        // Cut in the middle of the key, a preview must not show its first half either.
        user('u', 0, `${'word '.repeat(37)}${key}`) +
        reply('a', 3_000, {
          content: [
            {
              type: 'toolCall',
              id: 'c',
              name: 'bash',
              arguments: { command: `curl -H "x-api-key: ${key}"`, env: { DB_PASSWORD: 'my dog' } },
            },
          ],
          stopReason: 'error',
          errorMessage: `401 for ${key}`,
        }),
    )
    const recorded = await shown()
    expect(recorded.source).toBe('omp')
    expect(recorded.text).not.toContain('a1B2')
    expect(recorded.text).not.toContain('my dog')
    // The counts beside them are no secrets.
    expect(recorded.text).toContain('"totalTokens":240')
  })

  describe('with the home folder written as ~', () => {
    const mask = createRedactor({
      home: '/Users/ann',
      platform: 'darwin',
      secrets: () => ['made-up-value-42'],
    })

    it('keeps the text under a name that is a path in the home folder', async () => {
      const args = { '/Users/ann/project': 'trusted by the user', '/Users/ann': ['one', 'two'] }
      const call = { type: 'toolCall', id: 'c', name: 'trust', arguments: args }
      const { reader } = await setup(
        user('u', 0, 'Hi') + reply('a', 3_000, { content: [call] }),
        mask,
      )
      const page = (await reader.page(target, null))!
      const raw = await reader.raw(target, page.turns[0]!.requests[0]!.raw, true)
      expect(raw.records.at(-1)).toMatchObject({ message: { content: [{ arguments: args }] } })
    })

    it('hides the value of a secret name, wherever the name lies', () => {
      const masked = maskStrings(
        {
          password: 'my dog',
          '/Users/ann/.api_key': 'my dog',
          '/Users/ann/notes': 'uses made-up-value-42 here',
          '/Users/ann/max_tokens': '4096',
        },
        mask,
      )
      expect(masked).toEqual({
        password: '<redacted>',
        '/Users/ann/.api_key': '<redacted>',
        '/Users/ann/notes': 'uses <redacted> here',
        '/Users/ann/max_tokens': '4096',
      })
    })

    it('hides every text of a list under a secret name', () => {
      const lists = { api_keys: ['first one', 'second'], '/Users/ann/x': ['first one', 'second'] }
      expect(maskStrings(lists, mask)).toEqual({
        api_keys: ['<redacted>', '<redacted>'],
        '/Users/ann/x': ['first one', 'second'],
      })
    })

    it('hides nested object strings under a secret name while keeping plain counts and flags', () => {
      const nested = {
        api_key: {
          value: 'fake plain text',
          nested: { label: 'fake inner value', list: ['fake item one', { raw: 'fake item two' }] },
          startsWithDigits: '123 fake words',
          braced: '{fake-braced-value}',
          count: 3,
          enabled: true,
          empty: '',
        },
        credentials: {
          user: 'fake-user',
          pass: 'fake pass phrase',
        },
        output_tokens_details: {
          thinking_tokens: 1379,
          cached: '4096',
        },
        ordinary: {
          value: 'visible text',
        },
      }
      expect(maskStrings(nested, mask)).toEqual({
        api_key: {
          value: '<redacted>',
          nested: { label: '<redacted>', list: ['<redacted>', { raw: '<redacted>' }] },
          startsWithDigits: '<redacted>',
          braced: '<redacted>',
          count: 3,
          enabled: true,
          empty: '',
        },
        credentials: {
          user: '<redacted>',
          pass: '<redacted>',
        },
        output_tokens_details: {
          thinking_tokens: 1379,
          cached: '4096',
        },
        ordinary: {
          value: 'visible text',
        },
      })
    })

    it('masks Cookie, Set-Cookie, auth, session, bearer, and spaced secret keys while preserving session ids and lookalikes', () => {
      const payload = {
        headers: {
          Cookie: 'sid=abc123; csrf=xyz789',
          'Set-Cookie': ['a=1; Path=/; HttpOnly', 'b=2; Secure'],
          'sEt-CoOkIe': 'c=3; HttpOnly',
          'X-Auth': 'x-auth-value',
        },
        auth: 'auth-value',
        session: 'session-value',
        bearer: 'bearer-value',
        'api key': 'api-key-value',
        'private key': 'private-key-value',
        author: 'Alice',
        authMode: 'oauth',
        sessionCount: 4,
        sessionId: 'kettu-session-1',
        session_id: 'claude-session-2',
      }
      expect(maskStrings(payload, mask)).toEqual({
        headers: {
          Cookie: '<redacted>',
          'Set-Cookie': ['<redacted>', '<redacted>'],
          'sEt-CoOkIe': '<redacted>',
          'X-Auth': '<redacted>',
        },
        auth: '<redacted>',
        session: '<redacted>',
        bearer: '<redacted>',
        'api key': '<redacted>',
        'private key': '<redacted>',
        author: 'Alice',
        authMode: 'oauth',
        sessionCount: 4,
        sessionId: 'kettu-session-1',
        session_id: 'claude-session-2',
      })
    })
  })
})
