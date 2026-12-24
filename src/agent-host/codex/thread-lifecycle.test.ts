// Archiving, restoring and deleting a thread Codex says it does not find, against a scripted
// app-server and a Codex home made for each test.

import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FakeAppServer, FakeRpcError, threadResponse } from '../testing/fake-app-server'
import { CodexConnection } from './connection'

const ID = '019b4c5e-7a10-7c3d-9e21-5f0a1b2c3d4e'
const NAME = `rollout-2026-01-02T03-04-05-${ID}.jsonl`
const NOT_FOUND = `thread ${ID} not found`

let home: string
let active: string
let archived: string

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'kettu-codex-lifecycle-'))
  active = path.join(home, 'sessions', '2026', '01', '02', NAME)
  archived = path.join(home, 'archived_sessions', NAME)
  await mkdir(path.dirname(active), { recursive: true })
  await mkdir(path.dirname(archived), { recursive: true })
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

async function connect() {
  const server = new FakeAppServer()
  server.on('initialize', () => ({ userAgent: 'kettu/0.180.0', codexHome: home }))
  server.on('thread/read', () => {
    throw new FakeRpcError(-32600, NOT_FOUND)
  })
  server.on('thread/resume', () => threadResponse(ID))
  const connection = new CodexConnection(
    server.transport,
    { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} },
    {
      spec: {
        command: '/opt/codex/bin/codex',
        args: ['app-server'],
        env: {},
        shell: false,
        display: { command: '/opt/codex/bin/codex', args: ['app-server'], env: {} },
      },
      env: { HOME: home },
      platform: 'darwin',
    },
  )
  await connection.initialize('1.2.3')
  return { server, connection }
}

const refuse = (): never => {
  throw new FakeRpcError(-32600, NOT_FOUND)
}

const ACTIONS = [
  { method: 'thread/archive', run: 'archiveSession' },
  { method: 'thread/unarchive', run: 'unarchiveSession' },
  { method: 'thread/delete', run: 'deleteSession' },
] as const

describe('a thread Codex does not find (#10640)', () => {
  it('loads an unarchived thread anew and archives it on the second try', async () => {
    await writeFile(active, '')
    const { server, connection } = await connect()
    server.on('thread/archive', () => {
      if (server.sent('thread/resume').length === 0) refuse()
      return {}
    })
    await expect(connection.archiveSession(ID)).resolves.toBeUndefined()
    expect(server.sent('thread/archive')).toHaveLength(2)
    expect(server.sent('thread/resume')).toEqual([{ threadId: ID, excludeTurns: true }])
  })

  it('loads an unarchived thread anew and deletes it on the second try', async () => {
    await writeFile(active, '')
    const { server, connection } = await connect()
    server.on('thread/delete', () => {
      if (server.sent('thread/resume').length === 0) refuse()
      return {}
    })
    await expect(connection.deleteSession(ID)).resolves.toBeUndefined()
    expect(server.sent('thread/delete')).toHaveLength(2)
  })

  it('restores an archived thread on the second try, without loading it', async () => {
    await writeFile(archived, '')
    const { server, connection } = await connect()
    server.on('thread/unarchive', () => {
      if (server.sent('thread/unarchive').length === 1) refuse()
      return {}
    })
    await expect(connection.unarchiveSession(ID)).resolves.toBeUndefined()
    expect(server.sent('thread/unarchive')).toHaveLength(2)
    expect(server.sent('thread/resume')).toEqual([])
  })

  it.each([
    { what: 'archived', run: 'archiveSession', method: 'thread/archive', at: () => archived },
    { what: 'restored', run: 'unarchiveSession', method: 'thread/unarchive', at: () => active },
  ] as const)('takes a thread already $what as done', async ({ run, method, at }) => {
    await writeFile(at(), '')
    const { server, connection } = await connect()
    server.on(method, refuse)
    await expect(connection[run](ID)).resolves.toBeUndefined()
    expect(server.sent(method)).toHaveLength(1)
  })

  it('sees that a refused archive moved the thread all the same', async () => {
    await writeFile(active, '')
    const { server, connection } = await connect()
    server.on('thread/archive', async () => {
      await rename(active, archived)
      refuse()
    })
    await expect(connection.archiveSession(ID)).resolves.toBeUndefined()
    expect(server.sent('thread/archive')).toHaveLength(1)
  })

  it('goes by the file Codex names for the thread', async () => {
    await writeFile(archived, '')
    const { server, connection } = await connect()
    server.on('thread/read', () => {
      const { thread } = threadResponse(ID)
      return { thread: { ...thread, path: archived } }
    })
    server.on('thread/archive', refuse)
    await expect(connection.archiveSession(ID)).resolves.toBeUndefined()
  })

  it.each(ACTIONS)(
    'fails $method after three more tries while a record is left',
    async ({ method, run }) => {
      await writeFile(method === 'thread/unarchive' ? archived : active, '')
      const { server, connection } = await connect()
      server.on(method, refuse)
      const started = Date.now()
      const error = await connection[run](ID).then(
        () => null,
        (failure: unknown) => failure as { code?: number; message: string },
      )
      expect(error?.message).toContain('still on this computer')
      // The code of an unknown session would pass for nothing left to do.
      expect(error?.code).not.toBe(-32002)
      expect(server.sent(method)).toHaveLength(4)
      expect(Date.now() - started).toBeLessThan(6_000)
    },
    10_000,
  )

  it.each(ACTIONS)('says $method found nothing when no record is left', async ({ method, run }) => {
    const { server, connection } = await connect()
    server.on(method, refuse)
    // Codex names the file of a thread it never wrote, too.
    server.on('thread/read', () => {
      const { thread } = threadResponse(ID)
      return { thread: { ...thread, path: active } }
    })
    await expect(connection[run](ID)).resolves.toBe('missing')
    expect(server.sent(method)).toHaveLength(4)
    expect(server.sent('thread/resume')).toEqual([])
  })

  it('does not take the record for gone when the Codex home cannot be read', async () => {
    const { server, connection } = await connect()
    await rm(home, { recursive: true, force: true })
    server.on('thread/archive', refuse)
    await expect(connection.archiveSession(ID)).rejects.toThrow()
  }, 10_000)
})
