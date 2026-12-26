// A window behind other windows, whose connection is lost as the agent host restarts (#9516): real
// hosts on one data folder with the fake agent, the preload's clients over a fake transport, and
// the page's own thread and session stores.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HOST_METHODS, type HostEvent, type SessionSummary } from '@shared/agent-host'
import type { FromHosts } from '@shared/host-sessions'
import type { HostResetEvent } from '@shared/ipc'
import type { FromPort, PortConnectionState } from '@shared/port-rpc'
import type { PortDevice } from '@shared/remote/device'
import { sessionKey } from '@shared/session-keys'
import type { PatchBatch, SessionSnapshot, ThreadState } from '@shared/thread'
import { HostsClient } from '../../preload/hosts-client'
import { PortClient, type ClientPort } from '../../preload/port-client'
import { DirectWindowEvents } from '../../remote-host/window-events'
import { startTestHost, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

interface Replica {
  state: ThreadState | null
  seq: number
  status: string
}

/** The parts of the page's thread store used here, whose module the Node.js project cannot type. */
interface ThreadsModule {
  useThreadsStore: { getState(): { replicas: Record<string, Replica | undefined> } }
  focusSession(sessionId: string): Promise<void>
  receiveBatch(batch: PatchBatch): void
  rewatchAll(only?: (sessionId: string) => boolean): void
}

interface SessionsModule {
  useSessionsStore: {
    getState(): {
      byId: Record<string, SessionSummary | undefined>
      setAll(summaries: SessionSummary[], hostId?: string | null): void
      upsert(summary: SessionSummary): void
    }
  }
}

interface FrameBatchModule {
  enqueueSessionSummary(summary: SessionSummary): void
}

interface HostModule {
  fromHostEvent(hostId: string, event: HostEvent): HostEvent
  hostAt(hostId: string | null, method: string, params: unknown): Promise<unknown>
  learnSessionHosts(hostId: string, sessionIds: readonly string[]): void
}

// Named by variables, so the Node.js project does not check the page's modules.
const THREADS_MODULE = '@renderer/stores/threads'
const SESSIONS_MODULE = '@renderer/stores/sessions'
const FRAMES_MODULE = '@renderer/stores/frame-batch'
const HOST_MODULE = '@renderer/lib/host'

/** How the page reaches the host: its own computer's, a paired one's, or as the web client. */
type Via = 'window' | 'paired computer' | 'web client'

const HOST_ID = 'a'.repeat(32)
const DEVICE: PortDevice = { id: 'b'.repeat(32), name: 'Browser', toolDigests: true }

const page = { hidden: false, listeners: new Set<() => void>() }
let frames: (() => void)[] = []

function setHidden(hidden: boolean): void {
  page.hidden = hidden
  for (const listener of [...page.listeners]) listener()
}

/** Runs the animation frames asked for, which a hidden page does not. */
function runFrames(): void {
  if (page.hidden) return
  for (const frame of frames.splice(0)) frame()
}

const hosts: TestHost[] = []

beforeEach(() => {
  page.hidden = false
  page.listeners.clear()
  frames = []
  vi.resetModules()
  vi.stubGlobal('document', {
    get hidden() {
      return page.hidden
    },
    addEventListener: (_type: string, listener: () => void) => page.listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => page.listeners.delete(listener),
  })
  vi.stubGlobal('requestAnimationFrame', (frame: () => void) => frames.push(frame))
  vi.stubGlobal('cancelAnimationFrame', () => {
    frames = []
  })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const host of hosts.splice(0)) await host.stop()
})

interface Page {
  threads: ThreadsModule
  /** Every batch that came, in order. */
  batches: PatchBatch[]
  request(method: string, params: unknown): Promise<unknown>
  /** What the sidebar and Overview show of the session. */
  summary(sessionId: string): SessionSummary | undefined
  connect(host: TestHost): void
  /** The connection to the host is gone. */
  lose(): void
}

