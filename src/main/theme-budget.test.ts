import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { measureThemePackageBudget, ThemeBudgetCache } from './theme-budget'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kettu-theme-budget-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('ThemeBudgetCache and measureThemePackageBudget (#12897)', () => {
  it('measures file count and byte size via stat while ignoring OS junk files', async () => {
    await mkdir(join(dir, 'assets'), { recursive: true })
    await writeFile(join(dir, 'theme.json'), '{"kettuTheme":2,"name":"Fast"}', 'utf8')
    await writeFile(join(dir, '.DS_Store'), 'junk', 'utf8')
    await writeFile(join(dir, 'assets', 'bg.png'), Buffer.alloc(1024, 1))

    const usage = await measureThemePackageBudget(dir)
    expect(usage).toEqual({
      bytes: Buffer.byteLength('{"kettuTheme":2,"name":"Fast"}', 'utf8') + 1024,
      files: 2,
    })
  })

  it('reuses cached usage while base fingerprint is unchanged and recomputes when it changes', async () => {
    const cache = new ThemeBudgetCache()
    const compute = vi.fn(async () => ({ bytes: 2048, files: 3 }))

    expect(await cache.get('aurora', 'fp-1', compute)).toEqual({ bytes: 2048, files: 3 })
    expect(await cache.get('aurora', 'fp-1', compute)).toEqual({ bytes: 2048, files: 3 })
    expect(compute).toHaveBeenCalledTimes(1)

    compute.mockResolvedValueOnce({ bytes: 4096, files: 4 })
    expect(await cache.get('aurora', 'fp-2', compute)).toEqual({ bytes: 4096, files: 4 })
    expect(compute).toHaveBeenCalledTimes(2)
  })
})
