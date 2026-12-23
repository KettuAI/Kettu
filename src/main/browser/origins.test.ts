import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import type { ProjectFolderMove } from '@shared/project-move'
import { beginFolderChange } from '../../agent-host/host/folder-change'
import { requestMove } from '../../agent-host/project-move/move'
import { BrowserOrigins, BrowserOriginStore } from './origins'

describe('BrowserOrigins strictPermissions gating', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-origins-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('allows external http(s) origins without asking when Strict permissions is off, and restores gating when on or for strict sessions', async () => {
    const store = await BrowserOriginStore.load(tmpDir)
    let strict = false
    const origins = new BrowserOrigins(store, {
      asked: () => {},
      settled: () => {},
      changed: () => {},
      strictPermissions: () => strict,
    })
    origins.setProject('sess-1', '/repo/app')

    // Default relaxed mode: external http(s) opens without origin confirmation card.
    expect(origins.needsAsking('sess-1', 'https://example.com/docs')).toBe(false)

    // Untrusted/external-channel session explicitly flagged strict still asks even when global switch is off.
    origins.setStrictOrigins('sess-ext', true)
    expect(origins.needsAsking('sess-ext', 'https://example.com/docs')).toBe(true)
    expect(origins.needsAsking('sess-ext', 'http://localhost:3000')).toBe(false)

    // Turning Strict permissions on restores origin cards for normal sessions.
    strict = true
    expect(origins.needsAsking('sess-1', 'https://example.com/docs')).toBe(true)
    expect(origins.needsAsking('sess-1', 'http://127.0.0.1:5173')).toBe(false)

    // Explicit per-session override from agent host updates immediately.
    origins.setStrictOrigins('sess-1', false)
    expect(origins.needsAsking('sess-1', 'https://example.com/docs')).toBe(false)
    origins.setStrictOrigins('sess-1', true)
    expect(origins.needsAsking('sess-1', 'https://example.com/docs')).toBe(true)

    // Closing cleans up per-session strict flag.
    origins.close('sess-1')
    strict = false
    expect(origins.needsAsking('sess-1', 'https://example.com/docs')).toBe(false)
  })

  it('keeps the allowed sites of a project that got another folder', async () => {
    const store = await BrowserOriginStore.load(tmpDir)
    store.add('/a/proj', 'https://one.example')
    store.add('/a/proj/web', 'https://two.example')
    store.add('/a/proj-2', 'https://three.example')
    store.add('/b/new', 'https://left.example')
    const moves = [{ id: '1', from: '/a/proj', to: '/b/new', at: 1 }]
    store.projectsMoved(moves, 'linux')
    const moved = store.list()
    expect(moved).toEqual([
      { projectPath: '/a/proj-2', origins: ['https://three.example'] },
      { projectPath: '/b/new', origins: ['https://left.example', 'https://one.example'] },
      { projectPath: '/b/new/web', origins: ['https://two.example'] },
    ])
    // The host names its moves at each start.
    store.projectsMoved(moves, 'linux')
    expect(store.list()).toEqual(moved)
    await store.flush()
    expect((await BrowserOriginStore.load(tmpDir)).list()).toEqual(moved)
  })

  it("stores a project's sites under its new folder once the host has changed it", async () => {
    const root = await realpath(tmpDir)
    const [from, to] = [path.join(root, 'app'), path.join(root, 'app-old')]
    const file = path.join(root, 'state', 'browser-origins.json')
    const platform = process.platform as Platform
    await mkdir(to)
    await mkdir(path.dirname(file))
    await writeFile(
      path.join(root, 'state', 'projects.json'),
      JSON.stringify({ version: 1, projects: [{ path: from, name: 'app' }] }),
    )
    const store = await BrowserOriginStore.load(root)
    store.add(from, 'https://one.example')
    store.add(path.join(from, 'web'), 'https://two.example')
    await store.flush()

    // As the app does it: the host changes its own files, then names the change to this process.
    await requestMove(root, { id: '1', from, to, at: 1 })
    const begin = async (): Promise<void> => {
      await beginFolderChange({
        userDataPath: root,
        platform,
        settings: { locale: 'en', marketplace: { mcp: [], skills: [] } },
        send: (message: { type: string; moves?: ProjectFolderMove[] }) => {
          if (message.type === 'host:project-moves') store.projectsMoved(message.moves!, platform)
        },
      } as unknown as Parameters<typeof beginFolderChange>[0])
    }
    await begin()
    await begin() // Every later start names it again.
    // Asked for in the new folder, with nothing left to ask again.
    const origins = new BrowserOrigins(store, {
      asked: () => {},
      settled: () => {},
      changed: () => {},
    })
    origins.setProject('s', to)
    expect(origins.needsAsking('s', 'https://one.example/page')).toBe(false)
    await store.flush()
    expect(JSON.parse(await readFile(file, 'utf8')).projects).toEqual({
      [to]: ['https://one.example'],
      [path.join(to, 'web')]: ['https://two.example'],
    })
  })

  it('leaves the sites of a project that took the old folder, however often it starts', async () => {
    const P = { id: '1', from: '/w/app', to: '/w/app-old', at: 1 }
    const D = { id: '2', from: '/w/app-new', to: '/w/app', at: 2 }
    let store = await BrowserOriginStore.load(tmpDir)
    store.add('/w/app', 'https://p.example')
    store.add('/w/app-new', 'https://d.example')
    store.projectsMoved([P], 'linux')
    for (let start = 0; start < 3; start++) {
      await store.flush()
      store = await BrowserOriginStore.load(tmpDir)
      store.projectsMoved([P, D], 'linux')
      expect(store.list()).toEqual([
        { projectPath: '/w/app', origins: ['https://d.example'] },
        { projectPath: '/w/app-old', origins: ['https://p.example'] },
      ])
    }
  })

  it('cancelTab settles only the closed tab prompt while preserving other live tabs and session allowances', async () => {
    const store = await BrowserOriginStore.load(tmpDir)
    const asked: { id: number; sessionId: string; origin: string }[] = []
    const settled: { id: number; sessionId: string; origin: string; decision: string }[] = []
    const origins = new BrowserOrigins(store, {
      asked: (req) => asked.push(req),
      settled: (req) => settled.push(req),
      changed: () => {},
      strictPermissions: () => true,
    })

    // First grant one origin to the session so we verify cancelTab keeps session allowances.
    const existingAsk = origins.ask('sess-1', 'https://already.example', 't0')
    origins.answer('sess-1', asked[0]!.id, 'session')
    expect(await existingAsk).toBe('session')
    expect(origins.needsAsking('sess-1', 'https://already.example/page')).toBe(false)

    // Two live tabs in the same session both await approval on the same shared origin.
    const tab1Ask = origins.ask('sess-1', 'https://shared.example', 't1')
    const tab1ReqId = asked[1]!.id
    const tab2Ask = origins.ask('sess-1', 'https://shared.example', 't2')
    const tab2ReqId = asked[2]!.id
    expect(origins.requestOf('sess-1')).toEqual({
      id: tab2ReqId,
      origin: 'https://shared.example',
      decision: null,
    })

    // Closing t2 cancels only t2's prompt, restores t1's prompt in the pane, and keeps session allowances.
    origins.cancelTab('sess-1', 't2')
    expect(await tab2Ask).toBe('deny')
    expect(settled.at(-1)).toMatchObject({ id: tab2ReqId, decision: 'deny' })
    expect(origins.needsAsking('sess-1', 'https://already.example/page')).toBe(false)
    expect(origins.requestOf('sess-1')).toEqual({
      id: tab1ReqId,
      origin: 'https://shared.example',
      decision: null,
    })

    // Approving t1 still works and grants the shared origin for the session.
    origins.answer('sess-1', tab1ReqId, 'session')
    expect(await tab1Ask).toBe('session')
    expect(origins.needsAsking('sess-1', 'https://shared.example/next')).toBe(false)

    // Cancelling the sole pending tab clears requestOf cleanly with no lingering denied banner.
    const tab3Ask = origins.ask('sess-1', 'https://solo.example', 't3')
    origins.cancelTab('sess-1', 't3')
    expect(await tab3Ask).toBe('deny')
    expect(origins.requestOf('sess-1')).toBeNull()
  })
})
