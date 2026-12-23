import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { watchThemeFolder } from './theme-watch'

const root = await mkdtemp(path.join(tmpdir(), 'kettu-theme-watch-'))
let stop = (): void => {}
afterEach(async () => {
  stop()
  await rm(root, { recursive: true, force: true })
})

it('tells once when the files of a theme have been saved, and nothing after it stopped', async () => {
  const dir = path.join(root, 'themes')
  await mkdir(path.join(dir, 'mine', 'components'), { recursive: true })
  const changed = vi.fn(async () => {})
  stop = watchThemeFolder(dir, changed)
  // The watcher starts a moment later, so the file is saved until it is seen.
  await vi.waitFor(
    async () => {
      await writeFile(path.join(dir, 'mine', 'components', 'a.css'), `/* ${Date.now()} */`)
      await new Promise((resolve) => setTimeout(resolve, 400))
      expect(changed).toHaveBeenCalled()
    },
    { timeout: 10_000, interval: 50 },
  )
  stop()
  changed.mockClear()
  await writeFile(path.join(dir, 'mine', 'components', 'a.css'), '')
  await new Promise((resolve) => setTimeout(resolve, 400))
  expect(changed).not.toHaveBeenCalled()
})
