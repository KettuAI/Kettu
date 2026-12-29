// Regression tests for #13185: remote Kettu clients discover, stream, surface, and interact with
// host-opened terminals (such as `sudo` password prompts) in remote Bot conversations.

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotView } from '@shared/bots'
import { resolveBotTerminalButtonState } from '@shared/bot-open-targets'
import { sessionKey } from '@shared/session-keys'
import type { TerminalInfo } from '@shared/terminal-host'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { BotTopBarTerminalButton } from '@renderer/features/bots/bot-terminal'
import { useBotTerminalSync } from '@renderer/features/bots/use-bot-terminal-sync'
import { fromHostTerminalEvent } from '@renderer/lib/host'
import { onHost } from '@renderer/lib/host-paths'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { noteTerminalHosts, useHostsStore } from '@renderer/stores/hosts'
import {
  holdsTerminalInput,
  reattachTerminals,
  takeTerminalEvent,
  useTerminalsStore,
} from '@renderer/stores/terminals'
import { useViewStore } from '@renderer/stores/view'
import { seedStores } from './fixtures'

const REMOTE_HOST_ID = '0123456789abcdef0123456789abcdef'
const BOT_KEY = `kettu-host:${REMOTE_HOST_ID}:bot-ops`
const RAW_CHAT_SESSION_ID = 'bot-main-remote-1'
const SCOPED_CHAT_SESSION_ID = sessionKey(REMOTE_HOST_ID, RAW_CHAT_SESSION_ID)
const RAW_BOT_WORKSPACE = '/home/ops/.kettu/bots/bot-ops/workspace'

