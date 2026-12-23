import { readdirSync, readFileSync } from 'node:fs'
import { generate, parse, walk } from 'css-tree'
import { expect, it } from 'vitest'
import en from '../locales/en/components.json'
import zh from '../locales/zh-CN/components.json'
import { COMPONENT_IDS, componentSpec } from './catalog'
import { checkComponent, componentNotes } from './files'
import { keepTextOffTrust } from '../theme-css-text'
import { componentReference } from './reference'

const DIR = `${import.meta.dirname}/kettu`
const read = (file: string): string => readFileSync(`${DIR}/${file}`, 'utf8')

const animations = (css: string): string[] => {
  const found: string[] = []
  walk(parse(css), (node) => {
    if (node.type === 'Atrule' && node.name.endsWith('keyframes')) found.push(generate(node))
  })
  return found
}

it('gives a template to start from for every part, without a mistake', () => {
  expect(readdirSync(DIR).sort()).toEqual(
    COMPONENT_IDS.flatMap((id) => [`${id}.css`, `${id}.html`]).sort(),
  )
  for (const id of COMPONENT_IDS) {
    const source = { id, html: read(`${id}.html`), css: read(`${id}.css`) }
    expect(checkComponent(source, new Map())).toEqual([])
    expect(componentNotes(source, new Map(), new Map())).toEqual([])
    expect(animations(keepTextOffTrust(source.css)), id).toEqual(animations(source.css))
    // Every part has these of its own, over whatever it names so.
    expect(Object.keys(componentSpec(id).fields)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^(?:lang|mode)$/)]),
    )
  }
})

it('names every part in both languages', () => {
  const names = COMPONENT_IDS.map((id) => id.replaceAll('.', '-')).sort()
  expect(Object.keys(en.names).sort()).toEqual(names)
  expect(Object.keys(zh.names).sort()).toEqual(names)
})

it('keeps the reference for theme authors as the components declare themselves', async () => {
  await expect(componentReference((id) => read(`${id}.html`))).toMatchFileSnapshot(
    '../../../docs/theme-components.md',
  )
})
