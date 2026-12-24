import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { AgentId } from '@shared/thread'
import type { SessionRecord, WorktreeRecord } from '../storage'
import { SessionWorktrees, type SessionWorktreesHost } from './session-worktrees'

let dir: string
let told: unknown[]

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-linked-agents-'))
  await mkdir(path.join(dir, 'project', '.agents'), { recursive: true })
  await mkdir(path.join(dir, 'linked'))
  await symlink(
    path.join(dir, 'project', '.agents'),
    path.join(dir, 'linked', '.agents'),
    'junction',
  )
  await mkdir(path.join(dir, 'copied', '.agents'), { recursive: true })
  told = []
})

afterEach(() => rm(dir, { recursive: true, force: true }))

const tell = (agentId: AgentId, folder: string, worktree: Partial<WorktreeRecord> = {}) => {
  const host = {
    deps: { platform: process.platform, agents: { name: () => 'Antigravity' } },
    notice: async (...args: unknown[]) => void told.push(args),
  } as unknown as SessionWorktreesHost
  return new SessionWorktrees(host).tellLinkedAgents({
    id: 's1',
    agentId,
    worktree: { path: path.join(dir, folder), repositories: [{}], ...worktree },
  } as unknown as SessionRecord)
}

it('says once in an Antigravity session that a linked .agents is not read', async () => {
  await tell('antigravity', 'linked')
  await tell('antigravity~work' as AgentId, 'linked')
  expect(told).toHaveLength(2)
  expect(told[0]).toEqual([
    's1',
    expect.objectContaining({ severity: 'warning', title: expect.stringContaining('rules') }),
    { once: true },
  ])
})

it('says nothing where the rules apply', async () => {
  await tell('antigravity', 'copied')
  await tell('antigravity', 'missing')
  await tell('codex', 'linked')
  await tell('antigravity', 'linked', { repositories: [] })
  await tell('antigravity', 'linked', { removed: 'worktree' })
  expect(told).toEqual([])
})
