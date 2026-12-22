import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { GitHubStarState } from '@shared/agent-host'
import type { GitServiceApi } from './git/api'
import type { StarCheck } from './git/star'
import { GitHubStar, gitHubStarFile } from './github-star'

const DAY_MS = 24 * 60 * 60 * 1000

let dir: string
let now: number
let checks: PromiseWithResolvers<StarCheck>[]
let stars: PromiseWithResolvers<boolean>[]
let last: GitHubStarState | null
let star: GitHubStar

/** Lets the host take the answers given so far. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

// Stands in for gh, so no test reaches GitHub.
const git = {
  starred: () => {
    const check = Promise.withResolvers<StarCheck>()
    checks.push(check)
    return check.promise
  },
  star: () => {
    const request = Promise.withResolvers<boolean>()
    stars.push(request)
    return request.promise
  },
} as unknown as GitServiceApi

const record = () => gitHubStarFile(dir, () => {})

async function useFor(days: number, turns: number): Promise<void> {
  for (let day = 0; day < days; day++) {
    now += DAY_MS
    for (let turn = 0; turn < turns; turn++) await star.turnCompleted()
  }
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-github-star-'))
  now = new Date(2026, 0, 1, 12).getTime()
  checks = []
  stars = []
  last = null
  star = new GitHubStar({
    file: record(),
    git: () => git,
    changed: (state) => (last = state),
    log: () => {},
    now: () => now,
  })
})

afterEach(async () => {
  await star.flush()
  await rm(dir, { recursive: true, force: true })
})

test('counts one close for each time the prompt shows, also while a star is under way', async () => {
  await useFor(3, 7)
  await star.state()
  checks[0]!.resolve('not-starred')
  await settle()
  expect(last).toMatchObject({ card: true, line: true })

  const request = star.star()
  await settle()
  await Promise.all([star.dismiss(), star.dismiss()])
  await star.dismiss()
  expect(last).toMatchObject({ card: false, line: false })
  stars[0]!.resolve(false)
  await request
  expect(last).toMatchObject({ card: false, line: false })
  await star.flush()
  expect((await record().load()).dismissals).toBe(1)

  // The second time it shows is a close of its own.
  now += 30 * DAY_MS
  await useFor(1, 20)
  expect(last).toMatchObject({ card: true })
  await star.dismiss()
  await star.flush()
  expect((await record().load()).dismissals).toBe(2)
})

test('shares one star between windows and keeps it over later failures', async () => {
  await star.state()
  const first = star.star()
  const second = star.star()
  await settle()
  expect(stars).toHaveLength(1)
  stars[0]!.resolve(true)
  expect(await Promise.all([first, second])).toEqual([true, true])

  // The check asked before the star fails after it, and a late click asks GitHub nothing.
  checks[0]!.resolve('unavailable')
  await settle()
  expect(await star.star()).toBe(true)
  expect(stars).toHaveLength(1)
  expect(await star.state()).toMatchObject({ gh: true, starred: true })

  // A check the user asks for afterwards still counts.
  star.recheck()
  checks[1]!.resolve('not-starred')
  await settle()
  expect(last).toMatchObject({ gh: true, starred: false })
})

test('keeps a star a check found while the request failed, and tries again after a failure', async () => {
  await star.state()
  checks[0]!.resolve('not-starred')
  await settle()
  const failed = star.star()
  await settle()
  stars[0]!.resolve(false)
  expect(await failed).toBe(false)
  expect(last).toMatchObject({ gh: false, starred: false })

  const retried = star.star()
  await settle()
  expect(stars).toHaveLength(2)
  star.recheck()
  checks[1]!.resolve('starred')
  await settle()
  stars[1]!.resolve(false)
  expect(await retried).toBe(true)
  expect(last).toMatchObject({ gh: true, starred: true })
})
