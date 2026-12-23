// A page over plain http has no `crypto.randomUUID` and no `crypto.subtle`; `getRandomValues` stays.
import { beforeAll, expect, it } from 'vitest'

beforeAll(() => {
  const { crypto } = globalThis
  Object.defineProperty(globalThis, 'crypto', {
    value: { getRandomValues: crypto.getRandomValues.bind(crypto) },
    configurable: true,
  })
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
  expect(crypto.randomUUID).toBeUndefined()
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
