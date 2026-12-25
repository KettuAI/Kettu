import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PluginTemplates } from './plugin-templates'

describe('PluginTemplates starter path validation', () => {
  const temps: string[] = []

  afterEach(async () => {
    await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it.skipIf(process.platform === 'win32')(
    'leaves out templates whose starter files use Windows reserved names while keeping valid ones',
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'kettu-plugin-templates-'))
      temps.push(root)

      const badDir = path.join(root, 'bad-template')
      await mkdir(path.join(badDir, 'images'), { recursive: true })
      await writeFile(
        path.join(badDir, 'template.json'),
        JSON.stringify({ type: 'document', title: 'Bad' }),
      )
      await writeFile(path.join(badDir, 'document.md'), '# Bad\n')
      await writeFile(path.join(badDir, 'images', 'CON.png'), 'png')

      const goodDir = path.join(root, 'good-template')
      await mkdir(path.join(goodDir, 'images'), { recursive: true })
      await writeFile(
        path.join(goodDir, 'template.json'),
        JSON.stringify({ type: 'document', title: 'Good' }),
      )
      await writeFile(path.join(goodDir, 'document.md'), '# Good\n')
      await writeFile(path.join(goodDir, 'images', '说明.png'), 'png')

      const warnings: string[] = []
      const templates = new PluginTemplates({
        resources: async () => [
          {
            pluginId: 'plug-1',
            pluginName: 'demo',
            plugin: 'Demo',
            name: 'bad',
            path: 'artifacts/templates/bad/template.json',
            file: path.join(badDir, 'template.json'),
            title: 'Bad',
            description: 'Bad template',
          },
          {
            pluginId: 'plug-1',
            pluginName: 'demo',
            plugin: 'Demo',
            name: 'good',
            path: 'artifacts/templates/good/template.json',
            file: path.join(goodDir, 'template.json'),
            title: 'Good',
            description: 'Good template',
          },
        ],
        log: (_level, message) => warnings.push(message),
      })

      const listed = await templates.list()
      expect(listed.map((item) => item.id)).toEqual(['demo:good'])
      expect(warnings.some((line) => line.includes('Windows reserved'))).toBe(true)
    },
  )
})
