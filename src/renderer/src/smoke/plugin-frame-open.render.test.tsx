// A plugin's page the host was not told of, since that one request failed (#10594).
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FRAME_READY } from '@shared/plugin-frame/protocol'
import { PluginFrame } from '@renderer/features/plugin-views/plugin-frame'
import { applyLanguage } from '@renderer/lib/i18n'
import type { HostRequest } from '@renderer/lib/host'
import { useSettingsStore } from '@renderer/stores/settings'

let port: MessagePort | undefined
let failures = 0
const calls: string[] = []

const request = vi.fn(async (method: string, params: { message?: string }) => {
  if (method === 'plugins.frameOpen') {
    calls.push('open')
    if (failures-- > 0) throw new Error('Timed out')
  }
  if (method === 'plugins.frameSay') {
    calls.push(`say ${params.message}`)
    return { ok: true }
  }
  return undefined
})

/** Once what was posted has arrived, which takes the port a few turns. */
const settled = (): Promise<unknown> =>
  act(async () => {
    for (let i = 0; i < 20; i++) await new Promise((done) => setImmediate(done))
  })

async function say(...messages: string[]): Promise<void> {
  for (const json of messages) port!.postMessage({ t: 'message', json })
  await settled()
}

async function openPage(): Promise<string> {
  let html = ''
  const contentWindow = {
    postMessage: (data: { html?: string }, _to: string, ports: MessagePort[] = []) => {
      html = data.html ?? html
      port = ports[0] ?? port
    },
  }
  vi.spyOn(HTMLIFrameElement.prototype, 'contentWindow', 'get').mockReturnValue(
    contentWindow as unknown as Window,
  )
  render(
    <PluginFrame
      html="<p>Page</p>"
      request={request as unknown as HostRequest}
      hostId={null}
      pluginId="p"
      entry={{ view: 'v', params: {} } as never}
      place={{} as never}
      fit={false}
    />,
  )
  const send = (data: unknown) => {
    const ready = new MessageEvent('message', { data })
    Object.defineProperty(ready, 'source', { value: contentWindow })
    act(() => void window.dispatchEvent(ready))
  }
  send({ kettuSandbox: 'ready', nonce: document.querySelector('iframe')!.src.split('#')[1] })
  send({ t: FRAME_READY })
  await settled()
  return html
}

const trouble = () => document.querySelector('.kpv-stale')?.textContent ?? null

beforeEach(() => {
  applyLanguage('en')
  // As a web client, whose frame needs nothing of the desktop app.
  Object.assign(window.kettu as unknown as Record<string, unknown>, { genui: null })
  port = undefined
  calls.length = 0
})
afterEach(() => {
  cleanup()
  port?.close()
  vi.restoreAllMocks()
})

it('opens with only the public composer fields and ignores an equivalent settings sync', async () => {
  failures = 0
  const settings = useSettingsStore.getState().settings
  const { appearance, usage, thread } = settings
  const modelLine = { ...appearance.modelLine, privateField: 'private' }
  const initial = { ...settings, appearance: { ...appearance, modelLine } }
  try {
    useSettingsStore.setState({ settings: initial })
    const html = await openPage()
    const config = html.match(/__kettuPluginFrame\.start\((.*)\)\}\)\(\)/)![1]!
    expect(JSON.parse(config).composer).toEqual({
      modelLine: appearance.modelLine,
      indicators: usage.indicators,
      tokenUnit: usage.tokenUnit,
      limits: usage.limits,
      thread: {
        thoughtExpand: thread.thoughtExpand,
        autoExpandTools: thread.autoExpandTools,
        autoExpandDepth: thread.autoExpandDepth,
      },
    })
    const received: unknown[] = []
    port!.onmessage = (event) => {
      if (event.data.t === 'composer') received.push(event.data)
    }
    act(() => useSettingsStore.setState({ settings: structuredClone(settings) }))
    await settled()
    expect(received).toEqual([])
    expect(calls).toEqual(['open'])
  } finally {
    act(() => useSettingsStore.setState({ settings }))
  }
})

it('updates just the composer preferences of an open page without reopening it', async () => {
  failures = 0
  await openPage()
  const settings = useSettingsStore.getState().settings
  const received: unknown[] = []
  port!.onmessage = (event) => {
    if (event.data.t === 'composer') received.push(event.data)
  }
  const modelLine = { ...settings.appearance.modelLine, source: 'full' as const }
  const usage = {
    ...settings.usage,
    limits: 'left' as const,
    tokenUnit: 'kmb' as const,
    indicators: ['cacheHit' as const],
  }
  try {
    const updated = { ...modelLine, privateField: 'private' }
    act(() =>
      useSettingsStore.setState({
        settings: {
          ...settings,
          appearance: { ...settings.appearance, modelLine: updated },
          usage,
        },
      }),
    )
    await settled()
    const defaults = {
      thoughtExpand: settings.thread.thoughtExpand,
      autoExpandTools: settings.thread.autoExpandTools,
      autoExpandDepth: settings.thread.autoExpandDepth,
    }
    const composer = { modelLine, indicators: ['cacheHit'], tokenUnit: 'kmb', limits: 'left' }
    expect(received).toEqual([{ t: 'composer', composer: { ...composer, thread: defaults } }])
    const thread = {
      thoughtExpand: 'expanded',
      autoExpandTools: 'failed',
      autoExpandDepth: 'groups',
    } as const
    act(() =>
      useSettingsStore.setState((state) => ({
        settings: { ...state.settings, thread: { ...state.settings.thread, ...thread } },
      })),
    )
    await settled()
    expect(received).toEqual([
      { t: 'composer', composer: { ...composer, thread: defaults } },
      { t: 'composer', composer: { ...composer, thread } },
    ])
    expect(calls).toEqual(['open'])
  } finally {
    act(() => useSettingsStore.setState({ settings }))
  }
})

it('is told of again by the next message, once for all that wait', async () => {
  failures = 1
  await openPage()
  expect(calls).toEqual(['open'])
  await say('1', '2')
  expect(calls).toEqual(['open', 'open', 'say 1', 'say 2'])
  expect(trouble()).toBeNull()
  await say('3')
  expect(calls.slice(4)).toEqual(['say 3'])
})

it('shows the error while that fails too, and goes on once it does not', async () => {
  failures = 2
  await openPage()
  await say('1')
  expect(calls).toEqual(['open', 'open'])
  expect(trouble()).toContain('Timed out')
  await say('2')
  expect(calls).toEqual(['open', 'open', 'open', 'say 2'])
  expect(trouble()).toBeNull()
})
