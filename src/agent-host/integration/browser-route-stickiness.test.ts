import { afterEach, describe, expect, it } from 'vitest'
import { BROWSER_UNAVAILABLE, type BrowserCallAnswer } from '@shared/browser'
import type { HostToMain } from '@shared/host-control'
import type { PortDevice } from '@shared/remote/device'
import { startTestHost, type TestHost, type TestPort } from '../testing/harness'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

const MAC_DEVICE: PortDevice = { id: 'dev-mac-remote', name: 'MacBook Pro', browser: true }
const LINUX_DEVICE: PortDevice = { id: 'dev-linux-remote', name: 'Linux Desktop', browser: true }
const PHONE_DEVICE: PortDevice = { id: 'dev-iphone', name: 'iPhone' }

function mainBrowserCalls(
  sent: readonly HostToMain[],
): Extract<HostToMain, { type: 'host:browser-call' }>[] {
  return sent.filter(
    (msg): msg is Extract<HostToMain, { type: 'host:browser-call' }> =>
      msg.type === 'host:browser-call',
  )
}

async function waitForMainCall(
  host: TestHost,
  callId: number,
): Promise<Extract<HostToMain, { type: 'host:browser-call' }>> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const found = mainBrowserCalls(host.sent).find((msg) => msg.callId === callId)
    if (found) return found
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out waiting for host:browser-call #${callId}`)
}

async function waitForDeviceCall(port: TestPort, callId: number): Promise<void> {
  await port.until(() =>
    port.events.some((event) => event.type === 'browser.call' && event.call.callId === callId),
  )
}

function answerMainCall(host: TestHost, callId: number, answer: BrowserCallAnswer): void {
  if ('result' in answer) {
    host.host.browserResult(callId, answer.result, undefined)
  } else {
    host.host.browserResult(callId, undefined, answer.error)
  }
}

async function sendMessageAndWaitReady(
  port: TestPort,
  sessionId: string,
  text: string,
): Promise<void> {
  const beforeEntries = port.entries(sessionId).filter((entry) => entry.kind === 'user').length
  await port.request('sessions.prompt', {
    sessionId,
    content: [{ type: 'text', text }],
  })
  await port.until(
    () =>
      port.entries(sessionId).filter((entry) => entry.kind === 'user').length > beforeEntries &&
      port.summary(sessionId)?.status === 'ready',
  )
}