/** The page and its preload, wired as the app does; `strip` stands for a host without epochs. */
async function openPage(via: Via, strip: boolean, sessionId: string): Promise<Page> {
  const hostId = via === 'paired computer' ? HOST_ID : null
  const kettu: Record<string, unknown> = { client: via === 'web client' ? 'web' : 'desktop' }
  vi.stubGlobal('window', { kettu })
  const load = <T>(module: string) => import(/* @vite-ignore */ module) as Promise<T>
  const threads = await load<ThreadsModule>(THREADS_MODULE)
  const { useSessionsStore } = await load<SessionsModule>(SESSIONS_MODULE)
  const { enqueueSessionSummary } = await load<FrameBatchModule>(FRAMES_MODULE)
  const lib = await load<HostModule>(HOST_MODULE)
  if (hostId !== null) lib.learnSessionHosts(hostId, [sessionId])

  const batches: PatchBatch[] = []
  const onEvent = (event: HostEvent): void => {
    if (event.type === 'session.summary') enqueueSessionSummary(event.summary)
    if (event.type !== 'session.patches') return
    batches.push(structuredClone(event.batch))
    threads.receiveBatch(event.batch)
  }
  const reopened = async (): Promise<void> => {
    const list = (await lib.hostAt(hostId, 'sessions.list', undefined)) as SessionSummary[]
    useSessionsStore.getState().setAll(list, hostId)
  }

  /** The host's end of a connection, whose messages come as tasks of their own. */
  const serve = (host: TestHost, receive: (data: FromPort<HostEvent>) => void) => {
    const server = host.connect(via === 'window' ? undefined : DEVICE)
    server.send = (message: FromPort<HostEvent>) => {
      const data = structuredClone(message)
      if (strip) withoutEpoch(data)
      setTimeout(() => receive(data), 0)
    }
    return server
  }
  const page = {
    threads,
    batches,
    request: (method: string, params: unknown) => lib.hostAt(hostId, method, params),
    summary: (id: string) => useSessionsStore.getState().byId[id],
  }

  if (hostId !== null) {
    let server: ReturnType<typeof serve> | null = null
    const events = new DirectWindowEvents({
      forwardRequest: (_hostId, message) => {
        server?.post(message)
        return server !== null
      },
    })
    events.setEnabled(true)
    const main = clientPort((data) => {
      const { message } = data as { message: { id: number } }
      server?.post(message)
    })
    let onMain: (port: ClientPort) => void = () => {}
    let onDirect: (port: ClientPort) => void = () => {}
    const client = new HostsClient({
      requestPort: () => {},
      onPort: (listener) => (onMain = listener),
      onEventPort: (listener) => (onDirect = listener),
    })
    kettu.hosts = client
    client.onSession((_id, change) => {
      if (change.kind === 'event') onEvent(lib.fromHostEvent(hostId, change.event as HostEvent))
      if (change.kind === 'open') void reopened().then(() => threads.rewatchAll())
    })
    onMain(main)
    let fromPage: (data: unknown) => void = () => {}
    const direct = clientPort((data) => fromPage(data))
    events.connectWindow(1, {
      send: (message: FromHosts) => direct.onmessage?.({ data: message }),
      onMessage: (listener) => (fromPage = listener),
      onClose: () => {},
      close: () => {},
    })
    events.setWindowPace(1, 20)
    onDirect(direct)
    const toPage = (data: FromHosts) => main.onmessage?.({ data })
    return {
      ...page,
      connect: (host) => {
        const opened = serve(host, (data) => {
          if (server !== opened) return
          events.dispatch(hostId, data, (message) =>
            toPage({ kind: 'message', hostId, message: message as FromPort<HostEvent> }),
          )
        })
        server = opened
        toPage({ kind: 'open', hostId })
      },
      lose: () => {
        server?.disconnect()
        server = null
        events.hostClosed(hostId)
        toPage({ kind: 'closed', hostId })
      },
    }
  }

  let onPort: (port: ClientPort) => void = () => {}
  let onReset: (event: HostResetEvent) => void = () => {}
  const client = new PortClient<HostEvent>({
    label: 'agent host',
    methods: HOST_METHODS,
    lazy: false,
    transport: {
      requestPort: () => {},
      onPort: (listener) => (onPort = listener),
      onReset: (listener) => (onReset = listener),
    },
  })
  kettu.agents = client
  client.onEvent(onEvent)
  let wasDisconnected = false
  client.onConnection((state: PortConnectionState) => {
    if (state !== 'connected') wasDisconnected = true
    else if (wasDisconnected) {
      wasDisconnected = false
      void reopened()
      threads.rewatchAll()
    }
  })
  return {
    ...page,
    connect: (host) => {
      const port = clientPort((data) => server.post(data))
      const server = serve(host, (data) => port.onmessage?.({ data }))
      port.close = () => server.disconnect()
      onPort(port)
    },
    lose: () => onReset({ failed: false }),
  }
}

function clientPort(postMessage: (data: unknown) => void): ClientPort {
  return { onmessage: null, start: () => {}, close: () => {}, postMessage }
}

function withoutEpoch(message: FromPort<HostEvent>): void {
  if (message.type === 'event' && message.event.type === 'session.patches') {
    delete message.event.batch.epoch
  } else if (message.type === 'response') {
    delete (message.result as { epoch?: string } | null | undefined)?.epoch
  }
}