function makeRemoteBot(): BotView {
  return {
    id: BOT_KEY,
    name: 'Ops Bot',
    handle: 'ops-bot',
    description: '',
    roleMarkdown: '',
    agentId: 'claude-code',
    grants: [],
    limits: { maxConcurrent: 4, maxDaily: null, timeLimitMinutes: null, maxUnattendedRounds: null },
    paused: false,
    mainSessionId: SCOPED_CHAT_SESSION_ID,
    defaultChatId: 'main',
    chats: [
      {
        id: 'main',
        kind: 'main',
        sessionId: SCOPED_CHAT_SESSION_ID,
        title: 'Main',
        archived: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    status: 'idle',
    unread: false,
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    channelReplies: [],
    grantAsks: [],
    createdAt: 1,
    updatedAt: 1,
  } as unknown as BotView
}

function makeRawHostTerminal(overrides: Partial<TerminalInfo> = {}): TerminalInfo {
  return {
    id: 'term-sudo-1',
    projectPath: RAW_BOT_WORKSPACE,
    sessionId: RAW_CHAT_SESSION_ID,
    shell: 'bash',
    title: 'sudo apt install curl',
    name: 'Install curl',
    namedBy: 'agent',
    busy: true,
    exitCode: null,
    createdAt: 1_000,
    owner: { agentId: 'claude-code', sessionId: RAW_CHAT_SESSION_ID },
    agentAllowed: true,
    control: { kind: 'agent', acting: false },
    waiting: 'password',
    waitingSource: 'agent',
    localUrl: null,
    ...overrides,
  }
}

function BotTerminalHarness({
  allowed,
  offline = false,
  projectPath = null,
}: {
  allowed: boolean
  offline?: boolean
  projectPath?: string | null
}) {
  const open = useViewStore((s) => s.bottomTerminalOpen[SCOPED_CHAT_SESSION_ID] === true)
  useBotTerminalSync({
    panel: SCOPED_CHAT_SESSION_ID,
    homeHostId: REMOTE_HOST_ID,
    projectPath,
    showColumnArea: true,
    offline,
    terminalAllowed: allowed,
    showBottomTerminal: open && allowed && Boolean(projectPath),
  })
  return (
    <TooltipProvider>
      <BotTopBarTerminalButton
        panel={SCOPED_CHAT_SESSION_ID}
        sessionId={SCOPED_CHAT_SESSION_ID}
        allowed={allowed}
        open={open}
      />
    </TooltipProvider>
  )
}

let savedKettu: unknown

function installHostRequestMock(
  handler: (hostId: string, method: string, params: unknown) => Promise<unknown>,
) {
  const current = window.kettu as unknown as Record<string, unknown>
  const patched = new Proxy(current, {
    get(target, key) {
      if (key === 'hosts') {
        const baseHosts = target.hosts as Record<string, unknown>
        return new Proxy(baseHosts, {
          get(hostsTarget, hostsKey) {
            if (hostsKey === 'request') return handler
            return hostsTarget[hostsKey as string]
          },
        })
      }
      return target[key as string]
    },
  })
  Object.defineProperty(window, 'kettu', { value: patched, configurable: true })
}

beforeEach(() => {
  savedKettu = window.kettu
  applyLanguage('en')
  seedStores()
  useTerminalsStore.setState({
    byId: {},
    active: {},
    order: {},
    split: {},
    focusedSide: {},
    focusing: null,
    errors: {},
    controls: {},
  })
  useBotsStore.setState({
    byId: { [BOT_KEY]: makeRemoteBot() },
    homes: { [BOT_KEY]: REMOTE_HOST_ID },
    chatShown: { [BOT_KEY]: 'main' },
  })
  const remoteHosts = [
    {
      id: REMOTE_HOST_ID,
      publicKey: 'pk-linux',
      name: 'Linux Host',
      platform: 'linux' as const,
      version: '0.1.112',
      addresses: [],
      deviceName: 'Linux Host',
      addedAt: 1,
      lastOnlineAt: 2,
      removed: false,
      connection: { state: 'online' as const, terminal: true as const, peer: true as const },
    },
  ]
  noteTerminalHosts(remoteHosts)
  useHostsStore.setState({
    status: {
      self: { name: 'Laptop', platform: 'darwin', version: '0.1.112', model: 'Mac' },
      hosts: remoteHosts,
      plainTextKey: false,
      keyFailed: false,
    },
  })
  useViewStore.setState((s) => ({
    ...s,
    main: { kind: 'bot', botId: BOT_KEY },
    botManage: null,
    botPagePanel: { botId: BOT_KEY, panel: SCOPED_CHAT_SESSION_ID },
    bottomTerminalOpen: {},
    sidePane: {},
    settings: { ...s.settings, open: false },
  }))
})

afterEach(() => {
  cleanup()
  Object.defineProperty(window, 'kettu', { value: savedKettu, configurable: true })
})

describe('Remote Bot terminal discovery, streaming, and top-bar entry (#13185)', () => {
  it('syncs host terminals on remote Bot chat mount, reveals a sudo password terminal, unlocks input, and renders a toggle button', async () => {
    const requests: Array<{ hostId: string; method: string; params: unknown }> = []
    installHostRequestMock(async (hostId, method, params) => {
      requests.push({ hostId, method, params })
      if (method === 'terminals.list') return [makeRawHostTerminal()]
      return true
    })

    render(<BotTerminalHarness allowed projectPath={onHost(REMOTE_HOST_ID, RAW_BOT_WORKSPACE)} />)

    await waitFor(() => {
      expect(
        requests.some((r) => r.hostId === REMOTE_HOST_ID && r.method === 'terminals.list'),
      ).toBe(true)
    })

    await waitFor(() => {
      expect(useViewStore.getState().bottomTerminalOpen[SCOPED_CHAT_SESSION_ID]).toBe(true)
    })
    expect(useTerminalsStore.getState().byId['term-sudo-1']?.sessionId).toBe(SCOPED_CHAT_SESSION_ID)
    expect(useTerminalsStore.getState().byId['term-sudo-1']?.owner?.sessionId).toBe(
      SCOPED_CHAT_SESSION_ID,
    )
    expect(useTerminalsStore.getState().byId['term-sudo-1']?.projectPath).toBe(
      onHost(REMOTE_HOST_ID, RAW_BOT_WORKSPACE),
    )
    expect(useTerminalsStore.getState().focusing).toBe('term-sudo-1')
    expect(holdsTerminalInput('term-sudo-1')).toBe(false)

    // Top-bar button surfaces password-waiting cue and toggles the bottom dock open/closed.
    const toggleBtn = screen.getByRole('button', { name: /Hide terminal/i })
    expect(toggleBtn.textContent).toContain('Password')
    fireEvent.click(toggleBtn)
    expect(useViewStore.getState().bottomTerminalOpen[SCOPED_CHAT_SESSION_ID]).toBeUndefined()

    const reopenBtn = screen.getByRole('button', { name: /Open terminal/i })
    useTerminalsStore.setState({ focusing: null })
    fireEvent.click(reopenBtn)
    expect(useViewStore.getState().bottomTerminalOpen[SCOPED_CHAT_SESSION_ID]).toBe(true)
    expect(useTerminalsStore.getState().focusing).toBe('term-sudo-1')
  })

  it('opens the remote terminal port on mount even with zero initial terminals so later sudo broadcasts surface immediately', async () => {
    const listCalls = vi.fn(async () => [] as TerminalInfo[])
    installHostRequestMock(async (_hostId, method) => {
      if (method === 'terminals.list') return listCalls()
      return true
    })

    render(<BotTerminalHarness allowed />)

    await waitFor(() => expect(listCalls).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('button', { name: /terminal/i })).toBeNull()

    // Bot calls terminal_run later on the host -> broadcast arrives and opens the dock.
    takeTerminalEvent(
      fromHostTerminalEvent(REMOTE_HOST_ID, {
        type: 'terminal.info',
        info: makeRawHostTerminal({ waiting: null, waitingSource: null }),
      }),
    )
    expect(useViewStore.getState().bottomTerminalOpen[SCOPED_CHAT_SESSION_ID]).toBe(true)
    expect(holdsTerminalInput('term-sudo-1')).toBe(true)

    // Command then prompts for sudo password -> unlocks input and updates top-bar button to Password.
    takeTerminalEvent(
      fromHostTerminalEvent(REMOTE_HOST_ID, {
        type: 'terminal.info',
        info: makeRawHostTerminal({ waiting: 'password', waitingSource: 'agent' }),
      }),
    )
    expect(holdsTerminalInput('term-sudo-1')).toBe(false)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Hide terminal/i }).textContent).toContain(
        'Password',
      )
    })
  })

  it('re-syncs host terminals on reconnect when viewing a remote Bot chat with no previously known terminals', async () => {
    const listCalls = vi.fn(async () => [makeRawHostTerminal()])
    installHostRequestMock(async (_hostId, method) => {
      if (method === 'terminals.list') return listCalls()
      return true
    })

    await reattachTerminals(REMOTE_HOST_ID)
    expect(listCalls).toHaveBeenCalledTimes(1)
    expect(useTerminalsStore.getState().byId['term-sudo-1']?.sessionId).toBe(SCOPED_CHAT_SESSION_ID)
    expect(useTerminalsStore.getState().byId['term-sudo-1']?.owner?.sessionId).toBe(
      SCOPED_CHAT_SESSION_ID,
    )
    expect(useViewStore.getState().bottomTerminalOpen[SCOPED_CHAT_SESSION_ID]).toBe(true)
  })

  it('does not query remote terminals or show the button when the remote host disallows terminals', () => {
    const listCalls = vi.fn(async () => [makeRawHostTerminal()])
    installHostRequestMock(async (_hostId, method) => {
      if (method === 'terminals.list') return listCalls()
      return true
    })

    render(<BotTerminalHarness allowed={false} />)
    expect(listCalls).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /terminal/i })).toBeNull()
    expect(
      resolveBotTerminalButtonState({
        allowed: false,
        sessionId: SCOPED_CHAT_SESSION_ID,
        open: false,
        terminals: [
          {
            stale: false,
            busy: true,
            exitCode: null,
            activity: false,
            waiting: 'password',
            controlKind: 'agent',
          },
        ],
      }).visible,
    ).toBe(false)
  })
})
