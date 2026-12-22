import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { COMPONENT_IDS } from './catalog'
import { checkComponent } from './files'
import { componentReference } from './reference'

const DIR = `${import.meta.dirname}/kettu`
const read = (file: string): string => readFileSync(`${DIR}/${file}`, 'utf8')

it('gives a template to start from for every part, without a mistake', () => {
  expect(readdirSync(DIR).sort()).toEqual(
    COMPONENT_IDS.flatMap((id) => [`${id}.css`, `${id}.html`]).sort(),
  )
  for (const id of COMPONENT_IDS) {
    const source = { id, html: read(`${id}.html`), css: read(`${id}.css`) }
    expect(checkComponent(source, new Map())).toEqual([])
  }
})

it('keeps the reference for theme authors as the components declare themselves', async () => {
  await expect(componentReference((id) => read(`${id}.html`))).toMatchFileSnapshot(
    '../../../docs/theme-components.md',
  )
})