describe('cross-device browser route stickiness (#6681)', () => {
  it('keeps host main browser route after a paired desktop sends a plain message', async () => {
    const host = await startTestHost({ hasMainBrowser: true })
    hosts.push(host)
    const win = host.connect()
    const mac = host.connect(MAC_DEVICE)

    const { id } = await win.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
      prompt: [{ type: 'text', text: 'Inspect Windows Chrome' }],
    })
    await win.open(id)
    await win.untilStatus(id, 'ready')
    await mac.open(id)

    // 1. Bind a Windows host browser target via browser_select_target.
    const selectPromise = host.host.browserCall({
      callId: 101,
      sessionId: id,
      tool: 'browser_select_target',
      args: { target: 'win-chrome-default' },
      projectPath: host.project,
    })
    await waitForMainCall(host, 101)
    answerMainCall(host, 101, {
      result: {
        text: 'Switched to Windows Chrome.',
        value: { switched: true, engine: 'extension' },
      },
    })
    expect(await selectPromise).toEqual({
      result: {
        text: 'Switched to Windows Chrome.',
        value: { switched: true, engine: 'extension' },
      },
    })

    // 2. Paired macOS sends an ordinary message to the same session.
    await sendMessageAndWaitReady(mac, id, 'hello from macOS')

    // 3. Subsequent browser_evaluate and browser_targets must stay on host main (never macOS).
    const evalPromise = host.host.browserCall({
      callId: 102,
      sessionId: id,
      tool: 'browser_evaluate',
      args: { expression: 'document.title' },
      projectPath: host.project,
    })
    await waitForMainCall(host, 102)
    answerMainCall(host, 102, {
      result: { text: 'Host Page', value: { url: 'https://host.example/' } },
    })
    expect(await evalPromise).toEqual({
      result: { text: 'Host Page', value: { url: 'https://host.example/' } },
    })

    const targetsPromise = host.host.browserCall({
      callId: 103,
      sessionId: id,
      tool: 'browser_targets',
      args: {},
      projectPath: host.project,
    })
    await waitForMainCall(host, 103)
    answerMainCall(host, 103, {
      result: { text: 'Windows Chrome online', value: { engine: 'extension' } },
    })
    expect(await targetsPromise).toEqual({
      result: { text: 'Windows Chrome online', value: { engine: 'extension' } },
    })

    expect(mac.events.some((event) => event.type === 'browser.call')).toBe(false)
    await expect(
      mac.request('browser.origin', {
        sessionId: id,
        requestId: 1,
        origin: 'https://hijack.example',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('keeps host route when main bound a target via UI or tabs before any agent browser call', async () => {
    const host = await startTestHost({ hasMainBrowser: true })
    hosts.push(host)
    const win = host.connect()
    const mac = host.connect(MAC_DEVICE)

    // Case A: Explicit host UI binding (host:browser-bound).
    const sBound = await win.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
      prompt: [{ type: 'text', text: 'Start session' }],
    })
    await win.open(sBound.id)
    await win.untilStatus(sBound.id, 'ready')
    await mac.open(sBound.id)

    host.host.browserBound([sBound.id])
    await sendMessageAndWaitReady(mac, sBound.id, 'check the bound Chrome')

    const callA = host.host.browserCall({
      callId: 201,
      sessionId: sBound.id,
      tool: 'browser_targets',
      args: {},
      projectPath: host.project,
    })
    await waitForMainCall(host, 201)
    answerMainCall(host, 201, { result: { text: 'host targets', value: {} } })
    expect(await callA).toEqual({ result: { text: 'host targets', value: {} } })
    expect(mac.events.some((event) => event.type === 'browser.call')).toBe(false)

    // Case B: User opened a host browser tab before any agent call.
    const sTabs = await win.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
      prompt: [{ type: 'text', text: 'Start session with tab' }],
    })
    await win.open(sTabs.id)
    await win.untilStatus(sTabs.id, 'ready')
    await mac.open(sTabs.id)

    const hostTab = {
      id: 'tab-win-1',
      url: 'https://internal.example/',
      title: 'Internal App',
      active: true,
      by: 'user' as const,
      allowed: true,
    }
    host.host.browserTabsChanged(sTabs.id, [hostTab])
    await sendMessageAndWaitReady(mac, sTabs.id, 'inspect my open tab')
    await mac.request('browser.reportTabs', {
      sessionId: sTabs.id,
      tabs: [{ ...hostTab, id: 'tab-mac-1', title: 'Mac Tab' }],
    })

    expect(await mac.request('browser.tabs', { sessionId: sTabs.id })).toEqual({ tabs: [hostTab] })
    const callB = host.host.browserCall({
      callId: 202,
      sessionId: sTabs.id,
      tool: 'browser_snapshot',
      args: {},
      projectPath: host.project,
    })
    await waitForMainCall(host, 202)
    answerMainCall(host, 202, { result: { text: 'host snapshot', value: {} } })
    expect(await callB).toEqual({ result: { text: 'host snapshot', value: {} } })
    expect(mac.events.some((event) => event.type === 'browser.call')).toBe(false)
  })

  it('keeps pending needs_allow approval target bound across cross-device messages', async () => {
    const host = await startTestHost({ hasMainBrowser: true })
    hosts.push(host)
    const win = host.connect()
    const mac = host.connect(MAC_DEVICE)

    const { id } = await win.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
      prompt: [{ type: 'text', text: 'Use external Chrome' }],
    })
    await win.open(id)
    await win.untilStatus(id, 'ready')
    await mac.open(id)

    const first = host.host.browserCall({
      callId: 301,
      sessionId: id,
      tool: 'browser_select_target',
      args: { target: 'win-chrome' },
      projectPath: host.project,
    })
    await waitForMainCall(host, 301)
    answerMainCall(host, 301, {
      error: {
        code: 'needs_allow',
        message: 'Confirm switching to Windows Chrome.',
        target: { id: 'win-chrome', name: 'Google Chrome' },
      },
    })
    expect(await first).toMatchObject({ error: { code: 'needs_allow' } })

    await sendMessageAndWaitReady(mac, id, 'approved, go ahead')

    const retry = host.host.browserCall({
      callId: 302,
      sessionId: id,
      tool: 'browser_select_target',
      args: { target: 'win-chrome' },
      allowTarget: 'win-chrome',
      projectPath: host.project,
    })
    await waitForMainCall(host, 302)
    answerMainCall(host, 302, { result: { text: 'Bound Windows Chrome.', value: {} } })
    expect(await retry).toEqual({ result: { text: 'Bound Windows Chrome.', value: {} } })
    expect(mac.events.some((event) => event.type === 'browser.call')).toBe(false)
  })

  it('preserves follow-sender for unbound sessions, sticks to paired desktop across senders and reconnects, and falls back when offline', async () => {
    const host = await startTestHost({ hasMainBrowser: true })
    hosts.push(host)
    const win = host.connect()
    const mac1 = host.connect(MAC_DEVICE)
    const linux = host.connect(LINUX_DEVICE)
    const phone = host.connect(PHONE_DEVICE)

    // Session started on host with no browser usage yet.
    const { id } = await win.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
      prompt: [{ type: 'text', text: 'Write code only' }],
    })
    await win.open(id)
    await win.untilStatus(id, 'ready')
    await mac1.open(id)
    await linux.open(id)
    await phone.open(id)

    // First browser call arrives after a message from macOS -> follows macOS and binds it.
    await sendMessageAndWaitReady(mac1, id, 'open preview in my Mac browser')
    const call1 = host.host.browserCall({
      callId: 401,
      sessionId: id,
      tool: 'browser_navigate',
      args: { url: 'https://preview.example/' },
      projectPath: host.project,
    })
    await waitForDeviceCall(mac1, 401)
    await mac1.request('browser.answer', {
      callId: 401,
      answer: { result: { text: 'Opened on Mac.', value: { url: 'https://preview.example/' } } },
    })
    expect(await call1).toEqual({
      result: { text: 'Opened on Mac.', value: { url: 'https://preview.example/' } },
    })

    // Plain messages from host window, Linux desktop, and phone must NOT hijack away from macOS.
    for (const [port, callId, msg] of [
      [win, 402, 'hi from host'],
      [linux, 403, 'hi from linux'],
      [phone, 404, 'hi from phone'],
    ] as const) {
      await sendMessageAndWaitReady(port, id, msg)
      const call = host.host.browserCall({
        callId,
        sessionId: id,
        tool: 'browser_evaluate',
        args: { expression: '1 + 1' },
        projectPath: host.project,
      })
      await waitForDeviceCall(mac1, callId)
      await mac1.request('browser.answer', {
        callId,
        answer: { result: { text: '2', value: {} } },
      })
      expect(await call).toEqual({ result: { text: '2', value: {} } })
    }
    expect(mainBrowserCalls(host.sent)).toHaveLength(0)
    expect(linux.events.some((event) => event.type === 'browser.call')).toBe(false)

    // Mac reconnects under a new port id -> route still follows the same Mac device id.
    mac1.disconnect()
    const mac2 = host.connect(MAC_DEVICE)
    await mac2.open(id)
    await sendMessageAndWaitReady(linux, id, 'another message from linux')
    const callReconnect = host.host.browserCall({
      callId: 405,
      sessionId: id,
      tool: 'browser_snapshot',
      args: {},
      projectPath: host.project,
    })
    await waitForDeviceCall(mac2, 405)
    await mac2.request('browser.answer', {
      callId: 405,
      answer: { result: { text: 'Mac reconnected snapshot', value: {} } },
    })
    expect(await callReconnect).toEqual({
      result: { text: 'Mac reconnected snapshot', value: {} },
    })

    // Once Mac stays offline, a message from host window falls back cleanly to main and re-binds.
    mac2.disconnect()
    await sendMessageAndWaitReady(win, id, 'Mac is offline, use host browser')
    const callFallback = host.host.browserCall({
      callId: 406,
      sessionId: id,
      tool: 'browser_navigate',
      args: { url: 'https://fallback.example/' },
      projectPath: host.project,
    })
    await waitForMainCall(host, 406)
    answerMainCall(host, 406, {
      result: { text: 'Opened on host.', value: { url: 'https://fallback.example/' } },
    })
    expect(await callFallback).toEqual({
      result: { text: 'Opened on host.', value: { url: 'https://fallback.example/' } },
    })
  })

  it('never locks a headless daemon onto an unavailable main browser and returns gone when bound desktop disconnects', async () => {
    const host = await startTestHost({ hasMainBrowser: false })
    hosts.push(host)
    const phone = host.connect(PHONE_DEVICE)
    const mac = host.connect(MAC_DEVICE)

    const { id } = await phone.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
      prompt: [{ type: 'text', text: 'Try browser from phone' }],
    })
    await phone.open(id)
    await phone.untilStatus(id, 'ready')
    await mac.open(id)

    // Headless daemon refuses main browser call -> must NOT bind main.
    const unavailableCall = host.host.browserCall({
      callId: 501,
      sessionId: id,
      tool: 'browser_targets',
      args: {},
      projectPath: host.project,
    })
    await waitForMainCall(host, 501)
    answerMainCall(host, 501, {
      error: { code: 'unavailable', message: BROWSER_UNAVAILABLE },
    })
    expect(await unavailableCall).toEqual({
      error: { code: 'unavailable', message: BROWSER_UNAVAILABLE },
    })

    // Paired desktop sends a message and succeeds -> binds Mac.
    await sendMessageAndWaitReady(mac, id, 'use my Mac browser')
    const macCall = host.host.browserCall({
      callId: 502,
      sessionId: id,
      tool: 'browser_navigate',
      args: { url: 'https://daemon-preview.example/' },
      projectPath: host.project,
    })
    await waitForDeviceCall(mac, 502)
    await mac.request('browser.answer', {
      callId: 502,
      answer: { result: { text: 'Opened on Mac.', value: {} } },
    })
    expect(await macCall).toEqual({ result: { text: 'Opened on Mac.', value: {} } })

    // Phone follow-up keeps routing to Mac while online.
    await sendMessageAndWaitReady(phone, id, 'follow-up from phone')
    const followUp = host.host.browserCall({
      callId: 503,
      sessionId: id,
      tool: 'browser_snapshot',
      args: {},
      projectPath: host.project,
    })
    await waitForDeviceCall(mac, 503)
    await mac.request('browser.answer', {
      callId: 503,
      answer: { result: { text: 'Mac snapshot', value: {} } },
    })
    expect(await followUp).toEqual({ result: { text: 'Mac snapshot', value: {} } })

    // After Mac disconnects on headless daemon, phone follow-up returns gone rather than calling main.
    mac.disconnect()
    await sendMessageAndWaitReady(phone, id, 'check after mac offline')
    const gone = await host.host.browserCall({
      callId: 504,
      sessionId: id,
      tool: 'browser_snapshot',
      args: {},
      projectPath: host.project,
    })
    expect(gone).toMatchObject({ error: { code: 'unavailable' } })
    expect(mainBrowserCalls(host.sent)).toHaveLength(1)
  })

  it('does not lock browser route on read-only browser_targets so host Edge extension stays reachable (#8276)', async () => {
    const host = await startTestHost({ hasMainBrowser: true })
    hosts.push(host)
    const win = host.connect()
    const mac = host.connect(MAC_DEVICE)
    const phone = host.connect(PHONE_DEVICE)

    const { id } = await win.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
      prompt: [{ type: 'text', text: 'Inspect targets' }],
    })
    await win.open(id)
    await win.untilStatus(id, 'ready')
    await mac.open(id)

    // 1. Paired Mac (default builtin, no extensions) prompts first and agent only inspects browser_targets.
    await sendMessageAndWaitReady(mac, id, 'check browser targets from Mac')
    const macInspect = host.host.browserCall({
      callId: 601,
      sessionId: id,
      tool: 'browser_targets',
      args: {},
      projectPath: host.project,
    })
    await waitForDeviceCall(mac, 601)
    await mac.request('browser.answer', {
      callId: 601,
      answer: {
        result: {
          text: 'Active engine: builtin (global default: builtin)',
          value: { engine: 'builtin', defaultEngine: 'builtin', isolated: false, targets: [] },
        },
      },
    })
    expect(await macInspect).toMatchObject({
      result: { value: { engine: 'builtin', defaultEngine: 'builtin', targets: [] } },
    })

    // 2. User returns to host Windows desktop (extension default, Edge connected) and prompts.
    // Because read-only browser_targets did not bind Mac, browser_targets and browser_navigate route to main.
    await sendMessageAndWaitReady(win, id, 'open dashboard in Edge on Windows')
    const winInspect = host.host.browserCall({
      callId: 602,
      sessionId: id,
      tool: 'browser_targets',
      args: {},
      projectPath: host.project,
    })
    await waitForMainCall(host, 602)
    answerMainCall(host, 602, {
      result: {
        text: 'Active engine: extension (global default: extension)',
        value: {
          engine: 'extension',
          defaultEngine: 'extension',
          isolated: false,
          targets: [{ id: 'edge-default', name: 'Microsoft Edge · Default' }],
        },
      },
    })
    expect(await winInspect).toMatchObject({
      result: {
        value: {
          engine: 'extension',
          defaultEngine: 'extension',
          targets: [{ id: 'edge-default', name: 'Microsoft Edge · Default' }],
        },
      },
    })

    const winNav = host.host.browserCall({
      callId: 603,
      sessionId: id,
      tool: 'browser_navigate',
      args: { url: 'https://edge.example/' },
      projectPath: host.project,
    })
    await waitForMainCall(host, 603)
    answerMainCall(host, 603, {
      result: { text: 'Opened in Edge.', value: { url: 'https://edge.example/' } },
    })
    expect(await winNav).toMatchObject({
      result: { value: { url: 'https://edge.example/' } },
    })

    // 3. Explicit browser.bind from a paired desktop rebinds the route to that desktop; phone/window are forbidden.
    await expect(phone.request('browser.bind', { sessionId: id })).rejects.toMatchObject({
      code: 'forbidden',
    })
    await expect(win.request('browser.bind', { sessionId: id })).rejects.toMatchObject({
      code: 'forbidden',
    })
    await mac.request('browser.bind', { sessionId: id })

    const afterBind = host.host.browserCall({
      callId: 604,
      sessionId: id,
      tool: 'browser_targets',
      args: {},
      projectPath: host.project,
    })
    await waitForDeviceCall(mac, 604)
    await mac.request('browser.answer', {
      callId: 604,
      answer: { result: { text: 'Mac bound', value: { engine: 'extension' } } },
    })
    expect(await afterBind).toMatchObject({ result: { value: { engine: 'extension' } } })
  })

  it('preserves paired desktop browserSender across autonomous background agent turns (#8276)', async () => {
    const host = await startTestHost({ hasMainBrowser: true })
    hosts.push(host)
    const mac = host.connect(MAC_DEVICE)

    // Remote paired desktop sends a turn that triggers a follow-up autonomous agent turn (`portId === null`).
    const { id } = await mac.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
      prompt: [{ type: 'text', text: '/requests --then 50' }],
    })
    await mac.open(id)
    await mac.until(
      () =>
        mac
          .entries(id)
          .some(
            (entry) =>
              entry.kind === 'agent' &&
              entry.markdown.includes('The background task finished, so I looked at its output.'),
          ) && mac.summary(id)?.status === 'ready',
    )

    // Even after the autonomous portId=null turn, browser_targets must still route to the paired desktop.
    const targetsCall = host.host.browserCall({
      callId: 701,
      sessionId: id,
      tool: 'browser_targets',
      args: {},
      projectPath: host.project,
    })
    await waitForDeviceCall(mac, 701)
    await mac.request('browser.answer', {
      callId: 701,
      answer: {
        result: {
          text: 'Paired desktop Edge online',
          value: { engine: 'extension', defaultEngine: 'extension' },
        },
      },
    })
    expect(await targetsCall).toMatchObject({
      result: { value: { engine: 'extension', defaultEngine: 'extension' } },
    })
    expect(mainBrowserCalls(host.sent)).toHaveLength(0)
  })
})

