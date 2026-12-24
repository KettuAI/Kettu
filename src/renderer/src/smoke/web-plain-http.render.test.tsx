// A page over plain http has no `crypto.randomUUID`, `crypto.subtle` or `navigator.clipboard`;
// `getRandomValues` stays.
import { beforeAll, expect, it } from 'vitest'

beforeAll(() => {
  const { crypto } = globalThis
  Object.defineProperty(globalThis, 'crypto', {
    value: { getRandomValues: crypto.getRandomValues.bind(crypto) },
    configurable: true,
  })
  Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
  // What the web client's build fills in.
  Object.assign(globalThis, {
    __KETTU_VERSION__: '0.0.0',
    __KETTU_HOSTED__: false,
    __KETTU_RELAY_BUILD__: false,
    __KETTU_ACCOUNT_URL__: '',
    __KETTU_RELAY_URL__: '',
    __KETTU_REGION_KEYS__: '',
  })
})

it('loads what the web client starts with on a page over plain http', async () => {
  expect('randomUUID' in crypto).toBe(false)
  expect(crypto.subtle).toBeUndefined()
  // What launchApp loads before it draws anything.
  const [{ bootstrap }, { renderApp }] = await Promise.all([
    import('@renderer/app/bootstrap'),
    import('@renderer/app/render'),
    import('@renderer/web/launch'),
    import('@renderer/features/artifacts/frame-link'),
    import('@renderer/features/artifacts/virtual-frame-host'),
    import('@renderer/web/runtime-relay'),
    import('@renderer/stores/web-lock'),
  ])
  expect(bootstrap).toBeTypeOf('function')
  expect(renderApp).toBeTypeOf('function')
})

it('makes a comment on a file on a page over plain http', async () => {
  const { addFileReview } = await import('@renderer/stores/file-reviews')
  const made = addFileReview('panel', {
    projectPath: '/project',
    path: 'a.ts',
    startLine: 1,
    endLine: 1,
    text: 'a',
    comment: 'b',
  })
  expect(made.id).toMatch(/^[0-9a-f-]{36}$/)
})

it('says the clipboard is blocked on a page over plain http', async () => {
  const { ClipboardBlocked, readClipboardText, writeClipboardItem } =
    await import('@renderer/lib/clipboard-access')
  await expect(readClipboardText()).rejects.toBeInstanceOf(ClipboardBlocked)
  await expect(writeClipboardItem({})).rejects.toBeInstanceOf(ClipboardBlocked)
})

it('copies on a page over plain http, and knows when the browser refuses', async () => {
  const { copyOrTell } = await import('@renderer/lib/clipboard')
  let taken = ''
  let allowed = true
  document.execCommand = () => {
    if (allowed) taken = (document.activeElement as HTMLTextAreaElement).value
    return allowed
  }
  let done = 0
  expect(await copyOrTell('a link', () => done++)).toBe(true)
  expect(taken).toBe('a link')
  expect(done).toBe(1)
  allowed = false
  expect(await copyOrTell('a link', () => done++)).toBe(false)
  expect(done).toBe(1)
})