const HOLD = '/error --hold 60000'

const textOf = (state: ThreadState | null | undefined): string =>
  (state?.order ?? [])
    .map((id) => state!.byId[id]!)
    .map((entry) => (entry.kind === 'agent' ? entry.markdown : ''))
    .join('')

describe.each<[Via, string, boolean]>([
  ['window', 'the host', false],
  ['window', 'an older host', true],
  ['paired computer', 'the host', false],
  ['paired computer', 'an older host', true],
  ['web client', 'the host', false],
  ['web client', 'an older host', true],
])('a hidden page (%s) as %s restarts', (via, _host, strip) => {
  /** A page that shows a session with one finished turn, and its host's restarts on one folder. */
  async function shownSession() {
    const userDataPath = await tempFolder('kettu-host-restart-')
    const start = async () => {
      const host = await startTestHost({ userDataPath, sessionTimings: { checkpointMs: 10 } })
      hosts.push(host)
      return host
    }
    const before = await start()
    const port = before.connect()
    const { id: rawId } = await port.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: before.project,
    })
    await port.open(rawId)
    await port.request('sessions.prompt', {
      sessionId: rawId,
      content: [{ type: 'text', text: 'hi' }],
    })
    await port.untilStatus(rawId, 'ready')
    await before.stop()

    const id = via === 'paired computer' ? sessionKey(HOST_ID, rawId) : rawId
    const window = await openPage(via, strip, id)
    const replica = () => window.threads.useThreadsStore.getState().replicas[id]
    const first = await start()
    window.connect(first)
    await window.threads.focusSession(id)
    expect(replica()?.seq).toBe(0)
    /** Starts a turn that says something and then holds, until its patches came. */
    const prompt = async () => {
      window.batches.length = 0
      void window
        .request('sessions.prompt', { sessionId: id, content: [{ type: 'text', text: HOLD }] })
        .catch(() => {})
      await vi.waitFor(() => expect(JSON.stringify(window.batches)).toContain('build'), 10_000)
    }
    /** The thread and its state are the host's, with nothing missing or twice. */
    const expectAsHost = async (status: string) => {
      const snapshot = async () =>
        (await window.request('sessions.snapshot', { sessionId: id })) as SessionSnapshot
      let live = await snapshot()
      setHidden(false)
      // The host's last patches may still be on their way, as a paired computer's are paced.
      await vi.waitFor(async () => {
        runFrames()
        if ((replica()?.seq ?? 0) > live.seq) live = await snapshot()
        expect(replica()?.seq).toBe(live.seq)
      }, 10_000)
      expect(live.session.status).toBe(status)
      expect(replica()?.state?.session.status).toBe(status)
      expect(replica()?.state?.order).toEqual(live.entries.map((entry) => entry.id))
      for (const entry of live.entries) expect(replica()?.state?.byId[entry.id]).toEqual(entry)
    }
    const restart = async () => {
      window.lose()
      await first.stop()
      window.connect(await start())
      await vi.waitFor(() => expect(textOf(replica()?.state)).toContain('build'), 10_000)
    }
    return { id, window, first, replica, prompt, expectAsHost, restart }
  }

  it('keeps the whole reply, and the turn that ended stays ended', async () => {
    const { id, window, replica, prompt, expectAsHost, restart } = await shownSession()
    // The turn streams while the page is hidden, so its patches wait for a frame.
    setHidden(true)
    await prompt()
    const old = [...window.batches]
    await restart()
    await expectAsHost('closed')
    await vi.waitFor(() => expect(window.summary(id)?.status).toBe('closed'))

    // Only the epoch tells patches that come even later from the new host's.
    if (strip) return
    const shown = replica()
    for (const batch of old) window.threads.receiveBatch(batch)
    runFrames()
    expect(replica()).toEqual(shown)
    await expectAsHost('closed')
  })

  it('goes on streaming a turn the new host runs', async () => {
    const { id, window, prompt, expectAsHost, restart } = await shownSession()
    setHidden(true)
    await prompt()
    await restart()
    // The new host counts from the start again, below what the old one reached.
    await prompt()
    await expectAsHost('running')
    await vi.waitFor(() => expect(window.summary(id)?.status).toBe('running'))
  })

  it('goes on streaming a running turn once the same host is back, as after sleep', async () => {
    const { window, first, replica, prompt, expectAsHost } = await shownSession()
    setHidden(true)
    await prompt()
    window.lose()
    window.connect(first)
    await vi.waitFor(() => expect(textOf(replica()?.state)).toContain('build'), 10_000)
    await expectAsHost('running')
  })
})