describe('the browser of a session start_session made (#10504)', () => {
  const callOf = (host: TestHost, sessionId: string, callId: number): Promise<BrowserCallAnswer> =>
    host.host.browserCall({
      callId,
      sessionId,
      tool: 'browser_navigate',
      args: { url: 'https://example.com/' },
      projectPath: host.project,
    })
  const page = (text: string): BrowserCallAnswer => ({
    result: { text, value: { url: 'https://example.com/' } },
  })
  const start = (
    host: TestHost,
    starter: string,
    params: { detach?: true; projectPath?: null } = {},
  ): Promise<string> =>
    host.host.sessions.startFromTool(starter, {
      prompt: 'Read the title of the page',
      options: {},
      report: false,
      ...params,
    })
  /** A host with a session `device` wrote to; without a window, a call main gets has no browser. */
  const withStarter = async (
    device: PortDevice,
    hasMainBrowser = false,
  ): Promise<{ host: TestHost; port: TestPort; id: string }> => {
    const host = await startTestHost({ hasMainBrowser })
    hosts.push(host)
    const port = host.connect(device)
    const { id } = await port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
      prompt: [{ type: 'text', text: 'Hand the page check to another session' }],
    })
    await port.open(id)
    await port.untilStatus(id, 'ready')
    return { host, port, id }
  }
  const answeredByMain = async (host: TestHost, sessionId: string, callId: number) => {
    const call = callOf(host, sessionId, callId)
    await waitForMainCall(host, callId)
    answerMainCall(host, callId, {
      error: { code: 'unavailable', message: BROWSER_UNAVAILABLE },
    })
    expect(await call).toMatchObject({ error: { message: BROWSER_UNAVAILABLE } })
  }

  it('opens in the desktop app its starter used, as a session of its own', async () => {
    const { host, port: mac, id } = await withStarter(MAC_DEVICE)
    const child = await start(host, id)

    const call = callOf(host, child, 801)
    await waitForDeviceCall(mac, 801)
    const sent = mac.events.find(
      (event) => event.type === 'browser.call' && event.call.callId === 801,
    )
    // Its tabs and allowed sites are kept by this id, and it is held to the same site checks.
    expect(sent).toMatchObject({ call: { sessionId: child, strictOrigins: false } })
    expect(sent).not.toHaveProperty('call.allowTab')
    // The app may ask for the child's page, and another desktop app may not.
    const linux = host.connect(LINUX_DEVICE)
    const asked = { sessionId: child, requestId: 1, origin: 'https://example.com' }
    await expect(linux.request('browser.origin', asked)).rejects.toMatchObject({
      code: 'forbidden',
    })
    await mac.request('browser.origin', asked)
    await mac.request('browser.answer', { callId: 801, answer: page('Example') })
    expect(await call).toEqual(page('Example'))
    expect(mainBrowserCalls(host.sent)).toHaveLength(0)
  })

  it('says the desktop app is offline, and opens on no other computer', async () => {
    for (const hasMainBrowser of [false, true]) {
      const { host, port: mac, id } = await withStarter(MAC_DEVICE, hasMainBrowser)
      host.connect(LINUX_DEVICE)
      const child = await start(host, id)
      mac.disconnect()
      expect(await callOf(host, child, 811)).toMatchObject({
        error: { code: 'unavailable', message: expect.stringContaining('offline') },
      })
      // A session started while it is away says the same.
      expect(await callOf(host, await start(host, id), 812)).toMatchObject({
        error: { code: 'unavailable', message: expect.stringContaining('offline') },
      })
      expect(mainBrowserCalls(host.sent)).toHaveLength(0)
      // Back on another port, it serves the session again.
      const back = host.connect(MAC_DEVICE)
      const call = callOf(host, child, 813)
      await waitForDeviceCall(back, 813)
      await back.request('browser.answer', { callId: 813, answer: page('Back') })
      expect(await call).toEqual(page('Back'))
    }
  })

  it('moves when its starter writes to it from another desktop app, before it used a browser', async () => {
    const { host, port: mac, id } = await withStarter(MAC_DEVICE)
    const child = await start(host, id)
    const linux = host.connect(LINUX_DEVICE)
    await linux.open(id)
    await sendMessageAndWaitReady(linux, id, 'Ask it again')
    await host.host.sessions.sendFromTool(
      child,
      'Read it again',
      { sessionId: id, title: 'Starter', report: false },
      false,
    )
    const call = callOf(host, child, 821)
    await waitForDeviceCall(linux, 821)
    await linux.request('browser.answer', { callId: 821, answer: page('Linux') })
    expect(await call).toEqual(page('Linux'))
    expect(mac.events.some((event) => event.type === 'browser.call')).toBe(false)
  })

  it("goes by the user's own message once they write to it", async () => {
    const { host, id } = await withStarter(MAC_DEVICE)
    const child = await start(host, id)
    const phone = host.connect(PHONE_DEVICE)
    await phone.open(child)
    await phone.untilStatus(child, 'ready')
    await sendMessageAndWaitReady(phone, child, 'Read it again')
    await answeredByMain(host, child, 831)
  })

  it('hands no browser on from a phone, to an independent session or to a session further down', async () => {
    const fromPhone = await withStarter(PHONE_DEVICE)
    await answeredByMain(fromPhone.host, await start(fromPhone.host, fromPhone.id), 841)

    const { host, port: mac, id } = await withStarter(MAC_DEVICE)
    await answeredByMain(host, await start(host, id, { detach: true }), 842)
    const elsewhere = await start(host, id, { projectPath: null })
    await answeredByMain(host, await start(host, elsewhere), 843)
    expect(mac.events.some((event) => event.type === 'browser.call')).toBe(false)
  })
})
