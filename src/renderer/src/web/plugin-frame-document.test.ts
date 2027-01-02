import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import { DEFAULT_MODEL_LINE } from '@shared/model-line'
import { PLUGIN_FRAME_CSP } from '@shared/plugin-frame/policy'
import {
  FRAME_PORT,
  type FrameComposer,
  type PluginFrameConfig,
} from '@shared/plugin-frame/protocol'
import { frameDocument } from '@renderer/lib/plugin-frame/document'

const config = {
  view: 'desk',
  params: { q: '</script><script>alert(1)</script>' },
  locale: 'en',
  theme: { mode: 'dark', tokens: {} },
  composer: {
    modelLine: DEFAULT_MODEL_LINE,
    indicators: ['context'],
    tokenUnit: 'locale',
    limits: 'used',
    thread: { thoughtExpand: 'collapsed', autoExpandTools: 'none', autoExpandDepth: 'details' },
  },
  fit: false,
} satisfies PluginFrameConfig

it('replaces the page composer snapshot and tells only subscribed listeners', async () => {
  const { port1, port2 } = new MessageChannel()
  // Run the document's own bootstrap with its own DOM prototypes. The runtime guards them on start.
  const window = Object.assign(new EventTarget(), {
    parent: port1,
    Document: class {},
    DOMImplementation: class {},
    CustomElementRegistry: class {},
  })
  const document = Object.assign(new EventTarget(), {
    documentElement: { dataset: {}, style: {} },
    currentScript: { remove() {} },
  })
  try {
    // The first post is the window handshake. All later traffic goes over the real channel.
    vi.spyOn(port1, 'postMessage').mockImplementationOnce(() => {})
    const script = frameDocument('', config).match(/<script>(.*?)<\/script>/s)![1]!
    runInNewContext(script, {
      window,
      document,
      Document: window.Document,
      Element: class {},
      ShadowRoot: class {},
      InputEvent: { prototype: { dataTransfer: null } },
      DataTransfer: class {},
      KeyboardEvent: {
        prototype: {
          key: '',
          code: '',
          shiftKey: false,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          repeat: false,
        },
      },
      Event,
      MessageEvent,
      MessagePort,
    })
    const page = Reflect.get(window, 'kettu') as {
      composer: FrameComposer
      onComposer: (listener: (value: FrameComposer) => void) => () => void
    }
    const initial = page.composer
    expect(initial).toEqual(config.composer)
    expect(() => page.onComposer(null as never)).toThrow('The listener must be a function')
    const listener = vi.fn()
    const off = page.onComposer(listener)
    window.dispatchEvent(
      new MessageEvent('message', { source: port1, ports: [port2], data: { t: FRAME_PORT } }),
    )
    const next = { ...initial, limits: 'left' }
    port1.postMessage({ t: 'composer', composer: next })
    await vi.waitFor(() => expect(page.composer).toEqual(next))
    expect(listener).toHaveBeenCalledExactlyOnceWith(page.composer)
    expect(initial.limits).toBe('used')
    off()
    port1.postMessage({ t: 'composer', composer: initial })
    await vi.waitFor(() => expect(page.composer).toEqual(initial))
    expect(listener).toHaveBeenCalledTimes(1)
  } finally {
    port1.close()
    port2.close()
  }
})

it('puts the policy and Kettu’s script before anything of the page', () => {
  const html = frameDocument('<html><head><script>own()</script>', config)
  const policy = html.indexOf(PLUGIN_FRAME_CSP)
  const script = html.indexOf('__kettuPluginFrame.start(')
  expect(policy).toBeGreaterThan(0)
  expect(script).toBeGreaterThan(policy)
  expect(html.indexOf('own()')).toBeGreaterThan(script)
  // Nothing the page is opened with closes the script it is written in.
  expect(html.match(/<\/script>/g)).toHaveLength(2)
})

it('leaves no frame written into the page', () => {
  const html = frameDocument('<iframe srcdoc="a"></iframe><IFRAME SrcDoc=b>', config)
  const page = html.slice(html.lastIndexOf('</style>'))
  expect(page).not.toMatch(/srcdoc[^_]/i)
})

it('writes no element into the page that can hold a document', () => {
  const kinds = ['iframe', 'FRAME', 'frameset', 'fencedframe', 'Object', 'embed']
  const own = kinds.map((kind) => `<${kind}></${kind}><${kind}/a><template><${kind}\n>`).join('')
  const html = frameDocument(
    `${own}<script>if(i<frame )go()</script><x-frame></x-frame><embed`,
    config,
  )
  const page = html.slice(html.lastIndexOf('</style>'))
  expect(page).not.toMatch(/<(?:i?frame|frameset|fencedframe|object|embed)(?:[\s/>]|$)/i)
  // A script means the same after it, and an element of the page's own is no frame.
  expect(page).toContain('if(i< frame )go()')
  expect(page).toContain('<x-frame></x-frame>')
})
