// The menu bar panel's preload: the few reads the panel shares with the window and its own calls,
// exposed as window.kettu so the shared settings, theme and language code runs unchanged.

import { contextBridge } from 'electron'
import type { HostEvent } from '@shared/agent-host'
import { hostRequestLimit } from '@shared/host-request-limits'
import { isLocale, type Locale } from '@shared/locale'
import { TRAY_HOST_METHODS, type TrayPanelApi } from '@shared/tray'
import { followSilentHost, hostTransport, invoke, send, subscribe } from './ipc'
import { PortClient } from './port-client'

// The port opens as the page first asks and closes as the panel hides, so the host sends a hidden
// panel nothing; the page asks again as it shows.
const agents = new PortClient<HostEvent>({
  label: 'agent host',
  methods: TRAY_HOST_METHODS,
  transport: hostTransport('agent-host'),
  lazy: true,
  limitMs: hostRequestLimit,
})

const onSilentHost = followSilentHost()

function systemLocale(): Locale {
  const prefix = '--kettu-system-locale='
  const value = process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length)
  return isLocale(value) ? value : 'en'
}

const onShown = subscribe('tray:shown')
const onHidden = subscribe('tray:hidden')
const onHostAgentsChanged = subscribe('tray:host-agents-changed')

// A new page starts as shown. It can hide before the page listens, which then hears of it at once.
let shown = true
onShown(() => (shown = true))
onHidden(() => {
  shown = false
  agents.disconnect()
})

const api: TrayPanelApi = {
  platform: process.platform,
  client: 'desktop',
  systemLocale: systemLocale(),
  settings: {
    get: () => invoke('settings:get'),
    onChanged: subscribe('settings:changed'),
  },
  themes: {
    get: () => invoke('themes:get'),
    onChanged: subscribe('themes:changed'),
    readComponents: (id) => invoke('themes:read-components', id),
  },
  remote: {
    status: () => invoke('remote:status'),
    onChanged: subscribe('remote:changed'),
  },
  island: {
    status: () => invoke('island:status'),
    onChanged: subscribe('island:changed'),
  },
  agents: {
    request: (method, params) => agents.request(method, params),
    onEvent: (listener) => agents.onEvent(listener),
    onConnection: (listener) => agents.onConnection(listener),
    onSilent: onSilentHost,
    restart: () => invoke('agent-host:restart'),
  } as TrayPanelApi['agents'],
  tray: {
    open: (target) => send('tray:open', target),
    restart: () => send('tray:restart'),
    quit: () => send('tray:quit'),
    hide: () => send('tray:hide'),
    resize: (height) => send('tray:resize', height),
    toggle: (which, action) => invoke('tray:switch', which, action),
    saveWidgets: (widgets) => invoke('tray:save-widgets', widgets),
    limitsDue: (keys) => invoke('tray:limits-due', keys),
    onShown: (listener) => onShown(() => listener()),
    onHidden: (listener) => {
      if (!shown) queueMicrotask(listener)
      return onHidden(() => listener())
    },
    hostAgents: () => invoke('tray:host-agents'),
    onHostAgentsChanged,
  },
}

contextBridge.exposeInMainWorld('kettu', api)
