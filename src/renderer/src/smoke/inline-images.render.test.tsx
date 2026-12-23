// Which pictures written into Markdown as `data:` URLs reach the page: only those of an image itself,
// in the formats that are nothing but pixels.
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { INLINE_IMAGE_MAX_BYTES } from '@shared/inline-image'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { Markdown } from '@renderer/features/session/markdown'
import { applyLanguage } from '@renderer/lib/i18n'
import { mountGuard, seedStores, settle } from './fixtures'

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  guard.restore()
})

async function draw(markdown: string): Promise<HTMLElement> {
  const { container } = render(
    <TooltipProvider>
      <Markdown markdown={`${markdown}\n\nend`} />
    </TooltipProvider>,
    guard.rootOptions,
  )
  await act(() => import('@renderer/features/session/markdown/markdown-impl'))
  await waitFor(() => expect(container.querySelector('.markdown-chunk')).not.toBeNull(), {
    timeout: 20_000,
  })
  return container
}

const data = (type: string, body = 'iVBORw0KGgo='): string => `data:image/${type};base64,${body}`
const PNG = data('png')

/** Every attribute of the page that still holds inline data, but for a tooltip, which is text. */
const held = (root: Element): string[] =>
  [...root.querySelectorAll('*')].flatMap((el) =>
    [...el.attributes]
      .filter((attr) => attr.name !== 'title' && /data:/i.test(attr.value))
      .map((attr) => `${el.localName}.${attr.name}`),
  )

describe('inline images (#9987)', () => {
  it.each(['png', 'jpeg', 'jpg', 'gif', 'webp'])('draws %s', async (type) => {
    const root = await draw(`![one](${data(type)})\n\n<img src="${data(type)}" alt="two">`)
    expect([...root.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual([
      data(type),
      data(type),
    ])
  })

  it.each([
    data('svg+xml'),
    data('avif'),
    data('x-icon'),
    'data:image/svg+xml,%3Csvg/%3E',
    'data:image/png,raw',
    'data:text/html;base64,PGI+',
  ])('leaves out %s and shows its words', async (src) => {
    const root = await draw(`![one](${src})\n\n<img src="${src}" alt="two">`)
    expect(held(root)).toEqual([])
    expect(root.querySelector('img')).toBeNull()
    expect(root.textContent).toContain('one')
    expect(root.textContent).toContain('two')
  })

  it.each([
    ['a link', `[x](${PNG})`],
    ['a reference link', `[x][r]\n\n[r]: ${PNG}`],
    ['an HTML link', `<a href="${PNG}">x</a>`],
    ['the sources of a picture', `<picture><source srcset="${PNG} 1x"></picture>`],
    ['the other sizes of an image', `<img srcset="${PNG} 2x" alt="x">`],
    ['the long description of an image', `<img longdesc="${PNG}" alt="x">`],
    ['a citation', `<blockquote cite="${PNG}">x</blockquote><q cite="${PNG}">x</q>`],
    ['an edit', `<ins cite="${PNG}">x</ins><del cite="${PNG}">x</del>`],
    ['a style', `<p style="background:url(${PNG})">x</p>`],
    ['a background', `<table background="${PNG}"><tr><td background="${PNG}">x</td></tr></table>`],
    ['a video', `<video src="${PNG}" poster="${PNG}"><source src="${PNG}"></video>`],
    ['a sound', `<audio src="${PNG}"></audio>`],
    ['an image button', `<input type="image" src="${PNG}">`],
    ['a frame', `<iframe src="${PNG}"></iframe>`],
    ['an object', `<object data="${PNG}"></object><embed src="${PNG}">`],
    ['a form', `<form action="${PNG}"><button formaction="${PNG}">x</button></form>`],
  ])('leaves inline data out of %s', async (_, markdown) => {
    expect(held(await draw(markdown))).toEqual([])
  })

  it('names one past the size limit, and one that is no picture', async () => {
    const large = data('png', 'A'.repeat(Math.ceil(INLINE_IMAGE_MAX_BYTES * 1.4)))
    const big = await draw(`<img src="${large}" alt="Chart">`)
    expect(big.querySelector('img')).toBeNull()
    expect(big.textContent).toContain('Chart · too large to show here')
    cleanup()

    const broken = await draw(`![Broken](${PNG})`)
    fireEvent.error(broken.querySelector('img')!)
    expect(broken.querySelector('img')).toBeNull()
    expect(broken.textContent).toContain('Broken')
  })
})
