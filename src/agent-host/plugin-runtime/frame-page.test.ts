import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { framePage, FramePageError } from './frame-page'

const ENTRY = './sh.kettu/ui/index.html'
let dir: string
let ui: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-page-'))
  ui = path.join(dir, 'package', 'sh.kettu', 'ui')
  await mkdir(path.join(ui, 'img'), { recursive: true })
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const page = (limit?: number) => framePage(path.join(dir, 'package'), ENTRY, limit)

it('puts the files a page uses into it', async () => {
  await writeFile(
    path.join(ui, 'index.html'),
    '<link rel="stylesheet" href="a.css"><script type="module" src="./a.js"></script>',
  )
  await writeFile(path.join(ui, 'a.css'), 'b{background:url(img/a.svg)}')
  await writeFile(path.join(ui, 'a.js'), "import { b } from './b.js'\nb()")
  await writeFile(path.join(ui, 'b.js'), 'export const b = () => {}')
  await writeFile(path.join(ui, 'img', 'a.svg'), '<svg/>')
  const html = await page()
  expect(html).toContain('<style>b{background:url("data:image/svg+xml;base64,')
  expect(html).toContain("import { b } from 'data:text/javascript;charset=utf-8;base64,")
})

it('reads nothing outside the page folder, by a path or a link', async () => {
  await writeFile(path.join(dir, 'key.png'), 'secret')
  await writeFile(path.join(dir, 'package', 'main.js'), 'secret')
  await symlink(path.join(dir, 'key.png'), path.join(ui, 'key.png'))
  const html =
    '<img src="key.png"><img src="../../../key.png"><script src="../../main.js"></script>'
  await writeFile(path.join(ui, 'index.html'), html)
  expect(await page()).toBe(html)
})

it('says why a page cannot be drawn', async () => {
  await expect(page()).rejects.toThrow('index.html is not in the package')
  await writeFile(path.join(ui, 'index.html'), '<img src="a.png">'.repeat(9))
  await writeFile(path.join(ui, 'a.png'), Buffer.alloc(1024 * 1024))
  await expect(page()).rejects.toThrow('larger than 8 MB')
})

it('says so when small files make a page that is too large', async () => {
  await writeFile(path.join(ui, 'index.html'), '<script type="module" src="0.js"></script>')
  for (let i = 0; i < 5; i++) {
    await writeFile(path.join(ui, `${i}.js`), `import './${i + 1}.js'\n`.repeat(4))
  }
  await writeFile(path.join(ui, '5.js'), 'export {}')
  const refused = await page(16 * 1024).catch((error: unknown) => error)
  expect(refused).toBeInstanceOf(FramePageError)
  expect((refused as Error).message).toContain('is larger than')
  expect(await page()).toContain('data:text/javascript')
})

it('shows no page of a folder that is a link to somewhere else', async () => {
  await rm(ui, { recursive: true })
  await mkdir(path.join(dir, 'other'))
  await writeFile(path.join(dir, 'other', 'index.html'), 'secret')
  await symlink(path.join(dir, 'other'), ui)
  await expect(page()).rejects.toThrow('is not in the package')
})
