import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ProjectHooksAnswers } from './project-hooks'
import { projectHooksFile } from './storage'

let dir: string
const stores: ProjectHooksAnswers[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-project-hooks-'))
})

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.flush()))
  await rm(dir, { recursive: true, force: true })
})

async function answers(): Promise<ProjectHooksAnswers> {
  const store = new ProjectHooksAnswers(projectHooksFile(dir, () => {}))
  stores.push(store)
  await store.load()
  return store
}

describe("a folder's project settings & hooks authorization store", () => {
  it('tracks allow, skip, all, and digest changes per folder and harness', async () => {
    const store = await answers()
    expect(store.hasAnySkipped()).toBe(false)
    expect(store.allowed('/repo', 'd1', 'opencode')).toBeNull()

    store.answer('/repo', 'd1', 'skip', 'opencode')
    expect(store.allowed('/repo', 'd1', 'opencode')).toBe(false)
    expect(store.allowed('/repo', 'd2', 'opencode')).toBeNull()
    expect(store.allowed('/repo', 'd1', 'codex')).toBeNull()
    expect(store.hasAnySkipped()).toBe(true)
    expect(store.hasSkipped('/repo')).toBe(true)
    expect(store.hasSkipped('/repo', 'opencode')).toBe(true)
    expect(store.hasSkipped('/repo', 'codex')).toBe(false)

    store.answer('/repo', 'd1', 'all', 'codex')
    expect(store.allowed('/repo', 'anything', 'codex')).toBe(true)
  })

  it('flips digest-bound skips to use on allowSkipped without changing unrelated entries', async () => {
    const store = await answers()
    store.answer('/repo', 'd1', 'skip', 'opencode')
    store.answer('/repo', 'd2', 'use', 'codex')
    store.answer('/other', 'd3', 'skip', 'opencode')

    expect(store.allowSkipped('/repo')).toBe(true)
    expect(store.allowSkipped('/repo')).toBe(false)
    expect(store.allowed('/repo', 'd1', 'opencode')).toBe(true)
    // Digest verification stays intact after switching to allowed (never silently promoted to all).
    expect(store.allowed('/repo', 'd1-changed', 'opencode')).toBeNull()
    expect(store.allowed('/repo', 'd2', 'codex')).toBe(true)
    expect(store.hasSkipped('/repo')).toBe(false)
    expect(store.hasSkipped('/other')).toBe(true)

    await store.flush()
    const reloaded = await answers()
    expect(reloaded.allowed('/repo', 'd1', 'opencode')).toBe(true)
    expect(reloaded.allowed('/other', 'd3', 'opencode')).toBe(false)
  })

  it('removes legacy digest-less skip entries on allowSkipped instead of blindly promoting to all', async () => {
    await mkdir(path.join(dir, 'state'), { recursive: true })
    await writeFile(
      path.join(dir, 'state', 'project-hooks.json'),
      JSON.stringify({
        version: 2,
        folders: {
          '/legacy': {
            'claude-code': { decision: 'skip' },
          },
        },
      }),
    )
    const store = await answers()
    expect(store.allowed('/legacy', 'any-digest', 'claude-code')).toBe(false)
    expect(store.hasSkipped('/legacy', 'claude-code')).toBe(true)

    expect(store.allowSkipped('/legacy')).toBe(true)
    // Legacy digest-less skip is cleared so the next attach asks with actual hooks content.
    expect(store.allowed('/legacy', 'any-digest', 'claude-code')).toBeNull()
    expect(store.snapshot()['/legacy']).toBeUndefined()
  })

  it('resets a folder cleanly and persists the removal', async () => {
    const store = await answers()
    store.answer('/repo', 'd1', 'use', 'opencode')
    store.answer('/repo', 'd2', 'skip', 'codex')
    expect(store.reset('/missing')).toBe(false)
    expect(store.reset('/repo')).toBe(true)
    expect(store.allowed('/repo', 'd1', 'opencode')).toBeNull()
    expect(store.allowed('/repo', 'd2', 'codex')).toBeNull()
    expect(store.hasAnySkipped()).toBe(false)

    await store.flush()
    const saved = JSON.parse(await readFile(path.join(dir, 'state', 'project-hooks.json'), 'utf8'))
    expect(saved).toEqual({ version: 2, folders: {} })
  })
})
