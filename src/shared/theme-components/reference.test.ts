import { expect, it } from 'vitest'
import { componentReference } from './reference'

it('keeps the reference for theme authors as the components declare themselves', async () => {
  await expect(componentReference()).toMatchFileSnapshot('../../../docs/theme-components.md')
})
